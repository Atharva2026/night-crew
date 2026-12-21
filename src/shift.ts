import { join } from "node:path";
import { Fixer, type FixerService } from "./agents/fixer.js";
import type { Config } from "./config/env.js";
import type { Rules } from "./config/rules.js";
import { targetSlug, type Target } from "./config/targets.js";
import type { RunLogger } from "./log/run-logger.js";
import { CheckoutManager } from "./git/checkouts.js";
import { createGitRunner, type GitRunner } from "./git/runner.js";
import { WorktreeManager } from "./git/worktrees.js";
import { SonarClient, type FetchLike } from "./sonar/client.js";
import { HealthTracker, type FailureKind } from "./state/health.js";
import { FileGroupLedger } from "./state/ledger.js";
import { createSupervisedRunner, resolveWorkers, type WorkerRunner } from "./worker/profile.js";
import { WorkerStateStore } from "./worker/state.js";
import { NightShiftRunner, type PassResult } from "./workflow/runner.js";

export type ShiftOptions = {
  config: Config;
  targets: Target[];
  rules: Rules;
  logger: RunLogger;
  /** Shift date, YYYY-MM-DD. Names the checkpoint threads and the health file. */
  date: string;
  fetch?: FetchLike;
  /** Runs git for checkouts and worktrees. Defaults to the real git. */
  git?: GitRunner;
  /** Every configured target, when `targets` is only a selection; worktree cleanup matches against these. */
  knownTargets?: Target[];
  /** Upper bound on passes per target per shift. */
  maxPasses?: number;
  /** Upper bound on groups the Fixer takes per pass (fix-one). */
  fixLimit?: number;
  /** Log what the Fixer would do and change nothing: no worktrees, no worker, no commits. */
  dryRun?: boolean;
  /** Put groups of the selected targets that gave up on a worker/infrastructure failure back to queued. */
  retryGaveUp?: boolean;
  /** Runs one worker attempt. Defaults to the supervised Tirion (or Claude Code) worker; tests inject a fake. */
  worker?: WorkerRunner;
  /** Waits for backoff; tests inject one that does not sleep. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type TargetOutcome = "drained" | "no_progress" | "unhealthy" | "pass_limit";

export type ShiftSummary = {
  outcomes: { target: string; outcome: TargetOutcome; passes: number; retried: boolean }[];
};

function failureKind(pass: PassResult): FailureKind {
  return pass.failedStep === "scout" ? "sonar_api" : "workflow";
}

/**
 * The nightly loop. Targets run in priority order. A target is done when its safe queue is empty or
 * a pass makes no progress (the phase 0 stub always makes none). Two consecutive failures mark it
 * unhealthy; it is skipped and retried once after the other targets.
 */
export async function runShift(options: ShiftOptions): Promise<ShiftSummary> {
  const { config, targets, rules, logger, date } = options;
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const ledger = new FileGroupLedger(join(config.stateDir, "groups.json"));
  if (ledger.recovered) logger.log({ agent: "shift", target: "-", step: "load_ledger", outcome: "recovered", detail: "corrupt groups.json moved aside" });
  const git = options.git ?? createGitRunner(undefined, config.gitBin);
  const worktrees = new WorktreeManager({
    git,
    logger,
    worktreesDir: config.worktreesDir,
    checkouts: new CheckoutManager({ git, logger, workdirDir: config.workdirDir }),
  });
  const fixer = options.dryRun
    ? undefined
    : new Fixer({
        logger,
        ledger,
        worktrees,
        git,
        runner: options.worker ?? createSupervisedRunner({ stateDir: config.stateDir, binaries: { tirion: config.tirionBin, claude: config.claudeBin } }),
        state: new WorkerStateStore(join(config.stateDir, "worker.json")),
        workers: resolveWorkers(config),
        rules,
        fetch: fetchFn,
        targets: options.knownTargets ?? targets,
        config,
        ...(options.sleep ? { sleep: options.sleep } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
  // Before any target or ledger state is touched: does a worker answer at all? Throws when none does.
  if (fixer) await fixer.preflight();
  try {
    const removed = await worktrees.cleanupOrphans(ledger, options.knownTargets ?? targets);
    logger.log({ agent: "shift", target: "-", step: "worktree_cleanup", outcome: "ok", detail: `${removed.length} orphaned worktree(s) removed` });
  } catch (error) {
    logger.log({ agent: "shift", target: "-", step: "worktree_cleanup", outcome: "error", detail: error instanceof Error ? error.message : String(error) });
  }
  if (options.retryGaveUp) {
    if (options.dryRun) {
      logger.log({ agent: "shift", target: "-", step: "retry_gave_up", outcome: "dry_run", detail: "no group was requeued" });
    } else {
      const keys = ledger.requeueWorkerFailures(targets.map((t) => t.repo));
      logger.log({ agent: "shift", target: "-", step: "retry_gave_up", outcome: "requeued", detail: `${keys.length} group(s) that gave up on a worker failure are queued again` });
    }
  }
  const health = new HealthTracker(join(config.stateDir, `health-${date}.json`));
  const client = new SonarClient({ baseUrl: config.sonarBaseUrl, organization: config.sonarOrg, token: config.sonarToken, fetch: fetchFn });
  const ctx = { target: "-" };
  const limit = options.fixLimit;
  const limited: FixerService | undefined = fixer && limit !== undefined ? { run: (target, n = Infinity) => fixer.run(target, Math.min(n, limit)) } : fixer;
  const runner = new NightShiftRunner({ stateDir: config.stateDir, logger, ledger, ctx, source: client, rules, fetch: fetchFn, ...(limited ? { fixer: limited } : {}) });
  const maxPasses = options.maxPasses ?? 20;
  const outcomes: ShiftSummary["outcomes"] = [];

  const visit = async (target: Target, retried: boolean) => {
    const slug = targetSlug(target);
    let passes = 0;
    let outcome: TargetOutcome = "pass_limit";
    logger.log({ agent: "shift", target: target.repo, step: "target_start", outcome: retried ? "retry" : "start" });
    while (passes < maxPasses) {
      const pass = await runner.runPass(target, date, passes + 1 + (retried ? 100 : 0));
      passes++;
      if (pass.status === "failed") {
        const unhealthy = health.recordFailure(slug, failureKind(pass));
        if (unhealthy) {
          outcome = "unhealthy";
          break;
        }
        passes--;
        continue;
      }
      health.recordSuccess(slug);
      if (pass.queued === 0) outcome = "drained";
      else if (pass.processed === 0) outcome = "no_progress";
      else continue;
      break;
    }
    logger.log({ agent: "shift", target: target.repo, step: "target_end", outcome, detail: `${passes} pass(es)` });
    outcomes.push({ target: target.repo, outcome, passes, retried });
    return outcome;
  };

  const ordered = [...targets].sort((a, b) => a.priority - b.priority);
  for (const target of ordered) {
    if (health.isUnhealthy(targetSlug(target))) {
      logger.log({ agent: "shift", target: target.repo, step: "target_start", outcome: "skipped_unhealthy" });
      continue;
    }
    await visit(target, false);
  }
  for (const target of ordered) {
    const slug = targetSlug(target);
    if (!health.canRetry(slug)) continue;
    health.startRetry(slug);
    await visit(target, true);
  }
  return { outcomes };
}
