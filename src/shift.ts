import { join } from "node:path";
import { Fixer, type FixerService } from "./agents/fixer.js";
import { Verifier, type VerifierService } from "./agents/verifier.js";
import type { Config } from "./config/env.js";
import type { Rules } from "./config/rules.js";
import { targetSlug, type Target } from "./config/targets.js";
import type { RunLogger } from "./log/run-logger.js";
import { CheckoutManager } from "./git/checkouts.js";
import { createGitRunner, type GitRunner } from "./git/runner.js";
import { WorktreeManager } from "./git/worktrees.js";
import { createGhRunner, type GhRunner } from "./github/gh.js";
import { SonarClient, type FetchLike } from "./sonar/client.js";
import { SonarPrClient } from "./sonar/pr.js";
import { DiskGuard } from "./state/disk.js";
import { HealthTracker, type FailureKind } from "./state/health.js";
import { ShiftGuard, StopSignal, type StopInfo } from "./state/guard.js";
import { FileGroupLedger, type GroupRecord } from "./state/ledger.js";
import { removeShiftLock, writeShiftLock } from "./state/lock.js";
import { writeReport } from "./report/reporter.js";
import { createSupervisedRunner, resolveWorkers, type WorkerRunner } from "./worker/profile.js";
import { coolDown, resumeLine, retryPreflight, runRounds, type VisitResult } from "./night.js";
import { Playbook, defaultPlaybookPath } from "./playbook/playbook.js";
import { NightState } from "./state/night.js";
import { BaselineStore } from "./verify/baseline.js";
import { createCommandRunner, type CommandRunner } from "./verify/commands.js";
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
  /** Skip the Verifier: groups the Fixer commits stay in `verifying`. */
  noVerify?: boolean;
  /** Runs `gh`. Defaults to the real one at an absolute path; tests inject a fake. */
  gh?: GhRunner;
  /** Runs install, test and lint commands. Defaults to `/bin/sh -c`; tests inject a fake. */
  commands?: CommandRunner;
  /** PATH of a target's install, test and lint commands. Tests inject one. */
  commandPath?: (commands: string[]) => string;
  /** Free bytes under a path. Tests inject a fake. */
  freeBytes?: (path: string) => number;
  /** Waits for backoff; tests inject one that does not sleep. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Lets the caller (the CLI's signal handler) reach the night's guard once the shift has built it. */
  control?: ShiftControl;
  /** Run unattended all night: repeat passes until every queue is empty, sleep and re-poll, never exit on a transient failure. Ignored by a dry run. */
  night?: NightOptions;
  /** The learning playbook. Defaults to the one in the Omega home (`PLAYBOOK_FILE` overrides); tests inject one. */
  playbook?: Playbook;
};

export type NightOptions = {
  /** Receives the "RESUMED at ..." line (the CLI prints it). */
  announce?: (line: string) => void;
};

/** Where the playbook lives: `PLAYBOOK_FILE`, else under the Omega home. */
export const playbookPathOf = (config: Pick<Config, "playbookFile">): string => config.playbookFile ?? defaultPlaybookPath();

export type ShiftControl = { guard?: ShiftGuard };

export type TargetOutcome = "drained" | "no_progress" | "unhealthy" | "pass_failed" | "pass_limit" | "disk_low" | "stopped";

export type ShiftSummary = {
  outcomes: { target: string; outcome: TargetOutcome; passes: number; retried: boolean }[];
  /** Set when the shift stopped cleanly because the disk is nearly full; `report` is the file that explains it. */
  stopped?: { reason: "disk_low"; report: string };
  /** Set when the guard stopped the night: the circuit breaker, the budget, the wall clock or a signal. */
  guardStop?: StopInfo;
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
  if (options.dryRun) return runShiftBody(options, undefined);
  const { config, logger, date } = options;
  const day = date.slice(0, 10);
  const guard = new ShiftGuard({
    path: join(config.stateDir, `guard-${date}.json`),
    logger,
    limits: { maxCostUsd: config.maxCostUsd, breakerFailures: config.circuitBreakerFailures, maxWallClockMs: config.maxWallClockMs },
    // Only an unattended night cools down; fix-one and plain runs stop at the first trip.
    ...(options.night ? { cooldown: { ms: config.circuitBreakerCooldownMs } } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  if (options.control) options.control.guard = guard;
  guard.start();
  acquireLock(config.stateDir, day, logger, options.now);
  // The start and end markers let the Reporter tell a crash (a start without an end) from a clean night.
  logger.log({ agent: "shift", target: "-", step: "shift_start", outcome: "start", detail: `date=${day} run=${date}` });
  let end = { outcome: "ok", detail: "" };
  try {
    const summary = await runShiftBody(options, guard);
    const stop = guard.stopReason();
    if (stop !== undefined) end = { outcome: "stopped", detail: stop.reason };
    else if (summary.stopped !== undefined) end = { outcome: "stopped", detail: summary.stopped.reason };
    return stop === undefined ? summary : { ...summary, guardStop: stop };
  } catch (error) {
    // A stop that surfaced inside a preflight or a wait is a clean stop, not an error.
    if (error instanceof StopSignal) {
      end = { outcome: "stopped", detail: error.info.reason };
      return { outcomes: [], guardStop: error.info };
    }
    end = { outcome: "error", detail: error instanceof Error ? error.message : String(error) };
    throw error;
  } finally {
    guard.close();
    releaseLock(config.stateDir, logger);
    logger.log({ agent: "shift", target: "-", step: "shift_end", outcome: end.outcome, detail: end.detail });
    await reportNight(options, day);
  }
}

/** The lock tells `report` the shift is alive, so a trailing start without an end is not read as a crash. A lock problem never fails the shift. */
function acquireLock(stateDir: string, day: string, logger: RunLogger, now?: () => number): void {
  try {
    const written = writeShiftLock(stateDir, day, now ? { now: () => new Date(now()) } : {});
    if (!written) logger.log({ agent: "shift", target: "-", step: "shift_lock", outcome: "held", detail: "another live process holds shift.lock; it is left as it is" });
  } catch (error) {
    logger.log({ agent: "shift", target: "-", step: "shift_lock", outcome: "error", detail: error instanceof Error ? error.message : String(error) });
  }
}

function releaseLock(stateDir: string, logger: RunLogger): void {
  try {
    removeShiftLock(stateDir);
  } catch (error) {
    logger.log({ agent: "shift", target: "-", step: "shift_lock", outcome: "error", detail: error instanceof Error ? error.message : String(error) });
  }
}

/** The Reporter runs at every end of a shift, however it ended; a problem writing the report never fails the shift. */
export async function reportNight(options: Pick<ShiftOptions, "config" | "logger" | "fetch">, day: string): Promise<void> {
  const { config, logger } = options;
  try {
    await writeReport({
      date: day,
      playbookPath: playbookPathOf(config),
      runsDir: config.runsDir,
      stateDir: config.stateDir,
      webhookUrl: config.discordWebhookUrl,
      baseUrl: config.reportBaseUrl,
      logger,
      secrets: [config.sonarToken],
      logFormats: config.logFormats,
      timeZone: config.reportTimeZone,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  } catch (error) {
    logger.log({ agent: "reporter", target: "-", step: "report_written", outcome: "error", detail: error instanceof Error ? error.message : String(error) });
  }
}

async function openPlaybook(options: ShiftOptions): Promise<Playbook | undefined> {
  if (options.playbook) return options.playbook;
  try {
    return await Playbook.open(playbookPathOf(options.config));
  } catch (error) {
    // A playbook that cannot be read costs the crew its memory, not the night.
    options.logger.log({ agent: "playbook", target: "-", step: "playbook_open", outcome: "error", detail: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

async function runShiftBody(options: ShiftOptions, guard: ShiftGuard | undefined): Promise<ShiftSummary> {
  const { config, targets, rules, logger, date } = options;
  const fetchFn: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const ledger = new FileGroupLedger(join(config.stateDir, "groups.json"));
  if (ledger.recovered) logger.log({ agent: "shift", target: "-", step: "load_ledger", outcome: "recovered", detail: "corrupt groups.json moved aside" });
  const git = options.git ?? createGitRunner(undefined, config.gitBin);
  const night = options.night !== undefined && !options.dryRun ? new NightState(config.stateDir, date, options.now) : undefined;
  if (night?.resumed === true) {
    const mine = new Set(targets.map((t) => t.repo));
    const line = resumeLine({ at: new Date((options.now ?? Date.now)()), date, startedAt: night.get().startedAt, restarts: night.get().restarts + 1, completedPasses: night.get().completedPasses, groups: ledger.list().filter((g) => mine.has(g.target)) });
    logger.log({ agent: "shift", target: "-", step: "shift_resumed", outcome: "resumed", detail: line });
    options.night?.announce?.(line);
  }
  night?.begin();
  const playbook = options.dryRun ? undefined : await openPlaybook(options);
  const worktrees = new WorktreeManager({
    git,
    logger,
    worktreesDir: config.worktreesDir,
    checkouts: new CheckoutManager({ git, logger, workdirDir: config.workdirDir }),
    ...(playbook === undefined
      ? {}
      : {
          onFinal: async (record: GroupRecord) => {
            if (await playbook.apply(record)) logger.log({ agent: "playbook", target: record.target, issueKeys: record.issueKeys, step: "playbook_update", outcome: "ok", detail: `${record.rule} ${record.state}` });
          },
        }),
  });
  const disk = new DiskGuard({
    logger,
    minFreeBytes: config.minFreeDiskBytes,
    workdirDir: config.workdirDir,
    worktreesDir: config.worktreesDir,
    storeDir: config.storeDir,
    storeMaxBytes: config.storeMaxBytes,
    ...(options.freeBytes ? { free: options.freeBytes } : {}),
  });
  const fixer = options.dryRun
    ? undefined
    : new Fixer({
        disk,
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
        maxAttempts: config.maxAttemptsPerIssue,
        ...(playbook ? { playbook } : {}),
        ...(guard ? { guard } : {}),
        ...(options.sleep ? { sleep: options.sleep } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
  const fetchSonar = new SonarPrClient({ baseUrl: config.sonarBaseUrl, organization: config.sonarOrg, token: config.sonarToken, fetch: fetchFn });
  const verifier =
    fixer && !options.noVerify
      ? new Verifier({
          logger,
          ledger,
          worktrees,
          git,
          gh: options.gh ?? createGhRunner(config.ghBin),
          sonar: fetchSonar,
          commands: options.commands ?? createCommandRunner(),
          fixer,
          baselines: new BaselineStore(join(config.stateDir, "baseline.json")),
          rules,
          targets: options.knownTargets ?? targets,
          config,
          date,
          disk,
          maxAttempts: config.maxAttemptsPerIssue,
          ...(guard ? { guard } : {}),
          ...(options.commandPath ? { commandPath: options.commandPath } : {}),
          ...(options.sleep ? { sleep: options.sleep } : {}),
          ...(options.now ? { now: options.now } : {}),
        })
      : undefined;
  // Before any target or ledger state is touched: does a worker answer at all, and is gh signed in? Throws when not.
  // Unattended, a failed preflight (both workers down, gh signed out) backs off and tries again, a log line per attempt.
  const sleepFn = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const preflight = async (label: string, run: () => Promise<void>): Promise<void> =>
    night === undefined ? run() : retryPreflight(label, run, { guard, logger, backoffMinutes: config.backoffMinutes, sleep: sleepFn });
  // A restart during a cool-down waits out what is left of it before it asks a worker anything.
  if (night !== undefined) await coolDown({ guard, logger, night, now: options.now ?? Date.now, sleep: sleepFn });
  if (fixer) await preflight("worker preflight", () => fixer.preflight());
  if (verifier) await preflight("gh preflight", () => verifier.preflight());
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
    if (options.dryRun) {
      logger.log({ agent: "shift", target: "-", step: "retry_sonar_timeouts", outcome: "dry_run", detail: "no group was requeued" });
    } else {
      const keys = ledger.requeueSonarTimeouts(targets.map((t) => t.repo));
      logger.log({ agent: "shift", target: "-", step: "retry_sonar_timeouts", outcome: "requeued", detail: `${keys.length} group(s) skipped on a SonarQube analysis timeout are verified again` });
    }
  }
  if (playbook !== undefined) {
    // A group that finished while the last process died before the playbook heard of it is counted now, once.
    try {
      const counted = await playbook.sync(ledger.list());
      logger.log({ agent: "playbook", target: "-", step: "playbook_sync", outcome: "ok", detail: `${counted} finished group(s) the playbook had not counted yet` });
    } catch (error) {
      logger.log({ agent: "playbook", target: "-", step: "playbook_sync", outcome: "error", detail: error instanceof Error ? error.message : String(error) });
    }
  }
  const outcomes: ShiftSummary["outcomes"] = [];
  const visited: Target[] = [];
  /** The open issue count of each visited target at the end of the night, for the report's after column. */
  const countAfter = async (): Promise<void> => {
    if (guard === undefined) return;
    for (const target of visited) {
      try {
        const open = await new SonarClient({ baseUrl: config.sonarBaseUrl, organization: config.sonarOrg, token: config.sonarToken, fetch: fetchFn }).fetchOpenIssues(target.sonarProjectKey);
        logger.log({ agent: "shift", target: target.repo, step: "sonar_open_issues", outcome: "after", openIssues: open.total, detail: `${open.total} open issue(s) on ${target.sonarProjectKey} at the end of the night` });
      } catch (error) {
        logger.log({ agent: "shift", target: target.repo, step: "sonar_open_issues", outcome: "after_failed", detail: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  const finish = async (summary: ShiftSummary): Promise<ShiftSummary> => {
    await countAfter();
    try {
      await playbook?.sync(ledger.list());
    } catch (error) {
      logger.log({ agent: "playbook", target: "-", step: "playbook_sync", outcome: "error", detail: error instanceof Error ? error.message : String(error) });
    }
    const stop = guard?.stopReason();
    // Only the budget and the wall clock end a night for good; a restart continues after any other stop.
    if (night !== undefined && (stop?.reason === "budget" || stop?.reason === "wall_clock")) night.finish(stop.reason);
    return summary;
  };
  const stopForDisk = (step: string): ShiftSummary => {
    const open = [...ledger.list({ state: "fixing" }), ...ledger.list({ state: "verifying" })];
    const report = disk.writeReport(config.runsDir, date.slice(0, 10), step, open);
    logger.log({ agent: "shift", target: "-", step: "disk_stop", outcome: "stopped", detail: `low disk space; report at ${report}` });
    return { outcomes, stopped: { reason: "disk_low", report } };
  };
  if (!options.dryRun && (await disk.low("the shift starts"))) return finish(stopForDisk("the shift starts"));
  const health = new HealthTracker(join(config.stateDir, `health-${date}.json`));
  const client = new SonarClient({ baseUrl: config.sonarBaseUrl, organization: config.sonarOrg, token: config.sonarToken, fetch: fetchFn });
  const ctx = { target: "-" };
  const limit = options.fixLimit;
  // A night's pass lets the Fixer take one batch, then the Verifier clears everything in `verifying` before the next pass.
  // Groups a killed pass already left in `verifying` count against the batch, so a restart in the middle of one never takes a second batch.
  const batch = night === undefined ? undefined : config.fixBatchSize;
  const fixCap = (target: string, n: number): number => {
    const batchLeft = batch === undefined ? Infinity : Math.max(0, batch - (verifier ? ledger.list({ target, state: "verifying" }).length : 0));
    return Math.min(n, limit ?? Infinity, batchLeft);
  };
  const limited: FixerService | undefined = fixer && (limit !== undefined || batch !== undefined) ? { run: (target, n = Infinity) => fixer.run(target, fixCap(target, n)) } : fixer;
  const limitedVerifier: VerifierService | undefined = verifier && limit !== undefined ? { run: (target, n = Infinity) => verifier.run(target, Math.min(n, limit)) } : verifier;
  const runner = new NightShiftRunner({
    stateDir: config.stateDir,
    logger,
    ledger,
    ctx,
    source: client,
    rules,
    fetch: fetchFn,
    ...(limited ? { fixer: limited } : {}),
    ...(limitedVerifier ? { verifier: limitedVerifier } : {}),
    ...(playbook ? { playbook } : {}),
  });
  const maxPasses = options.maxPasses ?? 20;
  let diskStopStep: string | undefined;

  const visit = async (target: Target, retried: boolean) => {
    const slug = targetSlug(target);
    let passes = 0;
    let outcome: TargetOutcome = "pass_limit";
    logger.log({ agent: "shift", target: target.repo, step: "target_start", outcome: retried ? "retry" : "start" });
    if (!visited.includes(target)) visited.push(target);
    while (passes < maxPasses) {
      if (guard?.stopReason() !== undefined) {
        outcome = "stopped";
        break;
      }
      const pass = await runner.runPass(target, date, passes + 1 + (retried ? 100 : 0) + (guard?.generation ?? 0) * 1000);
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
      if (pass.stopped === "guard") {
        outcome = "stopped";
        break;
      }
      if (pass.stopped !== undefined) {
        outcome = "disk_low";
        diskStopStep = `the pass of ${target.repo} could continue`;
        break;
      }
      if (pass.open === 0) outcome = "drained";
      else if (pass.processed === 0) outcome = "no_progress";
      else continue;
      break;
    }
    logger.log({ agent: "shift", target: target.repo, step: "target_end", outcome, detail: `${passes} pass(es)` });
    outcomes.push({ target: target.repo, outcome, passes, retried });
    return outcome;
  };

  /** One visit of the unattended night: passes until the queue is empty, a pass fails or nothing moves. Pass numbers come from the night's state. */
  const visitNight = async (target: Target): Promise<VisitResult> => {
    const slug = targetSlug(target);
    let passes = 0;
    let processed = 0;
    let outcome: TargetOutcome = "pass_limit";
    logger.log({ agent: "shift", target: target.repo, step: "target_start", outcome: "start" });
    if (!visited.includes(target)) visited.push(target);
    while (passes < maxPasses) {
      if (guard?.stopReason() !== undefined) {
        outcome = "stopped";
        break;
      }
      const pass = await runner.runPass(target, date, night!.nextPass(slug) + (guard?.generation ?? 0) * 1000);
      passes++;
      if (pass.status === "failed") {
        // The pass keeps its number, so the next visit resumes the same thread from its checkpoint.
        outcome = health.recordFailure(slug, failureKind(pass)) ? "unhealthy" : "pass_failed";
        break;
      }
      health.recordSuccess(slug);
      if (pass.stopped === "guard") {
        outcome = "stopped";
        break;
      }
      if (pass.stopped !== undefined) {
        outcome = "disk_low";
        diskStopStep = `the pass of ${target.repo} could continue`;
        break;
      }
      night!.completePass(slug);
      if (pass.reused) continue; // finished before the last kill: its work is already counted
      processed += pass.processed;
      // Drained only when nothing is queued, fixing or verifying; a pass limit or a stop is not drained.
      if (pass.open === 0) outcome = "drained";
      else if (pass.processed === 0) outcome = "no_progress";
      else continue;
      break;
    }
    logger.log({ agent: "shift", target: target.repo, step: "target_end", outcome, detail: `${passes} pass(es)` });
    outcomes.push({ target: target.repo, outcome, passes, retried: false });
    // A visit that hit the pass limit has more to do: the round goes on at once instead of sleeping for the poll interval.
    return { outcome, processed: outcome === "pass_limit" ? Math.max(processed, 1) : processed };
  };

  const ordered = [...targets].sort((a, b) => a.priority - b.priority);
  if (night !== undefined) {
    await runRounds({
      targets: ordered,
      visit: visitNight,
      health,
      guard,
      logger,
      night,
      pollMs: config.pollMs,
      retryMs: config.shiftRetryMs,
      now: options.now ?? Date.now,
      sleep: sleepFn,
      halted: () => diskStopStep !== undefined,
    });
    if (diskStopStep !== undefined) return finish(stopForDisk(diskStopStep));
    return finish({ outcomes });
  }
  for (const target of ordered) {
    if (health.isUnhealthy(targetSlug(target))) {
      logger.log({ agent: "shift", target: target.repo, step: "target_start", outcome: "skipped_unhealthy" });
      continue;
    }
    await visit(target, false);
    if (diskStopStep !== undefined) return finish(stopForDisk(diskStopStep));
    if (guard?.stopReason() !== undefined) return finish({ outcomes });
  }
  for (const target of ordered) {
    const slug = targetSlug(target);
    if (!health.canRetry(slug)) continue;
    health.startRetry(slug);
    await visit(target, true);
    if (diskStopStep !== undefined) return finish(stopForDisk(diskStopStep));
    if (guard?.stopReason() !== undefined) return finish({ outcomes });
  }
  return finish({ outcomes });
}
