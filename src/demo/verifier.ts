import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { RetryResult } from "../agents/fixer.js";
import type { VerifierOutput, VerifierService } from "../agents/verifier.js";
import { SYSTEM_PATH } from "../config/binaries.js";
import type { Rules } from "../config/rules.js";
import type { Target } from "../config/targets.js";
import type { GitRunner } from "../git/runner.js";
import type { WorktreeManager } from "../git/worktrees.js";
import type { LogEntry, RunLogger } from "../log/run-logger.js";
import type { CommandResult } from "../verify/commands.js";
import type { CommandReport, FileGroupLedger, GroupRecord, VerifyProgress } from "../state/ledger.js";
import { gitDiffProblems, type Identity } from "../verify/diff-check.js";
import { lintProblems, parseCounts, parseFailingTests, tailOf } from "../verify/test-output.js";
import { isRecordedWorker, RECORDED_FIX_NOTE } from "./recorded.js";
import type { PullRequestStore } from "./pull-requests.js";
import type { Stage } from "./narrator.js";

/** Fixer retries per group before the Verifier gives up, as in the real Verifier. */
export const DEMO_MAX_RETRIES = 2;

const COMMAND_TIMEOUT_MS = 60_000;

export type LocalVerifierDeps = {
  logger: RunLogger;
  ledger: FileGroupLedger;
  worktrees: WorktreeManager;
  git: GitRunner;
  rules: Pick<Rules, "maxLinesPerGroup" | "maxFilesPerGroup" | "denyPathPrefixes" | "denyFileNames">;
  targets: readonly Target[];
  /** The Fixer, for the retries (`Fixer.retry`), exactly as the real Verifier uses it. */
  fixer: { retry(target: Target, key: string): Promise<RetryResult> };
  prs: PullRequestStore;
  /** The bare local fork. The Verifier pushes only to an `origin` that is this directory. */
  forkDir: string;
  stage: Stage;
  /** Absolute path of node, which runs the fixture's tests and lint. */
  node?: string;
  maxRetries?: number;
};

type Final = "pr_open" | "gave_up";

/** Runs node (absolute path, fixed PATH, no shell) with a timeout. Never rejects. */
function runNode(node: string, args: string[], cwd: string): Promise<CommandResult> {
  return new Promise((resolveResult) => {
    const started = performance.now();
    const env = { PATH: SYSTEM_PATH, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0", ...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }) };
    execFile(node, args, { cwd, env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const durationMs = Math.round(performance.now() - started);
      const output = `${stdout}${stderr}`;
      if (error === null) return resolveResult({ exitCode: 0, output, durationMs, timedOut: false });
      const code = (error as NodeJS.ErrnoException).code;
      resolveResult({ exitCode: typeof code === "number" ? code : 1, output: `${output}${typeof code === "number" ? "" : `\n${error.message}`}`, durationMs, timedOut: error.killed === true });
    });
  });
}

/**
 * The demo's Verifier. It runs the real checks that need no network: the real diff caps and signature check
 * (`gitDiffProblems`), the fixture's own `node --test` and a lint stand-in. A failed check goes back to the real Fixer
 * with the exact reason (at most twice). A group that passes is pushed to the bare local fork and its pull request is
 * recorded in a local file; GitHub and SonarQube are never contacted. Every step is saved in the ledger (`verify`
 * progress, `pr`), so a restart never repeats a finished step, pushes twice or records a second pull request.
 */
export class LocalVerifier implements VerifierService {
  private readonly node: string;

  constructor(private readonly deps: LocalVerifierDeps) {
    this.node = deps.node ?? process.execPath;
  }

  private log(target: Pick<Target, "repo">, group: Pick<GroupRecord, "issueKeys">, entry: Omit<LogEntry, "agent" | "target" | "issueKeys">): void {
    this.deps.logger.log({ agent: "verifier", target: target.repo, issueKeys: group.issueKeys, ...entry });
  }

  async run(targetRepo: string, limit: number = Number.POSITIVE_INFINITY): Promise<VerifierOutput> {
    const target = this.deps.targets.find((t) => t.repo === targetRepo);
    if (target === undefined) throw new Error(`verifier: unknown target ${targetRepo}`);
    const out: VerifierOutput = { processed: 0, prOpen: 0, gaveUp: 0, skipped: 0 };
    for (const group of this.deps.ledger.list({ target: target.repo, state: "verifying" }).slice(0, limit)) {
      const final = await this.processGroup(target, group);
      out.processed++;
      if (final === "pr_open") out.prOpen++;
      else out.gaveUp++;
    }
    return out;
  }

  private async processGroup(target: Target, initial: GroupRecord): Promise<Final> {
    const { ledger, fixer, stage } = this.deps;
    const key = initial.key;
    let record = initial;
    const maxRetries = this.deps.maxRetries ?? DEMO_MAX_RETRIES;
    for (;;) {
      if (record.abandon !== undefined) return this.finishAbandon(target, record);
      if (record.retry !== undefined) {
        const feedback = record.retry.reason;
        await this.ensureWorktree(target, record);
        const result = await fixer.retry(target, key);
        record = ledger.get(key)!;
        if (!result.ok) return this.abandon(target, record, `${feedback}\n\nThe Fixer could not correct it: ${result.reason}`);
      }
      const reason = await this.localChecks(target, ledger.get(key)!);
      record = ledger.get(key)!;
      if (reason === undefined) break;
      const used = record.retries ?? 0;
      const failing = record.verify?.tests?.newProblems ?? [];
      const shown = failing.length > 0 ? `tests fail with the fix: ${failing.slice(0, 3).join(" | ")}` : (reason.split("\n")[0] ?? reason);
      if (used >= maxRetries) {
        await stage.report(key, "VERIFY", "GAVE UP", `${shown}; no retries left (after ${used})`);
        return this.abandon(target, record, `${reason}\n\n(after ${used} Fixer retries)`);
      }
      // The count and the reason are saved in one update, so a restart never counts this retry twice.
      record = ledger.update(key, { retries: used + 1, retry: { reason, stage: "pending" }, verify: undefined });
      this.log(target, record, { step: "retry", outcome: "requested", detail: `retry ${used + 1} of ${maxRetries}: ${reason.slice(0, 600)}` });
      await stage.report(key, "VERIFY", "REJECTED", `${shown} -> reason sent back to the Fixer (retry ${used + 1} of ${maxRetries})`);
    }
    record = ledger.get(key)!;
    await this.push(target, record);
    await this.openPullRequest(target, ledger.get(key)!);
    return this.succeed(target, ledger.get(key)!);
  }

  // ---- worktree and identity ------------------------------------------------------------------

  private cloneCwd(target: Target): { cwd: string } {
    const cwd = this.deps.worktrees.cloneDir(target);
    if (cwd === undefined) throw new Error(`there is no clone of ${target.repo}`);
    return { cwd };
  }

  /** The group's worktree, rebuilt at the recorded commit when it is gone. */
  private async ensureWorktree(target: Target, record: GroupRecord): Promise<string> {
    const path = this.deps.worktrees.path(target, record.key);
    if (!existsSync(path)) await this.deps.worktrees.create(target, record, record.commit);
    return path;
  }

  private async identity(target: Target): Promise<Identity> {
    const cwd = this.cloneCwd(target);
    const read = async (name: string) => (await this.deps.git(["config", name], cwd).catch(() => "")).trim();
    const identity = { name: await read("user.name"), email: await read("user.email") };
    if (identity.name === "" || identity.email === "") throw new Error("git user.name or user.email is not configured");
    return identity;
  }

  // ---- the checks -----------------------------------------------------------------------------

  /** Diff caps and signatures, tests, lint. Returns why the fix is rejected, or undefined when all pass. */
  private async localChecks(target: Target, initial: GroupRecord): Promise<string | undefined> {
    const { ledger, git, rules } = this.deps;
    const key = initial.key;
    if (initial.commit === undefined) throw new Error(`verifier: group ${key} is verifying without a commit`);
    let record = initial;
    let progress: VerifyProgress = initial.verify?.sha === initial.commit ? initial.verify : { sha: initial.commit };
    const save = (patch: Partial<VerifyProgress>) => {
      progress = { ...progress, ...patch };
      record = ledger.update(key, { verify: progress });
    };
    const path = await this.ensureWorktree(target, initial);
    const alreadyVerified = progress.diffOk === true && progress.tests?.ok === true && progress.lint?.ok === true;
    if (progress.diffOk !== true) {
      const started = performance.now();
      const problems = await gitDiffProblems({ git, rules, base: `origin/${target.branch}`, record, path, identity: await this.identity(target) });
      this.log(target, record, {
        step: "diff_check",
        outcome: problems.length === 0 ? "ok" : "failed",
        durationMs: Math.round(performance.now() - started),
        detail: problems.length === 0 ? `${record.diff?.files.length ?? "?"} file(s), ${record.diff?.lines ?? "?"} line(s)` : problems.join("; "),
      });
      if (problems.length > 0) return `The Verifier's diff check against ${target.branch} failed:\n- ${problems.join("\n- ")}`;
      save({ diffOk: true });
    }
    if (progress.tests === undefined) save({ tests: await this.runTests(target, record, path) });
    if (progress.tests?.ok === false) return progress.tests.failure ?? "the tests failed";
    if (progress.lint === undefined) save({ lint: await this.runLint(target, record, path) });
    if (progress.lint?.ok === false) return progress.lint.failure ?? "lint failed";
    if (!alreadyVerified) await this.deps.stage.report(key, "VERIFY", "ok", `diff caps + signatures ok; tests ${progress.tests?.passed ?? "?"} pass ${progress.tests?.failed ?? 0} fail; lint ok`);
    return undefined;
  }

  private async runTests(target: Target, record: GroupRecord, path: string): Promise<CommandReport> {
    const result = await runNode(this.node, ["--test", "--test-reporter=tap"], path);
    const counts = parseCounts(result.output);
    const failing = parseFailingTests(result.output);
    const ok = result.exitCode === 0 && !result.timedOut;
    const report: CommandReport = { command: target.test, exitCode: result.exitCode, durationMs: result.durationMs, timedOut: result.timedOut, ...counts, newProblems: failing, baselineFailures: 0, ok };
    if (!ok) {
      report.failure = result.timedOut
        ? `The test command \`${target.test}\` timed out with the fix.`
        : `The test command \`${target.test}\` failed (exit ${result.exitCode}) with the fix${failing.length > 0 ? `; these tests fail with the fix:\n- ${failing.slice(0, 20).join("\n- ")}` : ""}\n\nTest output (end):\n${tailOf(result.output, 1500)}`;
    }
    this.log(target, record, { step: "tests", outcome: ok ? "ok" : "failed", durationMs: result.durationMs, detail: `${target.test}: exit ${result.exitCode}, ${failing.length} failing test(s)${ok ? "" : `; failing: ${failing.slice(0, 5).join(" | ")}`}`.slice(0, 700) });
    return report;
  }

  private async runLint(target: Target, record: GroupRecord, path: string): Promise<CommandReport> {
    const result = await runNode(this.node, ["tools/lint.js"], path);
    const problems = lintProblems(result.output);
    const ok = result.exitCode === 0 && !result.timedOut;
    const report: CommandReport = { command: target.lint, exitCode: result.exitCode, durationMs: result.durationMs, timedOut: result.timedOut, newProblems: problems, baselineFailures: 0, ok };
    if (!ok) report.failure = `The lint command \`${target.lint}\` failed (exit ${result.exitCode}) with the fix${problems.length > 0 ? `; problems:\n- ${problems.slice(0, 20).join("\n- ")}` : ""}\n\nLint output (end):\n${tailOf(result.output, 1500)}`;
    this.log(target, record, { step: "lint", outcome: ok ? "ok" : "failed", durationMs: result.durationMs, detail: `${target.lint}: exit ${result.exitCode}, ${problems.length} problem(s)` });
    return report;
  }

  // ---- the local fork and the pull request record ---------------------------------------------

  /** The push goes only to `origin`, and only when `origin` is the demo's bare local fork. */
  private async assertLocalFork(target: Target): Promise<void> {
    const url = (await this.deps.git(["remote", "get-url", "origin"], this.cloneCwd(target))).trim();
    if (resolve(url) !== resolve(this.deps.forkDir)) throw new Error(`origin is ${url}, not the demo's local fork ${this.deps.forkDir}`);
  }

  /** Pushes the fix commit to the local fork unless the fork's branch already has it. A retry replaces the old commit with a lease. */
  private async push(target: Target, record: GroupRecord): Promise<void> {
    const { git, stage } = this.deps;
    if (record.verify?.pushed === true && record.verify.sha === record.commit) return; // finished before a kill: the step is not repeated or narrated again
    const cwd = this.cloneCwd(target);
    const branch = record.branch ?? "";
    const commit = record.commit ?? "";
    const ref = `refs/heads/${branch}`;
    await this.assertLocalFork(target);
    const started = performance.now();
    const remote = (await git(["ls-remote", "origin", ref], cwd)).trim().split(/\s+/)[0] || undefined;
    if (remote === commit) {
      this.log(target, record, { step: "push", outcome: "already_pushed", detail: `${branch} is at ${commit.slice(0, 12)} on the fork` });
    } else {
      await git(["push", ...(remote === undefined ? [] : [`--force-with-lease=${ref}:${remote}`]), "origin", `${commit}:${ref}`], cwd);
      this.log(target, record, { step: "push", outcome: "ok", durationMs: Math.round(performance.now() - started), detail: `${branch} at ${commit.slice(0, 12)}${remote === undefined ? "" : ` (replaced ${remote.slice(0, 12)})`}` });
    }
    this.deps.ledger.update(record.key, { verify: { ...(record.verify ?? { sha: commit }), sha: commit, pushed: true } });
    await stage.report(record.key, "PUSH", "ok", `${branch} -> local fork ${target.repo} at ${commit.slice(0, 7)} (no GitHub)`);
  }

  private prBody(target: Target, record: GroupRecord): string {
    const progress = record.verify;
    const issues = (record.issues ?? []).map((i) => `- ${i.key} (line ${i.startLine}): ${i.message}`).join("\n");
    const worker = record.worker !== undefined && isRecordedWorker(record.worker) ? RECORDED_FIX_NOTE : `fix by ${record.worker?.id ?? "?"}/${record.worker?.model ?? "?"}`;
    return [
      `Fixes ${record.rule} in ${record.files.join(", ")} (offline demo, recorded locally; nothing was sent to GitHub).`,
      "",
      issues,
      "",
      `- ${worker}`,
      `- diff: ${record.diff?.files.length ?? "?"} file(s), ${record.diff?.lines ?? "?"} changed line(s), within the caps`,
      `- tests: ${target.test}: ${progress?.tests?.passed ?? "?"} passed, ${progress?.tests?.failed ?? 0} failed`,
      `- lint: ${target.lint}: ok`,
      `- Fixer retries used: ${record.retries ?? 0}`,
    ]
      .join("\n")
      .replaceAll(/\n{3,}/g, "\n\n");
  }

  /** Records the group's pull request locally (once per branch) and saves it in the ledger. */
  private async openPullRequest(target: Target, record: GroupRecord): Promise<void> {
    const { ledger, prs, stage } = this.deps;
    if (record.pr === undefined) {
      const title = `fix(sonar): resolve ${record.rule} in ${record.files[0] ?? "group"}`;
      const { pr, created } = prs.record({ title, branch: record.branch ?? "", base: target.branch, commit: record.commit ?? "", rule: record.rule, issueKeys: record.issueKeys, files: record.files, body: this.prBody(target, record) });
      ledger.update(record.key, { pr: { number: pr.number, url: pr.url } });
      this.log(target, record, { step: "pr_open", outcome: created ? "created" : "found_existing", detail: pr.url });
    }
    const pr = ledger.get(record.key)!.pr!;
    await stage.report(record.key, "PR", "ok", `local pull request #${pr.number} recorded (${pr.url}); not on GitHub`);
  }

  private async succeed(target: Target, record: GroupRecord): Promise<Final> {
    const { ledger, worktrees } = this.deps;
    const pr = ledger.get(record.key)!.pr!;
    await worktrees.finish(ledger, target, record.key, "pr_open");
    this.log(target, record, { step: "group_final", outcome: "pr_open", detail: pr.url, ...(record.worker === undefined ? {} : { worker: record.worker.id, model: record.worker.model }) });
    return "pr_open";
  }

  // ---- giving up ------------------------------------------------------------------------------

  /** Records the end of a group first, then cleans up; a restart picks the cleanup up where it stopped. */
  private async abandon(target: Target, record: GroupRecord, reason: string): Promise<Final> {
    const saved = this.deps.ledger.update(record.key, { abandon: { state: "gave_up", reason }, retry: undefined });
    return this.finishAbandon(target, saved);
  }

  /** Deletes the group's branch from the local fork when it was pushed, then moves the group to `gave_up`. */
  private async finishAbandon(target: Target, record: GroupRecord): Promise<Final> {
    const { ledger, worktrees, git } = this.deps;
    const abandon = record.abandon!;
    const branch = record.branch;
    if (branch !== undefined && abandon.deleted !== true) {
      const cwd = this.cloneCwd(target);
      await this.assertLocalFork(target);
      const listing = await git(["ls-remote", "origin", `refs/heads/${branch}`], cwd);
      if (listing.trim() !== "") await git(["push", "origin", "--delete", branch], cwd);
      ledger.update(record.key, { abandon: { ...abandon, deleted: true } });
      this.log(target, record, { step: "branch_deleted", outcome: listing.trim() === "" ? "absent" : "ok", detail: branch });
    }
    await worktrees.finish(ledger, target, record.key, "gave_up", abandon.reason);
    this.log(target, record, { step: "group_final", outcome: "gave_up", detail: abandon.reason.slice(0, 1000), ...(record.worker === undefined ? {} : { worker: record.worker.id, model: record.worker.model }) });
    return "gave_up";
  }
}
