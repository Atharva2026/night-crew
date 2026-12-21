import type { LogRecord, RunLogger } from "../log/run-logger.js";
import { readJsonOr, writeJsonAtomic } from "./json-file.js";

export type StopReason = "circuit_breaker" | "budget" | "wall_clock" | "signal";

/** Why the night stopped early, when it did. Saved, logged and reported. */
export type StopInfo = { reason: StopReason; at: string; detail: string };

/** What the Fixer, the Verifier and the shift loop ask before they take on more work. */
export type StopCheck = {
  /** The reason the run must stop now, or undefined while it may go on. */
  stopReason(): StopInfo | undefined;
  /** Throws a `StopSignal` when the run must stop now. */
  assertRunning(): void;
  /** Milliseconds until the wall-clock limit. */
  remainingMs(): number;
};

/** Thrown at a stop check in the middle of a step; the Fixer and the Verifier catch it and end their call cleanly. */
export class StopSignal extends Error {
  constructor(readonly info: StopInfo) {
    super(`stopped: ${info.reason}: ${info.detail}`);
    this.name = "StopSignal";
  }
}

export type GuardLimits = {
  /** USD, notional. */
  maxCostUsd: number;
  /** Consecutive real failures that trip the breaker. */
  breakerFailures: number;
  maxWallClockMs: number;
};

type FailureNote = { time: string; target: string; step: string; detail: string };

type Doc = {
  startedAt: string;
  cost: number;
  consecutiveFailures: number;
  recent: FailureNote[];
  stop?: StopInfo;
  /** Starts that followed a breaker or signal stop. The shift numbers its passes by it, so a restart does a fresh pass instead of reusing the stopped one. */
  generation?: number;
};

/** Agents whose lines are never failures or spend: the shift loop, the guard itself and the Reporter. */
const QUIET_AGENTS = new Set(["guard", "shift", "reporter"]);

const FAILED_RUN = new Set(["failed", "timed_out", "cancelled"]);

/**
 * Whether a log line is a real failure (counts toward the circuit breaker), a success (resets the streak) or
 * neither. Waiting for the model or the network, probes and switches are transient and neutral. Derived lines
 * are neutral so one failure counts once: `tirion_done` and `group_final` repeat what `tirion_run` or the checks said.
 */
export function classifyRecord(r: Pick<LogRecord, "agent" | "step" | "outcome" | "detail">): "failure" | "success" | "neutral" {
  if (QUIET_AGENTS.has(r.agent)) return "neutral";
  const { step, outcome } = r;
  if (step === "tirion_run" && FAILED_RUN.has(outcome)) return "failure";
  if ((step === "tirion_done" || step === "retry_run") && outcome === "could_not_fix") return "failure";
  if (step === "diff_check" && (outcome === "failed" || outcome === "rejected")) return "failure";
  if ((step === "install" || step === "tests" || step === "lint" || step === "sonar_verdict") && outcome === "failed") return "failure";
  if (step === "infra" && outcome === "skipped") return "failure";
  if (step === "committed" && outcome === "ok" && !(r.detail ?? "").startsWith("retry")) return "success";
  if ((step === "group_final" || step === "pr_ready") && (outcome === "pr_open" || outcome === "ok")) return "success";
  return "neutral";
}

/**
 * The budget guard and circuit breaker of one night. It watches the run logger, so it sees exactly what the
 * Reporter will read, and keeps its tally in `state/guard-<date>.json`: a restart keeps the night's clock and its
 * spend. Only `tirion_run` lines carry spend (`tirion_done` and `retry_run` repeat the same usage). The first limit
 * reached stops the run and stays the reason: the Fixer and the Verifier stop before their next group, the shift loop
 * before its next pass, and every wait and retry loop checks too. A stopped group stays where it was and resumes next start.
 */
export class ShiftGuard implements StopCheck {
  private doc: Doc;
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly options: {
      path: string;
      logger: RunLogger;
      limits: GuardLimits;
      now?: () => number;
    },
  ) {
    const now = this.now();
    this.doc = readJsonOr<Doc>(options.path, () => ({ startedAt: new Date(now).toISOString(), cost: 0, consecutiveFailures: 0, recent: [] })).value;
    this.doc.recent ??= [];
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /**
   * Begins watching. A start is a human (or a scheduler) choosing to go on, so a tripped breaker and its streak are
   * cleared; the spend, the first start time and a stop for budget or time stay.
   */
  start(): void {
    if (this.doc.stop?.reason === "circuit_breaker" || this.doc.stop?.reason === "signal") {
      delete this.doc.stop;
      this.doc.generation = (this.doc.generation ?? 0) + 1;
    }
    this.doc.consecutiveFailures = 0;
    this.doc.recent = [];
    this.save();
    this.unsubscribe ??= this.options.logger.subscribe((record) => this.observe(record));
  }

  /** Stops watching. */
  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  get cost(): number {
    return this.doc.cost;
  }

  get generation(): number {
    return this.doc.generation ?? 0;
  }

  get startedAt(): string {
    return this.doc.startedAt;
  }

  get failureStreak(): number {
    return this.doc.consecutiveFailures;
  }

  observe(record: LogRecord): void {
    if (QUIET_AGENTS.has(record.agent)) return;
    let changed = false;
    if (record.step === "tirion_run" && record.cost > 0) {
      this.doc.cost += record.cost;
      changed = true;
    }
    const kind = classifyRecord(record);
    if (kind === "failure") {
      this.doc.consecutiveFailures += 1;
      this.doc.recent = [...this.doc.recent, { time: record.time, target: record.target, step: record.step, detail: `${record.outcome}${record.detail === undefined ? "" : `: ${record.detail.slice(0, 200)}`}` }].slice(-this.options.limits.breakerFailures);
      changed = true;
    } else if (kind === "success" && this.doc.consecutiveFailures > 0) {
      this.doc.consecutiveFailures = 0;
      this.doc.recent = [];
      changed = true;
    }
    if (changed) this.save();
    if (this.doc.stop === undefined) this.evaluate();
  }

  /** The reason to stop now, or undefined. Checks the wall clock each time. */
  stopReason(): StopInfo | undefined {
    if (this.doc.stop === undefined) this.evaluate();
    return this.doc.stop;
  }

  /** Throws a `StopSignal` when the run must stop. */
  assertRunning(): void {
    const info = this.stopReason();
    if (info !== undefined) throw new StopSignal(info);
  }

  remainingMs(): number {
    return Math.max(0, Date.parse(this.doc.startedAt) + this.options.limits.maxWallClockMs - this.now());
  }

  /** The process was asked to end (SIGINT, SIGTERM): everything stops at its next check. */
  requestStop(detail: string): StopInfo {
    return this.doc.stop ?? this.trip("signal", detail);
  }

  private evaluate(): void {
    const { limits } = this.options;
    if (this.doc.consecutiveFailures >= limits.breakerFailures) {
      const list = this.doc.recent.map((f, i) => `${i + 1}. ${f.time} ${f.target} ${f.step} ${f.detail}`).join(" | ");
      this.trip("circuit_breaker", `${this.doc.consecutiveFailures} failures in a row (limit ${limits.breakerFailures}): ${list}`);
    } else if (this.doc.cost >= limits.maxCostUsd) {
      this.trip("budget", `spent $${this.doc.cost.toFixed(2)} of the $${limits.maxCostUsd.toFixed(2)} budget for the night (notional worker cost)`);
    } else if (this.remainingMs() <= 0) {
      this.trip("wall_clock", `the night has run ${(limits.maxWallClockMs / 3_600_000).toFixed(1)} hours since ${this.doc.startedAt}`);
    }
  }

  private trip(reason: StopReason, detail: string): StopInfo {
    const info: StopInfo = { reason, at: new Date(this.now()).toISOString(), detail };
    this.doc.stop = info;
    this.save();
    const step = { circuit_breaker: "circuit_breaker", budget: "budget_stop", wall_clock: "wall_clock_stop", signal: "signal" }[reason];
    this.options.logger.log({ agent: "guard", target: "-", step, outcome: "stopped", detail });
    return info;
  }

  private save(): void {
    writeJsonAtomic(this.options.path, this.doc);
  }
}
