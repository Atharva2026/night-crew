import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tool, type JsonValue } from "@future-agi/omega-core";
import type { Config } from "../config/env.js";
import type { Rules } from "../config/rules.js";
import type { Target } from "../config/targets.js";
import type { GitRunner } from "../git/runner.js";
import type { WorktreeManager } from "../git/worktrees.js";
import type { LogEntry, RunLogger } from "../log/run-logger.js";
import type { FetchLike } from "../sonar/client.js";
import { StopSignal, type StopCheck } from "../state/guard.js";
import { WORKER_FAILURE_PREFIX, type DiffStats, type FileGroupLedger, type FixerStep, type GroupRecord } from "../state/ledger.js";
import type { Playbook } from "../playbook/playbook.js";
import { classifyFailure, detectQuestion, failureSummary, parseResult, parseTirionUsage, quotaWaitMs, type TirionUsage } from "../worker/answer.js";
import { ollamaReachable } from "../worker/ollama.js";
import { answerPath, type WorkerList, type WorkerOutcome, type WorkerRunner, type WorkerSpec } from "../worker/profile.js";
import type { WorkerStateStore } from "../worker/state.js";
import { PROBE_PROMPT, buildTask, readGuidelines } from "../worker/task.js";

export const FIXER_TOOL_NAME = "fixer_fix_groups";

export type FixerOutput = {
  /** Groups that left the queue in this call: verifying, rejected or gave_up. */
  processed: number;
  verifying: number;
  rejected: number;
  gaveUp: number;
  /** Set when the run stopped early: the disk is nearly full, or the guard (breaker, budget, clock, signal) said stop. */
  stopped?: "disk_low" | "guard";
};

/** What the workflow needs from a Fixer. */
export type FixerService = { run(target: string, limit?: number): Promise<FixerOutput> };

/** What `Fixer.retry` reports to the Verifier. */
export type RetryResult = { ok: true } | { ok: false; reason: string };

/** Thrown by `Fixer.preflight` when no worker answers a tiny prompt. */
export class PreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreflightError";
  }
}

export type FixerDeps = {
  logger: RunLogger;
  ledger: FileGroupLedger;
  worktrees: WorktreeManager;
  git: GitRunner;
  runner: WorkerRunner;
  state: WorkerStateStore;
  workers: WorkerList;
  rules: Pick<Rules, "maxLinesPerGroup" | "maxFilesPerGroup" | "ruleNames">;
  fetch: FetchLike;
  targets: readonly Target[];
  config: Pick<Config, "backoffMinutes" | "fallbackAfterFailures" | "fallbackProbeMinutes" | "ollamaBaseUrl"> & Partial<Pick<Config, "fallbackPreflightTimeoutMs">>;
  /** What earlier nights taught: hints for the task prompt and which rules to leave for last. */
  playbook?: Pick<Playbook, "hints" | "fragileFiles" | "isDeprioritized">;
  /** Stops the run before a group when the disk is nearly full. */
  disk?: { low(step: string): Promise<boolean> };
  /** The budget guard and circuit breaker: checked before each group, each worker attempt and each backoff. */
  guard?: StopCheck;
  /** Called after each saved step of a group (and of a Verifier retry). The offline demo narrates and paces the steps with it. */
  afterStep?: (step: FixerStep, record: GroupRecord, info: { retry: boolean }) => Promise<void> | void;
  /** Worker runs per group before it gives up on a worker failure (default 3). */
  maxAttempts?: number;
  /** Waits; tests inject one that records instead of sleeping. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/** Thrown by `Fixer.run` when git has no `user.name` or `user.email` to commit as. */
export class IdentityMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdentityMissingError";
  }
}

/** How long the primary probe may take. */
const PROBE_TIMEOUT_MS = 5 * 60_000;

/** The preflight prompt may take this long. */
const PREFLIGHT_TIMEOUT_MS = 120_000;

/** The fallback's preflight may take longer: the local model is slow on a cold start. */
export const FALLBACK_PREFLIGHT_TIMEOUT_MS = 600_000;

/** Questions a worker may put to nobody before the group is skipped. The first one is answered by the Fixer and retried. */
const MAX_QUESTIONS = 2;

/** The Fixer's own answer to a worker's question: nobody is there, so it decides conservatively. */
export function autoAnswer(question: string): string {
  return `You asked: "${question}"\nNobody is available to answer questions: this run is unattended. Do not ask again. Take the most conservative reading of the rules above and make the smallest change, or, if that is not possible, end with RESULT: could_not_fix and the reason.`;
}

/** A non-transient worker failure without a RESULT line is retried until this many runs failed in total. */
export const MAX_WORKER_ATTEMPTS = 3;

/** Longest raw worker error kept in the ledger. */
const RAW_ERROR_MAX = 2000;

/** Longest explanation kept in the ledger. */
const EXPLANATION_MAX = 500;

/** Longest stretch of the full answer kept for the pull request body. */
const ANSWER_TEXT_MAX = 2500;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type Final = "verifying" | "rejected" | "gave_up" | "skipped";

type Attempt = {
  answer: { result: "fixed" | "could_not_fix"; explanation: string; text: string };
  spec: WorkerSpec;
  usage: TirionUsage;
} | { failure: string; raw: string; spec: WorkerSpec; usage: TirionUsage; /** The worker kept asking questions nobody can answer: the group is skipped, not given up. */ skip?: true };

type LogTarget = Pick<Target, "repo">;
type PreflightRun = { ok: true } | { ok: false; transient: boolean; summary: string; raw: string; text: string };

export type NumstatEntry = { path: string; added: number; deleted: number; binary: boolean };

/** Parses `git diff --numstat` (`added<TAB>deleted<TAB>path`; binary files print `-`). */
export function parseNumstat(text: string): NumstatEntry[] {
  const entries: NumstatEntry[] = [];
  for (const line of text.split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const binary = parts[0] === "-" || parts[1] === "-";
    entries.push({ path: parts.slice(2).join("\t"), added: binary ? 0 : Number(parts[0]), deleted: binary ? 0 : Number(parts[1]), binary });
  }
  return entries;
}

/**
 * The real Fixer. For each queued group it makes a worktree, asks the worker for the smallest fix,
 * enforces the caps, commits and moves the group to `verifying`. Each step is saved in the ledger
 * (`worktree_ready`, `tirion_done`, `committed`), so a restart resumes at the last one and never runs the
 * worker again for a group that already has an answer. Transient model failures wait and retry (never
 * counted against the group); two in a row on the primary switch to the Ollama fallback.
 */
export class Fixer implements FixerService {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: FixerDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
  }

  async run(targetRepo: string, limit: number = Number.POSITIVE_INFINITY): Promise<FixerOutput> {
    const target = this.deps.targets.find((t) => t.repo === targetRepo);
    if (target === undefined) throw new Error(`fixer: unknown target ${targetRepo}`);
    const { ledger } = this.deps;
    // Groups a killed run left in `fixing` resume first, then the queue.
    const { playbook } = this.deps;
    // Rules the playbook says rarely work go last (a stable sort keeps the triage order inside each part).
    const queued = ledger.list({ target: target.repo, state: "queued" }).sort((a, b) => Number(playbook?.isDeprioritized(a.rule) ?? false) - Number(playbook?.isDeprioritized(b.rule) ?? false));
    const work = [...ledger.list({ target: target.repo, state: "fixing" }), ...queued].slice(0, limit);
    const out: FixerOutput = { processed: 0, verifying: 0, rejected: 0, gaveUp: 0 };
    if (work.length > 0) await this.requireIdentity(target);
    for (const group of work) {
      if (this.deps.disk !== undefined && (await this.deps.disk.low("the Fixer takes the next group"))) {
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
        // A stop in the middle of a group leaves it where it is (fixing); the next start resumes it.
        if (!(error instanceof StopSignal)) throw error;
        out.stopped = "guard";
        break;
      }
      out.processed++;
      if (final === "verifying") out.verifying++;
      else if (final === "rejected") out.rejected++;
      else out.gaveUp++;
    }
    return out;
  }

  /**
   * Commits are made as whoever git is configured as; the code never invents an identity. Fails before
   * any group changes when `user.name` or `user.email` is empty.
   */
  private async requireIdentity(target: Target): Promise<void> {
    const cwd = this.deps.worktrees.cloneDir(target);
    const missing: string[] = [];
    for (const key of ["user.name", "user.email"]) {
      const value = await this.deps.git(["config", key], cwd === undefined ? {} : { cwd }).catch(() => "");
      if (value.trim() === "") missing.push(key);
    }
    if (missing.length === 0) return;
    const message = `identity_missing: git ${missing.join(" and ")} not configured: set it with \`git config --global ${missing[0]} <value>\` so fix commits use your identity`;
    this.deps.logger.log({ agent: "fixer", target: target.repo, issueKeys: [], step: "identity_missing", outcome: "error", detail: message });
    throw new IdentityMissingError(message);
  }

  private log(target: LogTarget, group: Pick<GroupRecord, "issueKeys">, entry: Omit<LogEntry, "agent" | "target" | "issueKeys">): void {
    this.deps.logger.log({ agent: "fixer", target: target.repo, issueKeys: group.issueKeys, ...entry });
  }

  private async processGroup(target: Target, initial: GroupRecord): Promise<Final> {
    const { ledger, worktrees } = this.deps;
    const key = initial.key;
    let record = initial.state === "queued" ? ledger.transition(key, "fixing") : initial;

    if (record.step === "committed") {
      // Killed between the commit and the state change: nothing to run again.
      ledger.transition(key, "verifying");
      this.log(target, record, { step: "committed", outcome: "resumed", detail: `commit ${record.commit ?? "?"} on ${record.branch ?? "?"}` });
      await this.deps.afterStep?.("committed", record, { retry: false });
      return "verifying";
    }
    const path = worktrees.path(target, key);
    if (record.step === "tirion_done" && !existsSync(path)) {
      this.log(target, record, { step: "worktree_ready", outcome: "lost", detail: "worktree gone after the answer was saved; starting the group over" });
      record = ledger.update(key, { step: undefined, answer: undefined, worker: undefined, usage: undefined });
    }

    const tree = await worktrees.create(target, record);
    if (record.step === undefined) {
      record = ledger.update(key, { step: "worktree_ready", branch: tree.branch });
      await this.deps.afterStep?.("worktree_ready", record, { retry: false });
    }

    if (record.step !== "tirion_done") {
      const attempt = await this.runWorker(target, record, tree.path);
      rmSync(answerPath(tree.path, key), { force: true });
      if ("failure" in attempt) {
        this.log(target, record, { step: "tirion_done", outcome: attempt.skip === true ? "skipped" : "failed", detail: attempt.failure, worker: attempt.spec.id, model: attempt.spec.model, ...this.usageFields(attempt.usage) });
        if (attempt.skip === true) return this.finish(target, record, "skipped", attempt.failure);
        return this.finish(target, record, "gave_up", `${WORKER_FAILURE_PREFIX}${attempt.failure}`);
      }
      record = ledger.update(key, {
        step: "tirion_done",
        answer: { result: attempt.answer.result, explanation: attempt.answer.explanation.slice(0, EXPLANATION_MAX), text: attempt.answer.text.slice(-ANSWER_TEXT_MAX) },
        worker: { id: attempt.spec.id, model: attempt.spec.model },
        usage: attempt.usage,
      });
      this.log(target, record, {
        step: "tirion_done",
        outcome: attempt.answer.result,
        detail: attempt.answer.explanation,
        worker: attempt.spec.id,
        model: attempt.spec.model,
        ...this.usageFields(attempt.usage),
      });
      await this.deps.afterStep?.("tirion_done", record, { retry: false });
    }
    return this.evaluate(target, record, tree.path);
  }

  private usageFields(usage: TirionUsage): Pick<LogEntry, "cost" | "tokensIn" | "tokensOut"> {
    return {
      ...(usage.cost === undefined ? {} : { cost: usage.cost }),
      ...(usage.tokensIn === undefined ? {} : { tokensIn: usage.tokensIn }),
      ...(usage.tokensOut === undefined ? {} : { tokensOut: usage.tokensOut }),
    };
  }

  /** Applies the answer to the caps and commits. */
  private async evaluate(target: Target, record: GroupRecord, path: string): Promise<Final> {
    const { ledger, git } = this.deps;
    const started = performance.now();
    const answer = record.answer;
    if (answer === undefined || answer.result !== "fixed") {
      return this.finish(target, record, "gave_up", `could not fix: ${answer?.explanation ?? "no answer"}`);
    }
    await git(["add", "-A"], { cwd: path });
    const entries = parseNumstat(await git(["-c", "core.quotepath=off", "diff", "--cached", "--numstat", "--no-renames"], { cwd: path }));
    const diff: DiffStats = {
      files: entries.map((e) => ({ path: e.path, added: e.added, deleted: e.deleted })),
      lines: entries.reduce((sum, e) => sum + e.added + e.deleted, 0),
    };
    const problem = this.capProblem(record, entries, diff);
    const checked = (outcome: string, detail: string) =>
      this.log(target, record, { step: "diff_check", outcome, durationMs: Math.round(performance.now() - started), detail });
    if (problem !== undefined) {
      checked("rejected", problem);
      return this.finish(target, record, "rejected", problem);
    }
    checked("ok", `${diff.files.length} file(s), ${diff.lines} changed line(s)`);

    const label = record.files.length > 1 ? `${record.files[0]} and ${record.files.length - 1} more` : (record.files[0] ?? "group");
    const message = `fix(sonar): resolve ${record.rule} in ${label}`;
    const committing = performance.now();
    await git(["commit", "--no-verify", "--no-gpg-sign", "-m", message], { cwd: path });
    const commit = (await git(["rev-parse", "HEAD"], { cwd: path })).trim();
    const saved = ledger.update(record.key, { step: "committed", commit, diff });
    ledger.transition(record.key, "verifying");
    this.log(target, saved, {
      step: "committed",
      outcome: "ok",
      durationMs: Math.round(performance.now() - committing),
      detail: `${commit.slice(0, 12)} on ${saved.branch ?? "?"}: ${message}`,
      ...(saved.worker === undefined ? {} : { worker: saved.worker.id, model: saved.worker.model }),
    });
    await this.deps.afterStep?.("committed", saved, { retry: false });
    return "verifying";
  }

  /** Why a diff is out of bounds, or undefined when it is within the caps. */
  private capProblem(record: GroupRecord, entries: NumstatEntry[], diff: DiffStats): string | undefined {
    const { rules } = this.deps;
    if (entries.length === 0) return "worker reported fixed but changed nothing";
    const binary = entries.find((e) => e.binary);
    if (binary !== undefined) return `binary change in ${binary.path}`;
    const outside = entries.filter((e) => !record.files.includes(e.path)).map((e) => e.path);
    if (outside.length > 0) return `changed files without the group's issues: ${outside.join(", ")}`;
    if (entries.length > rules.maxFilesPerGroup) return `changed ${entries.length} files, over the cap of ${rules.maxFilesPerGroup}`;
    if (diff.lines > rules.maxLinesPerGroup) return `changed ${diff.lines} lines, over the cap of ${rules.maxLinesPerGroup}`;
    return undefined;
  }

  /**
   * The Verifier's second (or third) call: sends the exact reason a check failed to the worker, in the group's own
   * worktree, resuming the worker session when it has one. The result is amended into the one commit. Each stage is
   * saved (`retry.stage`), so a restart never runs the worker twice for the same retry. A worker that fails, says
   * `could_not_fix` or leaves a diff outside the caps ends the retry with a reason; the Verifier then gives up.
   */
  async retry(target: Target, key: string): Promise<RetryResult> {
    const { ledger, git, worktrees } = this.deps;
    let record = ledger.get(key);
    if (record?.retry === undefined) throw new Error(`fixer: group ${key} has no retry in flight`);
    if (record.retry.stage === "failed") return { ok: false, reason: record.retry.failure ?? "the retry failed" };
    const failRetry = (reason: string): RetryResult => {
      ledger.update(key, { retry: { reason: record!.retry!.reason, stage: "failed", failure: reason } });
      return { ok: false, reason };
    };
    const path = worktrees.path(target, key);
    if (record.retry.stage === "pending") {
      ledger.update(key, { attempts: undefined });
      const attempt = await this.runWorker(target, ledger.get(key)!, path, { reason: record.retry.reason, attempt: record.retries ?? 1 });
      rmSync(answerPath(path, key), { force: true });
      if ("failure" in attempt) {
        this.log(target, record, { step: "retry_run", outcome: "failed", detail: attempt.failure, worker: attempt.spec.id, model: attempt.spec.model, ...this.usageFields(attempt.usage) });
        return failRetry(`${WORKER_FAILURE_PREFIX}${attempt.failure}`);
      }
      record = ledger.update(key, {
        retry: { reason: record.retry.reason, stage: "worker_done", answer: { result: attempt.answer.result, explanation: attempt.answer.explanation.slice(0, EXPLANATION_MAX), text: attempt.answer.text.slice(-ANSWER_TEXT_MAX) } },
        worker: { id: attempt.spec.id, model: attempt.spec.model },
        usage: attempt.usage,
      });
      this.log(target, record, { step: "retry_run", outcome: attempt.answer.result, detail: attempt.answer.explanation, worker: attempt.spec.id, model: attempt.spec.model, ...this.usageFields(attempt.usage) });
      await this.deps.afterStep?.("tirion_done", record, { retry: true });
    }
    const answer = record.retry?.answer;
    if (answer === undefined || answer.result !== "fixed") {
      return failRetry(`could not fix on retry: ${answer?.explanation ?? "no answer"}`);
    }
    const started = performance.now();
    await git(["add", "-A"], { cwd: path });
    const entries = parseNumstat(await git(["-c", "core.quotepath=off", "diff", "--cached", "--numstat", "--no-renames", `origin/${target.branch}`], { cwd: path }));
    const diff: DiffStats = { files: entries.map((e) => ({ path: e.path, added: e.added, deleted: e.deleted })), lines: entries.reduce((sum, e) => sum + e.added + e.deleted, 0) };
    const problem = this.capProblem(record, entries, diff);
    if (problem !== undefined) {
      await this.cleanWorktree(path);
      this.log(target, record, { step: "diff_check", outcome: "rejected", durationMs: Math.round(performance.now() - started), detail: `retry: ${problem}` });
      return failRetry(`the retry left a diff outside the caps: ${problem}`);
    }
    await git(["commit", "--amend", "--no-edit", "--no-verify", "--no-gpg-sign"], { cwd: path });
    const commit = (await git(["rev-parse", "HEAD"], { cwd: path })).trim();
    record = ledger.update(key, { commit, diff, answer: { result: "fixed", explanation: answer.explanation, ...(answer.text === undefined ? {} : { text: answer.text }) }, retry: undefined, verify: undefined });
    this.log(target, record, {
      step: "committed",
      outcome: "ok",
      durationMs: Math.round(performance.now() - started),
      detail: `retry ${record.retries ?? 1}: amended to ${commit.slice(0, 12)} on ${record.branch ?? "?"}`,
      ...(record.worker === undefined ? {} : { worker: record.worker.id, model: record.worker.model }),
    });
    await this.deps.afterStep?.("committed", record, { retry: true });
    return { ok: true };
  }

  private async finish(target: Target, record: GroupRecord, to: "rejected" | "gave_up" | "skipped", reason: string): Promise<Final> {
    await this.deps.worktrees.finish(this.deps.ledger, target, record.key, to, reason);
    this.log(target, record, { step: "group_final", outcome: to, detail: reason });
    return to;
  }

  // ---- the worker loop ----------------------------------------------------------------------

  /** Runs the worker until it gives a usable answer or fails for good. Transient failures wait and retry here. */
  private async runWorker(target: Target, record: GroupRecord, path: string, retry?: { reason: string; attempt: number }): Promise<Attempt> {
    const { rules, playbook } = this.deps;
    const hints = playbook?.hints(record.rule) ?? [];
    const fragileFiles = playbook?.fragileFiles(record.files) ?? [];
    const build = (answer?: string): string =>
      buildTask({
        repo: target.repo,
        branch: target.branch,
        group: record,
        ...(rules.ruleNames?.[record.rule] === undefined ? {} : { ruleName: rules.ruleNames[record.rule] as string }),
        guidelines: readGuidelines(path),
        rules,
        hints,
        fragileFiles,
        ...(answer === undefined ? {} : { autoAnswer: answer }),
        ...(retry === undefined ? {} : { retry }),
      });
    let prompt = build();
    let questions = 0;
    const maxAttempts = this.deps.maxAttempts ?? MAX_WORKER_ATTEMPTS;
    for (;;) {
      this.deps.guard?.assertRunning();
      await this.waitUntilReady(target, record, path);
      const spec = this.activeSpec();
      await this.cleanWorktree(path);
      const outcome = await this.runOnce(spec, record.key, path, prompt, undefined, `nc-${record.key}-${spec.id}`);
      const usage = parseTirionUsage(outcome.stderr);
      const base = { step: "tirion_run", durationMs: outcome.durationMs, worker: spec.id, model: spec.model, ...this.usageFields(usage) };
      const parsed = outcome.status === "succeeded" ? parseResult(outcome.answer) : undefined;
      if (parsed !== undefined && parsed.result !== "unknown") {
        this.log(target, record, { ...base, outcome: "ok", detail: `RESULT: ${parsed.result}${parsed.explanation === "" ? "" : ` — ${parsed.explanation}`}` });
        this.recordHealthy();
        return { answer: { result: parsed.result, explanation: parsed.explanation, text: outcome.answer.trim() }, spec, usage };
      }
      // A worker that asks a question gets the Fixer's own answer and one more try; a second question skips the group.
      const question = outcome.status === "succeeded" ? detectQuestion(outcome.answer) : undefined;
      if (question !== undefined) {
        questions++;
        this.recordHealthy();
        this.log(target, record, { ...base, outcome: "question", detail: `the worker asked a question instead of answering` });
        const reply = autoAnswer(question);
        this.log(target, record, { step: "worker_question", outcome: questions >= MAX_QUESTIONS ? "skipped" : "answered", detail: `${question} | answered non-interactively: ${questions >= MAX_QUESTIONS ? "asked again, the group is skipped" : "take the most conservative reading, or end with could_not_fix"}`, worker: spec.id, model: spec.model });
        if (questions >= MAX_QUESTIONS) return { failure: `the worker asked a question nobody can answer: ${question}`.slice(0, 500), raw: question, spec, usage, skip: true };
        prompt = build(reply);
        continue;
      }
      // No RESULT line (or a non-zero exit): an infrastructure failure, never a could_not_fix.
      const evidence = this.failureEvidence(outcome);
      if (classifyFailure(...evidence) === "transient") {
        await this.onTransient(target, record, spec, failureSummary(evidence.join("\n")), evidence.join("\n"));
        continue;
      }
      const failure = this.describeFailure(outcome, spec);
      const raw = this.rawError(outcome);
      this.recordHealthy();
      const attempts = (this.deps.ledger.get(record.key)?.attempts ?? 0) + 1;
      this.deps.ledger.update(record.key, { attempts, lastError: raw });
      const detail = `${failure} (attempt ${attempts} of ${maxAttempts})`;
      this.log(target, record, { ...base, outcome: outcome.status === "timed_out" || outcome.status === "cancelled" ? outcome.status : "failed", detail });
      if (attempts >= maxAttempts) return { failure: `${failure} after ${attempts} attempts`, raw, spec, usage };
    }
  }

  private activeSpec(): WorkerSpec {
    const { state, workers } = this.deps;
    return state.get().active === "fallback" && workers.fallback !== undefined ? workers.fallback : workers.primary;
  }

  /** Runs the worker once; a runner that throws counts as a failed run with the error as its stderr. */
  private async runOnce(spec: WorkerSpec, key: string, worktree: string, prompt: string, timeoutMs?: number, sessionId?: string): Promise<WorkerOutcome> {
    const started = performance.now();
    try {
      return await this.deps.runner({ spec, key, worktree, prompt, ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(sessionId === undefined ? {} : { sessionId }) });
    } catch (error) {
      return { status: "failed", exitCode: -1, stdout: "", stderr: errorText(error), answer: "", durationMs: Math.round(performance.now() - started) };
    }
  }

  private describeFailure(outcome: WorkerOutcome, spec: WorkerSpec): string {
    if (outcome.status === "timed_out" || outcome.status === "cancelled") {
      return `${outcome.status === "timed_out" ? "timed out" : "was cancelled"} after ${Math.round(outcome.durationMs / 1000)}s (limit ${Math.round(spec.timeoutMs / 60_000)} min)`;
    }
    return outcome.status === "succeeded" ? "the answer has no RESULT line" : failureSummary(`${outcome.stderr}\n${outcome.stdout}`);
  }

  /** What the worker printed, for the ledger and the preflight line. */
  private rawError(outcome: WorkerOutcome): string {
    const body = outcome.answer !== "" ? outcome.answer : outcome.stdout;
    const text = [`status=${outcome.status} exit=${outcome.exitCode}`, outcome.stderr.trim().slice(-1000), body.trim().slice(-1000)].filter((s) => s !== "").join("\n");
    return text.slice(0, RAW_ERROR_MAX);
  }

  /** True when the worker returned a real reply to a probe: a clean exit, a non-empty answer that is not an error message. */
  private answered(outcome: WorkerOutcome): boolean {
    return outcome.status === "succeeded" && outcome.answer.trim() !== "" && classifyFailure(outcome.stderr, outcome.answer.slice(0, 500)) === "permanent";
  }

  /** The text that decides transient or permanent. A clean exit's long answer is real work, not an error message. */
  private failureEvidence(outcome: WorkerOutcome): string[] {
    if (outcome.status === "succeeded") return [outcome.stderr, outcome.answer.length < 500 ? outcome.answer : ""];
    return [outcome.stderr, outcome.stdout.slice(-2000), outcome.answer.slice(-2000)];
  }

  /** The worker answered (right or wrong), so the model is up: the failure streak and the backoff reset. */
  private recordHealthy(): void {
    const s = this.deps.state.get();
    if (s.consecutiveTransient !== 0 || s.backoffIndex !== 0 || s.nextAttemptAt !== undefined) {
      this.deps.state.update({ consecutiveTransient: 0, backoffIndex: 0, nextAttemptAt: undefined });
    }
  }

  private async cleanWorktree(path: string): Promise<void> {
    await this.deps.git(["reset", "--hard", "HEAD"], { cwd: path });
    await this.deps.git(["clean", "-fd"], { cwd: path });
  }

  private async fallbackUsable(): Promise<boolean> {
    const fallback = this.deps.workers.fallback;
    if (fallback === undefined) return false;
    return !fallback.needsOllama || ollamaReachable(this.deps.fetch, this.deps.config.ollamaBaseUrl);
  }

  /** A transient failure: not counted against the group. Switch to the fallback, or back off and let the loop retry. */
  private async onTransient(target: LogTarget, record: Pick<GroupRecord, "issueKeys">, spec: WorkerSpec, reason: string, fullText: string = reason): Promise<void> {
    const { state, config } = this.deps;
    const s = state.get();
    const streak = s.consecutiveTransient + 1;
    const base = { step: "tirion_run", worker: spec.id, model: spec.model };

    if (s.active === "primary" && streak >= config.fallbackAfterFailures && (await this.fallbackUsable())) {
      this.log(target, record, { ...base, outcome: "waiting_for_model", detail: `${reason}; switching to the fallback` });
      const at = this.now();
      state.update({ active: "fallback", consecutiveTransient: 0, backoffIndex: 0, nextAttemptAt: undefined, switchedAt: at, lastProbeAt: at, switchReason: reason });
      this.log(target, record, {
        step: "worker_switch",
        outcome: "switched_to_fallback",
        detail: `${streak} transient failure(s) in a row on the primary (${reason}); next attempts use ${this.deps.workers.fallback?.model ?? "the fallback"}`,
        worker: "fallback",
        ...(this.deps.workers.fallback === undefined ? {} : { model: this.deps.workers.fallback.model }),
      });
      return;
    }

    const unreachable = s.active === "fallback" && !(await this.fallbackUsable());
    const index = unreachable ? 0 : s.backoffIndex;
    const minutes = config.backoffMinutes[Math.min(index, config.backoffMinutes.length - 1)] ?? 30;
    // A quota that says when it resets is waited out exactly (plus two minutes); everything else follows the backoff schedule.
    const quotaMs = quotaWaitMs(fullText, this.now());
    const waitMs = quotaMs ?? minutes * 60_000;
    state.update({
      ...(unreachable ? { active: "primary" as const, switchedAt: undefined, lastProbeAt: undefined, switchReason: undefined } : {}),
      consecutiveTransient: unreachable ? 1 : streak,
      backoffIndex: quotaMs === undefined ? index + 1 : index,
      nextAttemptAt: this.now() + waitMs,
    });
    const wait = quotaMs === undefined ? `retry in ${minutes} min` : `quota reset plus 2 min: retry at ${new Date(this.now() + waitMs).toISOString()} (in ${Math.ceil(waitMs / 60_000)} min)`;
    this.log(target, record, { ...base, outcome: "waiting_for_model", detail: `${reason}; ${wait}` });
    if (unreachable) {
      this.log(target, record, { step: "worker_switch", outcome: "switched_to_primary", detail: "Ollama is not reachable; waiting for the primary instead", worker: "primary" });
    }
  }

  /** Sits out a saved backoff (it survives a restart), then, on the fallback, probes the primary when it is due. */
  private async waitUntilReady(target: LogTarget, record: Pick<GroupRecord, "issueKeys">, path: string): Promise<void> {
    const { state, workers, config } = this.deps;
    const waitMs = (state.get().nextAttemptAt ?? 0) - this.now();
    if (waitMs > 0) {
      // Never sleep past the night's wall-clock limit; the wait stays saved for the next start.
      const sleepMs = Math.min(waitMs, this.deps.guard?.remainingMs() ?? Number.POSITIVE_INFINITY);
      await this.sleep(sleepMs);
      this.log(target, record, { step: "model_wait", outcome: "waited", durationMs: sleepMs, detail: `waited ${Math.round(sleepMs / 1000)}s for the model` });
      if (sleepMs < waitMs) {
        this.deps.guard?.assertRunning();
        return;
      }
    }
    if (state.get().nextAttemptAt !== undefined) state.update({ nextAttemptAt: undefined });

    if (state.get().active !== "fallback") return;
    if (workers.fallback === undefined || !(await this.fallbackUsable())) {
      state.update({ active: "primary", consecutiveTransient: 0, backoffIndex: 0, switchedAt: undefined, lastProbeAt: undefined, switchReason: undefined });
      this.log(target, record, { step: "worker_switch", outcome: "switched_to_primary", detail: "the fallback is not available", worker: "primary" });
      return;
    }
    const s = state.get();
    const probeMs = config.fallbackProbeMinutes * 60_000;
    if (this.now() - (s.lastProbeAt ?? s.switchedAt ?? 0) < probeMs) return;
    state.update({ lastProbeAt: this.now() });
    const answered = await this.probePrimary(path);
    this.log(target, record, { step: "worker_probe", outcome: answered ? "answered" : "still_limited", worker: "primary", model: workers.primary.model });
    if (answered) {
      state.update({ active: "primary", consecutiveTransient: 0, backoffIndex: 0, nextAttemptAt: undefined, switchedAt: undefined, lastProbeAt: undefined, switchReason: undefined });
      this.log(target, record, { step: "worker_switch", outcome: "switched_to_primary", detail: "the primary answered a probe", worker: "primary", model: workers.primary.model });
    }
  }

  private async probePrimary(path: string): Promise<boolean> {
    const outcome = await this.runOnce(this.deps.workers.primary, "probe", path, PROBE_PROMPT, PROBE_TIMEOUT_MS);
    rmSync(answerPath(path, "probe"), { force: true });
    return this.answered(outcome);
  }

  // ---- preflight ----------------------------------------------------------------------------

  /**
   * Before any target is touched: runs a tiny prompt through the same runner, sandbox, profile and env as
   * the real worker. A transient failure waits and backs off like a group would (and may switch to the
   * fallback); any other failure is logged as `preflight_failed` with the raw error, the other worker is
   * tried if it is usable, and when none answers this throws a `PreflightError`. Changes no group.
   */
  async preflight(): Promise<void> {
    const { state, workers } = this.deps;
    const ctx: LogTarget = { repo: "-" };
    const none = { issueKeys: [] as string[] };
    const dir = mkdtempSync(join(tmpdir(), "nc-preflight-"));
    const path = join(dir, "work");
    mkdirSync(path);
    try {
      for (;;) {
        this.deps.guard?.assertRunning();
        await this.waitUntilReady(ctx, none, path);
        const spec = this.activeSpec();
        const first = await this.preflightRun(ctx, none, spec, path);
        if (first.ok) {
          this.recordHealthy();
          return;
        }
        if (first.transient) {
          await this.onTransient(ctx, none, spec, first.summary, first.text);
          continue;
        }
        const failures = [`${spec.id} (${spec.model}): ${first.raw}`];
        const other = spec.id === "fallback" ? workers.primary : workers.fallback;
        if (other !== undefined && other !== spec && (other.id === "primary" || (await this.fallbackUsable()))) {
          const second = await this.preflightRun(ctx, none, other, path);
          if (second.ok) {
            const at = this.now();
            const toFallback = other.id === "fallback";
            state.update({
              active: other.id === "fallback" ? "fallback" : "primary",
              consecutiveTransient: 0,
              backoffIndex: 0,
              nextAttemptAt: undefined,
              switchedAt: toFallback ? at : undefined,
              lastProbeAt: toFallback ? at : undefined,
              switchReason: toFallback ? first.summary : undefined,
            });
            this.log(ctx, none, { step: "worker_switch", outcome: toFallback ? "switched_to_fallback" : "switched_to_primary", detail: `preflight: ${spec.id} failed (${first.summary}), ${other.id} answered`, worker: other.id, model: other.model });
            return;
          }
          failures.push(`${other.id} (${other.model}): ${second.raw}`);
        }
        throw new PreflightError(`preflight failed, no worker answered: ${failures.join(" | ")}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private async preflightRun(ctx: LogTarget, none: Pick<GroupRecord, "issueKeys">, spec: WorkerSpec, path: string): Promise<PreflightRun> {
    const timeoutMs = spec.id === "fallback" ? (this.deps.config.fallbackPreflightTimeoutMs ?? FALLBACK_PREFLIGHT_TIMEOUT_MS) : PREFLIGHT_TIMEOUT_MS;
    const outcome = await this.runOnce(spec, "preflight", path, PROBE_PROMPT, timeoutMs);
    rmSync(answerPath(path, "preflight"), { force: true });
    const base = { step: "preflight", durationMs: outcome.durationMs, worker: spec.id, model: spec.model };
    if (this.answered(outcome)) {
      this.log(ctx, none, { ...base, outcome: "ok" });
      return { ok: true };
    }
    const evidence = this.failureEvidence(outcome);
    const raw = this.rawError(outcome);
    this.log(ctx, none, { ...base, outcome: "preflight_failed", detail: raw });
    return { ok: false, transient: classifyFailure(...evidence) === "transient", summary: failureSummary(evidence.join("\n")), raw, text: evidence.join("\n") };
  }
}

export function createFixerTool(fixer: FixerService) {
  return tool({
    name: FIXER_TOOL_NAME,
    description: "Fixes each queued group of a target in its own worktree with the supervised worker and commits the result.",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string" } },
      required: ["target"],
    },
    annotations: { idempotent: true },
    execute: async (input: JsonValue) => (await fixer.run((input as { target: string }).target)) as unknown as JsonValue,
  });
}
