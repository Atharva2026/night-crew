import { existsSync, rmSync } from "node:fs";
import { tool, type JsonValue } from "@future-agi/omega-core";
import type { Config } from "../config/env.js";
import type { Rules } from "../config/rules.js";
import type { Target } from "../config/targets.js";
import type { GitRunner } from "../git/runner.js";
import type { WorktreeManager } from "../git/worktrees.js";
import type { LogEntry, RunLogger } from "../log/run-logger.js";
import type { FetchLike } from "../sonar/client.js";
import type { DiffStats, FileGroupLedger, GroupRecord } from "../state/ledger.js";
import { classifyFailure, failureSummary, parseResult, parseTirionUsage, type TirionUsage } from "../worker/answer.js";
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
};

/** What the workflow needs from a Fixer. */
export type FixerService = { run(target: string, limit?: number): Promise<FixerOutput> };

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
  config: Pick<Config, "backoffMinutes" | "fallbackAfterFailures" | "fallbackProbeMinutes" | "ollamaBaseUrl">;
  /** Waits; tests inject one that records instead of sleeping. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

const IDENTITY = {
  GIT_AUTHOR_NAME: "night-crew",
  GIT_AUTHOR_EMAIL: "night-crew@users.noreply.github.com",
  GIT_COMMITTER_NAME: "night-crew",
  GIT_COMMITTER_EMAIL: "night-crew@users.noreply.github.com",
};

/** How long the primary probe may take. */
const PROBE_TIMEOUT_MS = 5 * 60_000;

/** Longest explanation kept in the ledger. */
const EXPLANATION_MAX = 500;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

type Final = "verifying" | "rejected" | "gave_up";

type Attempt = {
  answer: { result: "fixed" | "could_not_fix"; explanation: string };
  spec: WorkerSpec;
  usage: TirionUsage;
} | { failure: string; spec: WorkerSpec; usage: TirionUsage };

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
    const work = [...ledger.list({ target: target.repo, state: "fixing" }), ...ledger.list({ target: target.repo, state: "queued" })].slice(0, limit);
    const out: FixerOutput = { processed: 0, verifying: 0, rejected: 0, gaveUp: 0 };
    for (const group of work) {
      const final = await this.processGroup(target, group);
      out.processed++;
      if (final === "verifying") out.verifying++;
      else if (final === "rejected") out.rejected++;
      else out.gaveUp++;
    }
    return out;
  }

  private log(target: Target, group: Pick<GroupRecord, "issueKeys">, entry: Omit<LogEntry, "agent" | "target" | "issueKeys">): void {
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
      return "verifying";
    }
    const path = worktrees.path(target, key);
    if (record.step === "tirion_done" && !existsSync(path)) {
      this.log(target, record, { step: "worktree_ready", outcome: "lost", detail: "worktree gone after the answer was saved; starting the group over" });
      record = ledger.update(key, { step: undefined, answer: undefined, worker: undefined, usage: undefined });
    }

    const tree = await worktrees.create(target, record);
    if (record.step === undefined) record = ledger.update(key, { step: "worktree_ready", branch: tree.branch });

    if (record.step !== "tirion_done") {
      const attempt = await this.runWorker(target, record, tree.path);
      rmSync(answerPath(tree.path, key), { force: true });
      if ("failure" in attempt) {
        this.log(target, record, { step: "tirion_done", outcome: "failed", detail: attempt.failure, worker: attempt.spec.id, model: attempt.spec.model, ...this.usageFields(attempt.usage) });
        return this.finish(target, record, "gave_up", `worker failed: ${attempt.failure}`);
      }
      record = ledger.update(key, {
        step: "tirion_done",
        answer: { result: attempt.answer.result, explanation: attempt.answer.explanation.slice(0, EXPLANATION_MAX) },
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
    await git(["commit", "--no-verify", "--no-gpg-sign", "-m", message], { cwd: path, env: IDENTITY });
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

  private async finish(target: Target, record: GroupRecord, to: "rejected" | "gave_up", reason: string): Promise<Final> {
    await this.deps.worktrees.finish(this.deps.ledger, target, record.key, to, reason);
    this.log(target, record, { step: "group_final", outcome: to, detail: reason });
    return to;
  }

  // ---- the worker loop ----------------------------------------------------------------------

  /** Runs the worker until it gives a usable answer or fails for good. Transient failures wait and retry here. */
  private async runWorker(target: Target, record: GroupRecord, path: string): Promise<Attempt> {
    const { runner, state, workers, rules } = this.deps;
    const prompt = buildTask({
      repo: target.repo,
      branch: target.branch,
      group: record,
      ...(rules.ruleNames?.[record.rule] === undefined ? {} : { ruleName: rules.ruleNames[record.rule] as string }),
      guidelines: readGuidelines(path),
      rules,
    });
    for (;;) {
      await this.waitUntilReady(target, record, path);
      const spec = state.get().active === "fallback" && workers.fallback !== undefined ? workers.fallback : workers.primary;
      await this.cleanWorktree(path);
      const started = performance.now();
      let outcome: WorkerOutcome;
      try {
        outcome = await runner({ spec, key: record.key, worktree: path, prompt });
      } catch (error) {
        outcome = { status: "failed", exitCode: -1, stdout: "", stderr: errorText(error), answer: "", durationMs: Math.round(performance.now() - started) };
      }
      const usage = parseTirionUsage(outcome.stderr);
      const base = { step: "tirion_run", durationMs: outcome.durationMs, worker: spec.id, model: spec.model, ...this.usageFields(usage) };

      if (outcome.status === "timed_out" || outcome.status === "cancelled") {
        const failure = `${outcome.status === "timed_out" ? "timed out" : "was cancelled"} after ${Math.round(outcome.durationMs / 1000)}s (limit ${Math.round(spec.timeoutMs / 60_000)} min)`;
        this.log(target, record, { ...base, outcome: outcome.status, detail: failure });
        this.recordHealthy();
        return { failure, spec, usage };
      }
      const parsed = outcome.status === "succeeded" ? parseResult(outcome.answer) : undefined;
      if (parsed !== undefined && parsed.result !== "unknown") {
        this.log(target, record, { ...base, outcome: "ok", detail: `RESULT: ${parsed.result}${parsed.explanation === "" ? "" : ` — ${parsed.explanation}`}` });
        this.recordHealthy();
        return { answer: { result: parsed.result, explanation: parsed.explanation }, spec, usage };
      }
      const evidence = this.failureEvidence(outcome);
      if (classifyFailure(...evidence) === "transient") {
        await this.onTransient(target, record, spec, failureSummary(evidence.join("\n")));
        continue;
      }
      const failure = outcome.status === "succeeded" ? "the answer has no RESULT line" : failureSummary(`${outcome.stderr}\n${outcome.stdout}`);
      this.log(target, record, { ...base, outcome: "failed", detail: failure });
      this.recordHealthy();
      return { failure, spec, usage };
    }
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
  private async onTransient(target: Target, record: GroupRecord, spec: WorkerSpec, reason: string): Promise<void> {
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
    state.update({
      ...(unreachable ? { active: "primary" as const, switchedAt: undefined, lastProbeAt: undefined, switchReason: undefined } : {}),
      consecutiveTransient: unreachable ? 1 : streak,
      backoffIndex: index + 1,
      nextAttemptAt: this.now() + minutes * 60_000,
    });
    this.log(target, record, { ...base, outcome: "waiting_for_model", detail: `${reason}; retry in ${minutes} min` });
    if (unreachable) {
      this.log(target, record, { step: "worker_switch", outcome: "switched_to_primary", detail: "Ollama is not reachable; waiting for the primary instead", worker: "primary" });
    }
  }

  /** Sits out a saved backoff (it survives a restart), then, on the fallback, probes the primary when it is due. */
  private async waitUntilReady(target: Target, record: GroupRecord, path: string): Promise<void> {
    const { state, workers, config } = this.deps;
    const waitMs = (state.get().nextAttemptAt ?? 0) - this.now();
    if (waitMs > 0) await this.sleep(waitMs);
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
    const { runner, workers } = this.deps;
    try {
      const outcome = await runner({ spec: workers.primary, key: "probe", worktree: path, prompt: PROBE_PROMPT, timeoutMs: PROBE_TIMEOUT_MS });
      rmSync(answerPath(path, "probe"), { force: true });
      return outcome.status === "succeeded" && outcome.answer.trim() !== "" && classifyFailure(outcome.stderr, outcome.answer.slice(0, 500)) === "permanent";
    } catch {
      return false;
    }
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
