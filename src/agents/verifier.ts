import { existsSync, mkdirSync } from "node:fs";
import { tool, type JsonValue } from "@future-agi/omega-core";
import type { Config } from "../config/env.js";
import type { Rules } from "../config/rules.js";
import type { Target } from "../config/targets.js";
import type { GitRunner } from "../git/runner.js";
import { GitError } from "../git/runner.js";
import type { WorktreeManager } from "../git/worktrees.js";
import { BASELINE_KEY, CommitNotFoundError } from "../git/worktrees.js";
import { GhError, GithubClient, type GhRunner } from "../github/gh.js";
import type { LogEntry, RunLogger } from "../log/run-logger.js";
import { SonarApiError } from "../sonar/client.js";
import { StopSignal, type StopCheck } from "../state/guard.js";
import { judgeAnalysis, type PrAnalysis, type SonarPrClient } from "../sonar/pr.js";
import type { CommandReport, FileGroupLedger, GroupRecord, SonarVerdict, VerifyProgress } from "../state/ledger.js";
import { BaselineStore, type Baseline } from "../verify/baseline.js";
import { commandEnv, commandPath, lintEnv, type CommandResult, type CommandRunner } from "../verify/commands.js";
import { gitDiffProblems } from "../verify/diff-check.js";
import { InfraError, isTransientNetworkText } from "../verify/network.js";
import { buildPrBody } from "../verify/pr-body.js";
import { lintDidNotRun, lintNotRunReason, lintProblems, newItems, normalizeLintProblems, parseCounts, parseFailingTests, tailOf } from "../verify/test-output.js";
import { PreflightError, type RetryResult } from "./fixer.js";

export const VERIFIER_TOOL_NAME = "verifier_verify_groups";

/** Fixer retries per group before the Verifier gives up. */
export const MAX_RETRIES = 2;

export type VerifierOutput = {
  /** Groups that left `verifying` in this call. */
  processed: number;
  prOpen: number;
  gaveUp: number;
  skipped: number;
  stopped?: "disk_low" | "guard";
};

/** What the workflow needs from a Verifier. */
export type VerifierService = { run(target: string, limit?: number): Promise<VerifierOutput> };

export type VerifierDeps = {
  logger: RunLogger;
  ledger: FileGroupLedger;
  worktrees: WorktreeManager;
  git: GitRunner;
  gh: GhRunner;
  sonar: Pick<SonarPrClient, "analysis">;
  commands: CommandRunner;
  /** The Fixer, for the retries (`Fixer.retry`). */
  fixer: { retry(target: Target, key: string): Promise<RetryResult> };
  baselines: BaselineStore;
  rules: Pick<Rules, "maxLinesPerGroup" | "maxFilesPerGroup" | "denyPathPrefixes" | "denyFileNames">;
  targets: readonly Target[];
  config: Pick<Config, "verifyTimeoutMs" | "sonarAnalysisTimeoutMs" | "networkBackoffMinutes" | "networkMaxWaits" | "storeDir" | "sonarBaseUrl">;
  /** The night, YYYY-MM-DD (or longer; only the first ten characters count). Names the baseline. */
  date: string;
  disk?: { low(step: string): Promise<boolean>; pruneStore(): boolean };
  /** The budget guard and circuit breaker: checked before each group, each retry and each wait. */
  guard?: StopCheck;
  /** Tries per group in total: the first one plus the retries (default 3, so `MAX_RETRIES` retries). */
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** The host environment the commands take identity variables from. */
  env?: NodeJS.ProcessEnv;
  /** PATH for a target's commands. Tests inject one; the real one resolves the package managers to absolute paths. */
  commandPath?: (commands: string[]) => string;
};

type Check = { kind: "ok" } | { kind: "fail"; reason: string } | { kind: "stop" };
type Final = "pr_open" | "gave_up" | "skipped" | "stopped";

/** What the steps of one verification share: the group as last saved, its progress for this commit, and how to save more. */
type Run = { target: Target; path: string; progress: VerifyProgress; record: GroupRecord; save: (patch: Partial<VerifyProgress>) => void };
type LogContext = Pick<GroupRecord, "issueKeys">;

/** Tries to reopen a PR the Verifier closed (each one already waits out network trouble), and the pause between two tries. */
export const REOPEN_ATTEMPTS = 3;
export const REOPEN_RETRY_MS = 5000;

/** Seconds between two looks at the SonarQube PR analysis; the last value repeats. */
export const SONAR_POLL_SECONDS = [30, 60, 120, 180, 300];

function lintOutcome(ok: boolean, notChecked: boolean): string {
  if (notChecked) return "not_checked";
  return ok ? "ok" : "failed";
}

/** The log detail of one lint run: not checked, ok with warnings, or exit code and new problems. */
function lintDetail(command: string, result: CommandResult, state: { fresh: readonly string[]; passed: boolean; ok: boolean; notChecked: string | undefined }): string {
  const { fresh } = state;
  if (state.notChecked !== undefined) return `${command}: lint not checked: exit ${result.exitCode}, no problems identified, so nothing was linted: ${state.notChecked}`.slice(0, 700);
  if (state.passed) return `${command}: lint ok: exit 0, ${fresh.length} new warning(s) (not blocking)${fresh.length === 0 ? "" : `: ${fresh.slice(0, 5).join(" | ")}`.slice(0, 700)}`;
  const why = state.ok ? "" : `${result.timedOut ? " (timed out)" : ""}${fresh.length > 0 ? `; new: ${fresh.slice(0, 5).join(" | ")}` : ""}`.slice(0, 700);
  return `${command}: exit ${result.exitCode}, ${fresh.length} new problem(s)${why}`;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Where a failed GitHub, SonarQube or git-remote call goes: wait and retry (transient) or skip the group (permanent). */
function classifyNetwork(error: unknown): { transient: boolean; skipReason: string } | undefined {
  if (error instanceof GhError) return { transient: error.transient, skipReason: "github_error" };
  if (error instanceof GitError) return { transient: isTransientNetworkText(error.stderr), skipReason: "git_remote_error" };
  if (error instanceof SonarApiError) return { transient: error.status === undefined || error.status === 429 || error.status >= 500, skipReason: "sonar_error" };
  return undefined;
}

/**
 * The strict Verifier. It trusts nothing the Fixer says: it re-checks the diff, installs, runs the test and lint
 * commands itself against the night's baseline, publishes a PR on the fork, waits for the SonarQube Cloud
 * analysis of that PR and only then marks it ready. A failed check goes back to the Fixer with the exact reason (at
 * most twice); after that the group gives up, the PR is closed with the reason and the remote branch is deleted.
 * Infrastructure trouble (a failing install, no analysis in time, GitHub unreachable) skips the group instead; it is
 * never held against the Fixer. Every step is saved in the ledger, so a restart never repeats a finished step,
 * pushes twice, opens a second PR or counts an attempt twice.
 */
export class Verifier implements VerifierService {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly paths = new Map<string, string>();

  constructor(private readonly deps: VerifierDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
  }

  private log(target: Pick<Target, "repo">, group: LogContext, entry: Omit<LogEntry, "agent" | "target" | "issueKeys">): void {
    this.deps.logger.log({ agent: "verifier", target: target.repo, issueKeys: group.issueKeys, ...entry });
  }

  /** Before any target is touched: `gh` answers and is signed in. Waits out a network problem like a group would. */
  async preflight(): Promise<void> {
    const ctx = { repo: "-" };
    const none = { issueKeys: [] as string[] };
    try {
      await this.net(ctx, none, "gh auth status", () => this.deps.gh(["auth", "status"]));
    } catch (error) {
      throw new PreflightError(`verifier preflight failed: gh is not usable: ${errorText(error)}`);
    }
    this.log(ctx, none, { step: "preflight", outcome: "ok", detail: "gh is signed in" });
  }

  async run(targetRepo: string, limit: number = Number.POSITIVE_INFINITY): Promise<VerifierOutput> {
    const target = this.deps.targets.find((t) => t.repo === targetRepo);
    if (target === undefined) throw new Error(`verifier: unknown target ${targetRepo}`);
    const { ledger } = this.deps;
    const started = (g: GroupRecord) => (g.verify !== undefined || g.retry !== undefined || g.abandon !== undefined || g.pr !== undefined ? 0 : 1);
    const work = ledger
      .list({ target: target.repo, state: "verifying" })
      .sort((a, b) => started(a) - started(b) || a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);
    const out: VerifierOutput = { processed: 0, prOpen: 0, gaveUp: 0, skipped: 0 };
    for (const group of work) {
      if (this.deps.disk !== undefined && (await this.deps.disk.low("the Verifier takes the next group"))) {
        out.stopped = "disk_low";
        break;
      }
      if (this.deps.guard?.stopReason() !== undefined) {
        out.stopped = "guard";
        break;
      }
      let final: Final;
      try {
        final = await this.processGroup(target, group);
      } catch (error) {
        // A stop in the middle of a group leaves it in `verifying` with its progress saved; the next start resumes it.
        if (!(error instanceof StopSignal)) throw error;
        out.stopped = "guard";
        break;
      }
      if (final === "stopped") {
        out.stopped = "disk_low";
        break;
      }
      out.processed++;
      if (final === "pr_open") out.prOpen++;
      else if (final === "gave_up") out.gaveUp++;
      else out.skipped++;
    }
    if (work.length > 0) this.deps.disk?.pruneStore();
    return out;
  }

  // ---- one group ------------------------------------------------------------------------------

  private async processGroup(target: Target, initial: GroupRecord): Promise<Final> {
    const { ledger } = this.deps;
    const key = initial.key;
    let record = initial;
    const maxRetries = (this.deps.maxAttempts ?? MAX_RETRIES + 1) - 1;
    try {
      for (;;) {
        this.deps.guard?.assertRunning();
        if (record.abandon !== undefined) return await this.completeAbandon(target, record);
        if (record.retry !== undefined) {
          await this.ensureWorktree(target, record);
          const feedback = record.retry.reason;
          const result = await this.deps.fixer.retry(target, key);
          record = ledger.get(key)!;
          if (!result.ok) return await this.abandon(target, record, "gave_up", `${feedback}\n\nThe Fixer could not correct it: ${result.reason}`);
        }
        const check = await this.check(target, ledger.get(key)!);
        record = ledger.get(key)!;
        if (check.kind === "stop") return "stopped";
        if (check.kind === "ok") return await this.succeed(target, record);
        const used = record.retries ?? 0;
        if (used >= maxRetries) return await this.abandon(target, record, "gave_up", `${check.reason}\n\n(after ${used} Fixer retries)`);
        // The count and the reason are saved in one update, so a restart never counts this retry twice.
        record = ledger.update(key, { retries: used + 1, retry: { reason: check.reason, stage: "pending" }, verify: undefined });
        this.log(target, record, { step: "retry", outcome: "requested", detail: `retry ${used + 1} of ${maxRetries}: ${check.reason.slice(0, 600)}` });
      }
    } catch (error) {
      if (!(error instanceof InfraError)) throw error;
      this.log(target, record, { step: "infra", outcome: "skipped", detail: `${error.skipReason}: ${error.message}` });
      return this.abandon(target, ledger.get(key)!, "skipped", `${error.skipReason}: ${error.message}`);
    }
  }

  // ---- the checks -----------------------------------------------------------------------------

  private async check(target: Target, initial: GroupRecord): Promise<Check> {
    const { ledger } = this.deps;
    const key = initial.key;
    if (initial.commit === undefined) throw new Error(`verifier: group ${key} is verifying without a commit`);
    const run: Run = {
      target,
      path: "",
      progress: initial.verify?.sha === initial.commit ? initial.verify : { sha: initial.commit },
      record: initial,
      save: (patch) => {
        run.progress = { ...run.progress, ...patch };
        run.record = ledger.update(key, { verify: run.progress });
      },
    };
    run.path = await this.ensureWorktree(target, initial);
    return (await this.localChecks(run)) ?? (await this.remoteChecks(run));
  }

  /** The diff, install, test and lint checks. Undefined when they all pass. */
  private async localChecks(run: Run): Promise<Check | undefined> {
    const { target, path } = run;
    if (run.progress.diffOk !== true) {
      const problems = await this.diffStep(run);
      if (problems.length > 0) return { kind: "fail", reason: `The Verifier's diff check against ${target.branch} failed:\n- ${problems.join("\n- ")}` };
      run.save({ diffOk: true });
    }
    if (this.deps.disk !== undefined && (await this.deps.disk.low("installing dependencies"))) return { kind: "stop" };

    // The default branch's own result comes first: it is recorded on a clean checkout, before any fix is installed.
    const baseline = run.progress.tests === undefined || run.progress.lint === undefined ? await this.baseline(target, run.record) : undefined;
    if (run.progress.installOk !== true) {
      await this.install(target, run.record, path);
      run.save({ installOk: true });
    }
    if (run.progress.tests === undefined && baseline !== undefined) run.save({ tests: await this.runTests(target, run.record, path, baseline) });
    if (run.progress.tests?.ok === false) return { kind: "fail", reason: run.progress.tests.failure ?? "the tests failed" };
    if (run.progress.lint === undefined && baseline !== undefined) run.save({ lint: await this.runLint(target, run.record, path, baseline) });
    if (run.progress.lint?.ok === false) return { kind: "fail", reason: run.progress.lint.failure ?? "lint failed" };
    return undefined;
  }

  private async diffStep(run: Run): Promise<string[]> {
    const started = performance.now();
    const problems = await this.diffProblems(run.target, run.record, run.path);
    const { record } = run;
    this.log(run.target, record, {
      step: "diff_check",
      outcome: problems.length === 0 ? "ok" : "failed",
      durationMs: Math.round(performance.now() - started),
      detail: problems.length === 0 ? `${record.diff?.files.length ?? "?"} file(s), ${record.diff?.lines ?? "?"} line(s)` : problems.join("; "),
    });
    return problems;
  }

  /** Push, PR, the SonarQube verdict, the final body and (for a PR that is still a draft) `gh pr ready`. */
  private async remoteChecks(run: Run): Promise<Check> {
    const { target } = run;
    const pr = await this.publish(target, run.record, run.path, run.progress, run.save);
    if (run.progress.sonar === undefined) {
      const analysis = await this.waitForAnalysis(target, run.record, pr.number);
      const verdict = judgeAnalysis(run.record, analysis);
      const counts = `gate ${verdict.gate}, ${verdict.stillOpen.length} original issue(s) open, ${verdict.newIssues.length} new`;
      this.log(target, run.record, { step: "sonar_verdict", outcome: verdict.failures.length === 0 ? "ok" : "failed", detail: verdict.failures.length === 0 ? counts : `${counts}: ${verdict.failures.join("; ")}`.slice(0, 1500) });
      if (verdict.newIssues.length > 0) {
        this.log(target, run.record, { step: "sonar_new_issues", outcome: "found", detail: `${verdict.newIssues.length} new issue(s) in the PR analysis: ${verdict.newIssues.slice(0, 10).map((i) => `${i.rule} ${i.message}`).join("; ")}`.slice(0, 1000) });
      }
      run.save({ sonar: { gate: verdict.gate, stillOpen: verdict.stillOpen, newIssues: verdict.newIssues } });
    }
    const failures = this.sonarFailures(run.progress.sonar!);
    if (failures.length > 0) return { kind: "fail", reason: `SonarQube Cloud's analysis of the pull request failed:\n- ${failures.join("\n- ")}` };

    if (run.progress.bodyFinal !== true) {
      await this.net(target, run.record, "gh pr edit", () => this.client(target).editBody(pr.number, this.body(target, run.record, run.progress, pr.number)));
      run.save({ bodyFinal: true });
    }
    if (run.progress.ready !== true) {
      const current = await this.net(target, run.record, "gh pr view", () => this.client(target).viewPr(pr.number));
      if (current.isDraft) await this.net(target, run.record, "gh pr ready", () => this.client(target).markReady(pr.number));
      this.log(target, run.record, { step: "pr_ready", outcome: "ok", detail: `${pr.url} is ready for review (draft: ${current.isDraft})` });
      run.save({ ready: true });
    }
    return { kind: "ok" };
  }

  private sonarFailures(verdict: SonarVerdict): string[] {
    const failures: string[] = [];
    if (verdict.stillOpen.length > 0) failures.push(`${verdict.stillOpen.length} of the original issue(s) are still open in the PR analysis: ${verdict.stillOpen.join(", ")}`);
    if (verdict.newIssues.length > 0) failures.push(`the PR introduces ${verdict.newIssues.length} new issue(s): ${verdict.newIssues.slice(0, 10).map((i) => `${i.rule} "${i.message}" (${i.key})`).join("; ")}`);
    if (verdict.gate !== "OK") failures.push(`the PR quality gate is ${verdict.gate}`);
    return failures;
  }

  private async succeed(target: Target, record: GroupRecord): Promise<Final> {
    const { ledger, worktrees } = this.deps;
    const pr = ledger.get(record.key)!.pr!;
    await worktrees.finish(ledger, target, record.key, "pr_open");
    this.log(target, record, { step: "group_final", outcome: "pr_open", detail: pr.url, ...(record.worker === undefined ? {} : { worker: record.worker.id, model: record.worker.model }) });
    return "pr_open";
  }

  // ---- worktree and git -----------------------------------------------------------------------

  private cloneCwd(target: Target): { cwd: string } {
    const cwd = this.deps.worktrees.cloneDir(target);
    if (cwd === undefined) throw new InfraError(`there is no clone of ${target.repo}`, "clone_missing");
    return { cwd };
  }

  /** The group's worktree, rebuilt at the recorded commit when it is gone (never from the default branch). */
  private async ensureWorktree(target: Target, record: GroupRecord): Promise<string> {
    const path = this.deps.worktrees.path(target, record.key);
    if (!existsSync(path)) {
      try {
        await this.net(target, record, "worktree rebuild", () => this.deps.worktrees.create(target, record, record.commit));
      } catch (error) {
        if (error instanceof CommitNotFoundError) throw new InfraError(error.message, "commit_missing");
        throw error;
      }
    }
    return path;
  }

  private async identity(target: Target): Promise<{ name: string; email: string }> {
    const { git } = this.deps;
    const cwd = this.cloneCwd(target);
    const read = async (name: string) => (await git(["config", name], cwd).catch(() => "")).trim();
    const identity = { name: await read("user.name"), email: await read("user.email") };
    if (identity.name === "" || identity.email === "") throw new InfraError("git user.name or user.email is not configured", "identity_missing");
    return identity;
  }

  private async diffProblems(target: Target, record: GroupRecord, path: string): Promise<string[]> {
    const { git, rules } = this.deps;
    return gitDiffProblems({ git, rules, base: `origin/${target.branch}`, record, path, identity: await this.identity(target) });
  }

  // ---- commands -------------------------------------------------------------------------------

  private pathFor(target: Target): string {
    let path = this.paths.get(target.repo);
    if (path === undefined) {
      const commands = [target.install, target.test, target.lint];
      try {
        path = (this.deps.commandPath ?? ((c: string[]) => commandPath(c)))(commands);
      } catch (error) {
        throw new InfraError(errorText(error), "tool_missing");
      }
      this.paths.set(target.repo, path);
    }
    return path;
  }

  private async exec(target: Target, cwd: string, command: string, extraEnv: Record<string, string> = {}): Promise<CommandResult> {
    const { config } = this.deps;
    mkdirSync(config.storeDir, { recursive: true });
    return this.deps.commands({ command, cwd, timeoutMs: config.verifyTimeoutMs, env: { ...commandEnv(config.storeDir, this.pathFor(target), this.deps.env ?? process.env), ...extraEnv } });
  }

  /** The target's lint, with only the target's own ESLint config in play (see `lintEnv`). */
  private async execLint(target: Target, cwd: string): Promise<CommandResult> {
    return this.exec(target, cwd, target.lint, lintEnv(cwd));
  }

  /** Installs with the shared store. A second failure is infrastructure: the caller skips the group. */
  private async install(target: Target, ctx: LogContext, path: string): Promise<void> {
    let last = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const result = await this.exec(target, path, target.install);
      const ok = result.exitCode === 0 && !result.timedOut;
      this.log(target, ctx, { step: "install", outcome: ok ? "ok" : "failed", durationMs: result.durationMs, detail: `${target.install} (attempt ${attempt} of 2)${ok ? "" : `: ${result.timedOut ? "timed out" : `exit ${result.exitCode}`}`}` });
      if (ok) return;
      last = result.timedOut ? `timed out after ${Math.round(this.deps.config.verifyTimeoutMs / 60_000)} min` : tailOf(result.output, 1200);
    }
    throw new InfraError(`\`${target.install}\` failed twice: ${last}`, "install_failed");
  }

  /** The default branch's test and lint result, recorded once per night on a clean checkout. */
  private async baseline(target: Target, ctx: LogContext): Promise<Baseline> {
    const { baselines, worktrees, logger } = this.deps;
    const day = this.deps.date.slice(0, 10);
    let entry = baselines.get(target.repo, day);
    if (entry === undefined) {
      const started = performance.now();
      const tree = await this.net(target, ctx, "baseline checkout", () => worktrees.createBaseline(target));
      try {
        entry = await this.measureBaseline(target, ctx, tree.path, tree.sha, day);
      } finally {
        await worktrees.remove(target, BASELINE_KEY);
      }
      baselines.put(target.repo, entry);
      logger.log({
        agent: "verifier",
        target: target.repo,
        step: "baseline",
        outcome: entry.installOk ? "recorded" : "install_failed",
        durationMs: Math.round(performance.now() - started),
        detail: entry.installOk ? `${tree.sha.slice(0, 12)}: ${entry.testFailures.length} failing test(s), test exit ${entry.testExit}, lint exit ${entry.lintExit}${entry.lintNotRun === undefined ? "" : ` (lint not checked: ${entry.lintNotRun})`}` : (entry.installError ?? "install failed"),
      });
    }
    if (!entry.installOk) throw new InfraError(`the default branch could not be installed, so there is no baseline: ${entry.installError ?? ""}`.trim(), "baseline_unavailable");
    return entry;
  }

  private async measureBaseline(target: Target, ctx: LogContext, path: string, sha: string, day: string): Promise<Baseline> {
    const base = { day, sha, recordedAt: new Date(this.now()).toISOString() };
    try {
      await this.install(target, ctx, path);
    } catch (error) {
      if (!(error instanceof InfraError) || error.skipReason !== "install_failed") throw error;
      return { ...base, installOk: false, installError: error.message, testExit: -1, testTimedOut: false, testFailures: [], lintExit: -1, lintProblems: [] };
    }
    const tests = await this.exec(target, path, target.test);
    const lint = await this.execLint(target, path);
    const problems = lintProblems(lint.output, path);
    return {
      ...base,
      installOk: true,
      testExit: tests.timedOut ? -1 : tests.exitCode,
      testTimedOut: tests.timedOut,
      testFailures: parseFailingTests(tests.output),
      lintExit: lint.timedOut ? -1 : lint.exitCode,
      lintProblems: problems,
      ...(!lint.timedOut && lintDidNotRun(lint.exitCode, problems) ? { lintNotRun: lintNotRunReason(lint.output, lint.exitCode) } : {}),
    };
  }

  private minutes(): number {
    return Math.round(this.deps.config.verifyTimeoutMs / 60_000);
  }

  private async runTests(target: Target, ctx: LogContext, path: string, baseline: Baseline): Promise<CommandReport> {
    const result = await this.exec(target, path, target.test);
    const ids = parseFailingTests(result.output);
    const fresh = newItems(baseline.testFailures, ids);
    const report: CommandReport = {
      command: target.test,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      ...parseCounts(result.output),
      newProblems: fresh,
      baselineFailures: ids.length - fresh.length,
      ok: true,
    };
    const passed = result.exitCode === 0 && !result.timedOut;
    if (!passed) {
      if (result.timedOut) {
        report.ok = false;
        report.failure = `The test command \`${target.test}\` timed out after ${this.minutes()} minutes with the fix.\n${tailOf(result.output, 1500)}`;
      } else if (ids.length === 0 && baseline.testExit !== 0) {
        throw new InfraError(`\`${target.test}\` fails (exit ${result.exitCode}) with the fix and on the default branch, and no failing test could be identified to compare`, "tests_inconclusive");
      } else if (ids.length === 0 || fresh.length > 0) {
        report.ok = false;
        report.failure = `The test command \`${target.test}\` failed (exit ${result.exitCode}) with the fix${fresh.length > 0 ? `; these tests fail with the fix and not on the default branch:\n- ${fresh.slice(0, 20).join("\n- ")}` : " (no failing test could be identified; the default branch passes)"}\n\nTest output (end):\n${tailOf(result.output)}`;
      }
    }
    const why = report.ok ? "" : `${result.timedOut ? " (timed out)" : ""}${fresh.length > 0 ? `; failing: ${fresh.slice(0, 5).join(" | ")}` : ""}`.slice(0, 700);
    this.log(target, ctx, { step: "tests", outcome: report.ok ? "ok" : "failed", durationMs: result.durationMs, detail: `${target.test}: exit ${result.exitCode}, ${fresh.length} new failure(s), ${report.baselineFailures} also on the default branch${why}` });
    return report;
  }

  private async runLint(target: Target, ctx: LogContext, path: string, baseline: Baseline): Promise<CommandReport> {
    const result = await this.execLint(target, path);
    // Baselines recorded before the normalisation hold runtime warnings and the baseline checkout's absolute paths.
    const known = normalizeLintProblems(baseline.lintProblems, this.deps.worktrees.path(target, BASELINE_KEY));
    const fresh = newItems(known, lintProblems(result.output, path));
    const passed = result.exitCode === 0 && !result.timedOut;
    const unidentified = !passed && fresh.length === 0 && baseline.lintExit === 0;
    // The default branch could not be linted (exit 2 or higher, no problem lines): a fix that adds no problem line cannot be told apart from it.
    const baselineBlind = baseline.lintExit >= 2 && baseline.lintProblems.length === 0;
    const notChecked = !passed && !result.timedOut && baselineBlind && fresh.length === 0;
    const ok = passed || notChecked || (!result.timedOut && fresh.length === 0 && baseline.lintExit !== 0);
    const report: CommandReport = { command: target.lint, exitCode: result.exitCode, durationMs: result.durationMs, timedOut: result.timedOut, newProblems: fresh, baselineFailures: 0, ok };
    if (notChecked) report.notChecked = lintNotRunReason(result.output, result.exitCode);
    if (!ok) {
      report.failure = result.timedOut
        ? `The lint command \`${target.lint}\` timed out after ${this.minutes()} minutes with the fix.`
        : `The lint command \`${target.lint}\` failed (exit ${result.exitCode}) with the fix${unidentified ? "" : `; new problems:\n- ${fresh.slice(0, 20).join("\n- ")}`}\n\nLint output (end):\n${tailOf(result.output)}`;
    }
    const detail = lintDetail(target.lint, result, { fresh, passed, ok, notChecked: report.notChecked });
    this.log(target, ctx, { step: "lint", outcome: lintOutcome(ok, notChecked), durationMs: result.durationMs, detail });
    if (passed && fresh.length > 0) {
      this.log(target, ctx, { step: "lint_warnings", outcome: "not_blocking", detail: `${fresh.length} new lint warning(s) (not blocking): ${fresh.slice(0, 10).join(" | ")}`.slice(0, 1500) });
    }
    return report;
  }

  // ---- GitHub and SonarQube -------------------------------------------------------------------

  private client(target: Target): GithubClient {
    return new GithubClient(this.deps.gh, target.repo, target.upstream);
  }

  private body(target: Target, record: GroupRecord, progress: VerifyProgress, prNumber: number | undefined): string {
    return buildPrBody({
      group: record,
      sonarBaseUrl: this.deps.config.sonarBaseUrl,
      projectKey: target.sonarProjectKey,
      tests: progress.tests,
      lint: progress.lint,
      sonar: progress.sonar,
      prNumber,
    });
  }

  /**
   * Runs a call to GitHub, SonarQube or a git remote. A network problem waits 1, 5, 15 minutes (the last value
   * repeats, up to `networkMaxWaits` in a row) and tries again without costing a retry; running out of waits skips
   * the group as `network_unavailable`. Any other failure of such a call skips it too. Errors of other kinds pass through.
   */
  private async net<T>(target: Pick<Target, "repo">, ctx: LogContext, label: string, call: () => Promise<T>): Promise<T> {
    const { config } = this.deps;
    for (let waits = 0; ; waits++) {
      try {
        return await call();
      } catch (error) {
        const kind = classifyNetwork(error);
        if (kind === undefined) throw error;
        if (!kind.transient) throw new InfraError(`${label} failed: ${errorText(error)}`, kind.skipReason);
        if (waits >= config.networkMaxWaits) throw new InfraError(`${label} still failing after ${waits} waits: ${errorText(error)}`, "network_unavailable");
        const minutes = config.networkBackoffMinutes[Math.min(waits, config.networkBackoffMinutes.length - 1)] ?? 15;
        // Never wait past the night's wall-clock limit; the group keeps its saved progress for the next start.
        const waitMs = Math.min(minutes * 60_000, this.deps.guard?.remainingMs() ?? Number.POSITIVE_INFINITY);
        this.log(target, ctx, { step: "network_wait", outcome: "waiting_for_network", durationMs: waitMs, detail: `${label}: ${errorText(error).slice(0, 300)}; retry in ${minutes} min (wait ${waits + 1} of ${config.networkMaxWaits})` });
        await this.sleep(waitMs);
        if (waitMs < minutes * 60_000) this.deps.guard?.assertRunning();
      }
    }
  }

  /** The push goes only to `origin`, and only when `origin` is the fork. */
  private async assertFork(target: Target): Promise<void> {
    const url = (await this.deps.git(["remote", "get-url", "origin"], this.cloneCwd(target))).trim().toLowerCase();
    const plain = url.endsWith(".git") ? url.slice(0, -4) : url;
    const fork = target.repo.toLowerCase();
    if (!(plain.endsWith(`/${fork}`) || plain.endsWith(`:${fork}`)) || plain.endsWith(target.upstream.toLowerCase())) {
      throw new InfraError(`origin is ${url}, not the fork ${target.repo}`, "origin_is_not_the_fork");
    }
  }

  /** Pushes the fix commit to the fork unless the remote branch already has it. A retry replaces the old commit with a lease. */
  private async push(target: Target, record: GroupRecord): Promise<void> {
    const { git } = this.deps;
    const cwd = this.cloneCwd(target);
    const branch = record.branch ?? "";
    const commit = record.commit ?? "";
    const ref = `refs/heads/${branch}`;
    await this.assertFork(target);
    const started = performance.now();
    const listing = await this.net(target, record, "git ls-remote", () => git(["ls-remote", "origin", ref], cwd));
    const remote = listing.trim().split(/\s+/)[0] || undefined;
    if (remote === commit) {
      this.log(target, record, { step: "push", outcome: "already_pushed", detail: `${branch} is at ${commit.slice(0, 12)} on the fork` });
      return;
    }
    const args = ["push", ...(remote === undefined ? [] : [`--force-with-lease=${ref}:${remote}`]), "origin", `${commit}:${ref}`];
    await this.net(target, record, "git push", () => git(args, cwd));
    this.log(target, record, { step: "push", outcome: "ok", durationMs: Math.round(performance.now() - started), detail: `${branch} at ${commit.slice(0, 12)}${remote === undefined ? "" : ` (replaced ${remote.slice(0, 12)})`}` });
  }

  /**
   * Pushes, then finds or opens the group's PR with the night-shift label. It is opened as a normal PR because
   * SonarQube Cloud does not analyse drafts; a PR found again that is still a draft (older code) is marked ready
   * before the analysis is awaited.
   */
  private async publish(target: Target, record: GroupRecord, path: string, progress: VerifyProgress, save: (patch: Partial<VerifyProgress>) => void): Promise<{ number: number; url: string }> {
    const { ledger, git } = this.deps;
    if (progress.pushed !== true) {
      await this.push(target, record);
      save({ pushed: true });
    }
    const known = ledger.get(record.key)!.pr;
    if (known !== undefined) {
      if (progress.sonar === undefined) {
        const current = await this.net(target, record, "gh pr view", () => this.client(target).viewPr(known.number));
        await this.undraft(target, record, known, current, progress, save);
      }
      return known;
    }
    const branch = record.branch ?? "";
    const existing = await this.net(target, record, "gh pr list", () => this.client(target).findOpenPr(branch));
    let pr: { number: number; url: string };
    if (existing === undefined) {
      const title = (await git(["log", "-1", "--format=%s", "HEAD"], { cwd: path })).trim();
      await this.net(target, record, "gh label", () => this.client(target).ensureLabel());
      pr = await this.net(target, record, "gh pr create", () => this.client(target).createPr({ base: target.branch, head: branch, title, body: this.body(target, record, progress, undefined) }));
      this.log(target, record, { step: "pr_open", outcome: "created", detail: pr.url });
    } else {
      pr = { number: existing.number, url: existing.url };
      this.log(target, record, { step: "pr_open", outcome: "found_existing", detail: pr.url });
      // Saved first: the close and reopen below must find the PR again after a restart, even while it is closed.
      ledger.update(record.key, { pr });
      if (progress.sonar === undefined) await this.undraft(target, record, pr, existing, progress, save);
    }
    ledger.update(record.key, { pr });
    return pr;
  }

  /**
   * A PR opened by older code may still be a draft, which SonarQube Cloud never analyses: mark it ready before
   * waiting. SonarQube Cloud does not react to ready-for-review either, only to PR events, so a PR that was a draft
   * and has no analysis yet is closed and reopened once. The progress records it (`needed`, then `done`), so a restart
   * finishes a half-done reopen and never repeats a finished one. A PR the Verifier opened itself never gets here.
   */
  private async undraft(target: Target, record: GroupRecord, pr: { number: number; url: string }, current: { isDraft: boolean; state: string }, progress: VerifyProgress, save: (patch: Partial<VerifyProgress>) => void): Promise<void> {
    if (progress.reopen === "needed") {
      await this.reopenPr(target, record, pr, current.state, save);
      return;
    }
    if (!current.isDraft || progress.reopen === "done") return;
    await this.net(target, record, "gh pr ready", () => this.client(target).markReady(pr.number));
    this.log(target, record, { step: "pr_open", outcome: "marked_ready", detail: `${pr.url} was a draft; marked ready for review so SonarQube Cloud analyses it` });
    save({ reopen: "needed" });
    await this.reopenPr(target, record, pr, "OPEN", save);
  }

  /**
   * Closes the PR (when it is still open) and reopens it. The close alone never ends the step: a failing reopen is
   * retried, and when it cannot be done the group is skipped as an infrastructure problem (the branch stays, the PR is
   * not touched again, and the log says the PR is closed).
   */
  private async reopenPr(target: Target, record: GroupRecord, pr: { number: number; url: string }, state: string, save: (patch: Partial<VerifyProgress>) => void): Promise<void> {
    if (state === "OPEN") await this.net(target, record, "gh pr close", () => this.client(target).closeQuietly(pr.number));
    let lastError: unknown;
    for (let attempt = 1; attempt <= REOPEN_ATTEMPTS; attempt++) {
      try {
        await this.net(target, record, "gh pr reopen", () => this.client(target).reopen(pr.number));
        save({ reopen: "done" });
        this.log(target, record, { step: "pr_open", outcome: "reopened", detail: `${pr.url} closed and reopened so SonarQube Cloud analyses it (it ignores ready-for-review)` });
        return;
      } catch (error) {
        if (!(error instanceof InfraError)) throw error;
        lastError = error;
        this.log(target, record, { step: "pr_open", outcome: "reopen_failed", detail: `${pr.url} attempt ${attempt} of ${REOPEN_ATTEMPTS}: ${errorText(error).slice(0, 300)}` });
        if (attempt < REOPEN_ATTEMPTS) await this.sleep(REOPEN_RETRY_MS);
      }
    }
    const reason = errorText(lastError);
    this.log(target, record, { step: "pr_open", outcome: "reopen_gave_up", detail: `${pr.url} is CLOSED and could not be reopened after ${REOPEN_ATTEMPTS} attempts (${reason.slice(0, 300)}); reopen it by hand. The branch is kept.` });
    throw new InfraError(`pull request ${pr.url} was closed and could not be reopened: ${reason}`, "pr_reopen_failed");
  }

  /** Polls the PR analysis with backoff until it exists for the pushed commit, or the time is up (infrastructure, not the Fixer's fault). */
  private async waitForAnalysis(target: Target, record: GroupRecord, pr: number): Promise<PrAnalysis> {
    const { config } = this.deps;
    const started = this.now();
    for (let poll = 0; ; poll++) {
      this.deps.guard?.assertRunning();
      const analysis = await this.net(target, record, "SonarQube analysis", () => this.deps.sonar.analysis(target.sonarProjectKey, pr, record.commit));
      if (analysis !== undefined) {
        this.log(target, record, { step: "sonar_wait", outcome: "analysed", durationMs: this.now() - started, detail: `pull request #${pr}: gate ${analysis.gate}, after ${poll + 1} look(s)` });
        return analysis;
      }
      const remaining = config.sonarAnalysisTimeoutMs - (this.now() - started);
      if (remaining <= 0) {
        this.log(target, record, { step: "sonar_wait", outcome: "timeout", durationMs: this.now() - started, detail: `no analysis of pull request #${pr} after ${Math.round(config.sonarAnalysisTimeoutMs / 60_000)} min` });
        throw new InfraError(`SonarQube Cloud did not analyse pull request #${pr} within ${Math.round(config.sonarAnalysisTimeoutMs / 60_000)} minutes`, "sonar_analysis_timeout");
      }
      const seconds = SONAR_POLL_SECONDS[Math.min(poll, SONAR_POLL_SECONDS.length - 1)] ?? 300;
      await this.sleep(Math.min(seconds * 1000, remaining));
    }
  }

  // ---- giving up ------------------------------------------------------------------------------

  /** Records the end of a group first, then does the cleanup it needs; a restart picks the cleanup up where it stopped. */
  private async abandon(target: Target, record: GroupRecord, state: "gave_up" | "skipped", reason: string): Promise<Final> {
    const saved = this.deps.ledger.update(record.key, { abandon: { state, reason }, retry: undefined });
    return this.completeAbandon(target, saved);
  }

  /**
   * `gave_up`: closes the PR with the reason as a comment, deletes the remote branch, then moves the group and
   * removes the worktree. `skipped` touches nothing on GitHub (a PR waiting for its analysis stays open).
   */
  private async completeAbandon(target: Target, record: GroupRecord): Promise<Final> {
    const { ledger, worktrees, git } = this.deps;
    let abandon = record.abandon!;
    if (abandon.state === "gave_up") {
      if (record.pr !== undefined && abandon.closed !== true) {
        const pr = record.pr;
        const current = await this.net(target, record, "gh pr view", () => this.client(target).viewPr(pr.number));
        if (current.state === "OPEN") {
          const comment = `Closed by the night-crew Verifier: the fix could not be verified after ${record.retries ?? 0} Fixer retr${record.retries === 1 ? "y" : "ies"}.\n\nReason:\n\n${abandon.reason.slice(0, 20_000)}`;
          await this.net(target, record, "gh pr close", () => this.client(target).close(pr.number, comment));
        }
        abandon = { ...abandon, closed: true };
        ledger.update(record.key, { abandon });
        this.log(target, record, { step: "pr_closed", outcome: "ok", detail: pr.url });
      }
      if (record.branch !== undefined && abandon.deleted !== true) {
        const branch = record.branch;
        const cwd = this.cloneCwd(target);
        await this.assertFork(target);
        const listing = await this.net(target, record, "git ls-remote", () => git(["ls-remote", "origin", `refs/heads/${branch}`], cwd));
        if (listing.trim() !== "") await this.net(target, record, "git push --delete", () => git(["push", "origin", "--delete", branch], cwd));
        abandon = { ...abandon, deleted: true };
        ledger.update(record.key, { abandon });
        this.log(target, record, { step: "branch_deleted", outcome: listing.trim() === "" ? "absent" : "ok", detail: branch });
      }
    }
    await worktrees.finish(ledger, target, record.key, abandon.state, abandon.reason);
    this.log(target, record, { step: "group_final", outcome: abandon.state, detail: abandon.reason.slice(0, 1000), ...(record.worker === undefined ? {} : { worker: record.worker.id, model: record.worker.model }) });
    return abandon.state;
  }
}

export function createVerifierTool(verifier: VerifierService) {
  return tool({
    name: VERIFIER_TOOL_NAME,
    description: "Verifies each group the Fixer left in verifying: runs the checks itself, opens a pull request on the fork and waits for the SonarQube Cloud analysis.",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string" }, fixed: { type: "number" } },
      required: ["target"],
    },
    annotations: { idempotent: true },
    execute: async (input: JsonValue) => {
      const { target, fixed } = input as { target: string; fixed?: number | string };
      const out = await verifier.run(target);
      // The pass counts the groups the Fixer moved as well, so a pass that only fixed still counts as progress.
      return { ...out, processed: out.processed + (Number(fixed) || 0) } as unknown as JsonValue;
    },
  });
}
