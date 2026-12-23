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
  /** Set while the circuit breaker cools down (a night only): everything stops at once, the shift loop waits, then calls `endCooldown`. */
  cooldown?(): Cooldown | undefined;
  /** The cool-down is over: the breaker goes half-open and the night goes on. */
  endCooldown?(): void;
};

/** A tripped breaker that is cooling down instead of ending the night. */
export type Cooldown = { resumeAt: number; detail: string; trip: number };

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

/** A night lets the breaker cool down this long before it tries again, at most `MAX_BREAKER_TRIPS` times. */
export type CooldownOptions = { ms: number };

/** The third trip of a night ends it for good, and so does a half-open breaker that sees `HALF_OPEN_FAILURES` different groups fail in a row. */
export const MAX_BREAKER_TRIPS = 3;

/** While half-open, this many different groups failing in a row (never more than the closed limit) end the night; one rejected attempt may still be fixed by its retry. */
export const HALF_OPEN_FAILURES = 2;

type FailureNote = { time: string; target: string; step: string; detail: string };

type Doc = {
  startedAt: string;
  cost: number;
  consecutiveFailures: number;
  recent: FailureNote[];
  stop?: StopInfo;
  /** Starts that followed a breaker or signal stop. The shift numbers its passes by it, so a restart does a fresh pass instead of reusing the stopped one. */
  generation?: number;
  /** The groups already counted in the current streak (target and issue keys): a group counts once however often it is tried. */
  streakGroups?: string[];
  /** Times the breaker tripped this night. Kept across a restart; a person restarting after a final stop begins again at 0. */
  trips?: number;
  /** After a cool-down the breaker is half-open: two different groups failing in a row trip it for good, a success closes it. */
  halfOpen?: boolean;
  /** Set while a tripped breaker cools down. */
  cooldown?: { startedAt: string; resumeAt: number; detail: string; trip: number };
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
  /** True while this process is holding everything for a cool-down it started. A cool-down found on disk is not held until the shift loop picks it up. */
  private holding = false;

  constructor(
    private readonly options: {
      path: string;
      logger: RunLogger;
      limits: GuardLimits;
      /** Given by an unattended night: the breaker cools down instead of ending the night. Without it the first trip is final. */
      cooldown?: CooldownOptions;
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
    const { stop } = this.doc;
    if (stop?.reason === "circuit_breaker" || stop?.reason === "signal") {
      delete this.doc.stop;
      this.doc.generation = (this.doc.generation ?? 0) + 1;
      // A person starting again after a final breaker stop begins with a closed breaker, as before cool-downs existed.
      if (stop.reason === "circuit_breaker") this.resetBreaker();
    }
    // A cool-down a killed night left behind goes on in a night (the shift loop waits out what is left); anywhere else it is dropped.
    if (this.doc.cooldown !== undefined && this.options.cooldown === undefined) this.resetBreaker();
    this.clearStreak();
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

  get trips(): number {
    return this.doc.trips ?? 0;
  }

  get halfOpen(): boolean {
    return this.doc.halfOpen === true;
  }

  private resetBreaker(): void {
    delete this.doc.cooldown;
    delete this.doc.halfOpen;
    this.doc.trips = 0;
    this.holding = false;
  }

  /** The cool-down in progress, or undefined. Checks the budget and the wall clock first, which end it. */
  cooldown(): Cooldown | undefined {
    this.evaluate();
    const { cooldown, stop } = this.doc;
    return stop === undefined && cooldown !== undefined ? { resumeAt: cooldown.resumeAt, detail: cooldown.detail, trip: cooldown.trip } : undefined;
  }

  /** The cool-down is over: the breaker is half-open (two different groups failing in a row end the night, a success closes it) and a fresh pass starts. */
  endCooldown(): void {
    const { cooldown } = this.doc;
    if (cooldown === undefined || this.doc.stop !== undefined) return;
    delete this.doc.cooldown;
    this.holding = false;
    this.doc.halfOpen = true;
    this.doc.generation = (this.doc.generation ?? 0) + 1;
    this.clearStreak();
    this.save();
    const minutes = Math.round((this.now() - Date.parse(cooldown.startedAt)) / 60_000);
    this.options.logger.log({ agent: "guard", target: "-", step: "circuit_breaker", outcome: "half_open", detail: `cool-down over after ${minutes} min (trip ${cooldown.trip} of ${MAX_BREAKER_TRIPS}); the next groups decide: ${this.halfOpenLimit()} different groups failing in a row stop the night for good, a success closes the breaker` });
  }

  private clearStreak(): void {
    this.doc.consecutiveFailures = 0;
    this.doc.recent = [];
    this.doc.streakGroups = [];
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
      changed = this.countFailure(record) || changed;
    } else if (kind === "success") {
      changed = this.countSuccess() || changed;
    }
    if (changed) this.save();
    if (this.doc.stop === undefined) this.evaluate();
  }

  /**
   * A failure counts toward the streak once per group (the same target and issue keys, however many attempts and
   * retries it takes). A failure without a group (infrastructure) counts every time.
   */
  private countFailure(record: LogRecord): boolean {
    const keys = record.issueKeys ?? [];
    const group = keys.length === 0 ? undefined : `${record.target}|${[...keys].sort((a, b) => a.localeCompare(b)).join(",")}`;
    const counted = (this.doc.streakGroups ??= []);
    if (group !== undefined) {
      if (counted.includes(group)) return false;
      counted.push(group);
    }
    this.doc.consecutiveFailures += 1;
    this.doc.recent = [...this.doc.recent, { time: record.time, target: record.target, step: record.step, detail: `${record.outcome}${record.detail === undefined ? "" : `: ${record.detail.slice(0, 200)}`}` }].slice(-this.options.limits.breakerFailures);
    return true;
  }

  /** A success resets the streak and closes a half-open breaker. */
  private countSuccess(): boolean {
    const wasHalfOpen = this.doc.halfOpen === true;
    if (this.doc.consecutiveFailures === 0 && !wasHalfOpen) return false;
    this.clearStreak();
    if (wasHalfOpen) {
      delete this.doc.halfOpen;
      this.options.logger.log({ agent: "guard", target: "-", step: "circuit_breaker", outcome: "closed", detail: `a group succeeded after the cool-down; the breaker is closed again (${this.trips} of ${MAX_BREAKER_TRIPS} trips used)` });
    }
    return true;
  }

  /** The reason to stop now, or undefined. Checks the wall clock each time. During a cool-down this process holds, it is the breaker. */
  stopReason(): StopInfo | undefined {
    this.evaluate();
    const { stop, cooldown } = this.doc;
    if (stop !== undefined) return stop;
    return this.holding && cooldown !== undefined ? { reason: "circuit_breaker", at: cooldown.startedAt, detail: cooldown.detail } : undefined;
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
    if (this.doc.stop !== undefined) return;
    const { limits } = this.options;
    const threshold = this.doc.halfOpen === true ? this.halfOpenLimit() : limits.breakerFailures;
    if (this.doc.cooldown === undefined && this.doc.consecutiveFailures >= threshold) {
      this.tripBreaker();
    } else if (this.doc.cost >= limits.maxCostUsd) {
      this.trip("budget", `spent $${this.doc.cost.toFixed(2)} of the $${limits.maxCostUsd.toFixed(2)} budget for the night (notional worker cost)`);
    } else if (this.remainingMs() <= 0) {
      this.trip("wall_clock", `the night has run ${(limits.maxWallClockMs / 3_600_000).toFixed(1)} hours since ${this.doc.startedAt}`);
    }
  }

  /** Failures in a row that end the night while half-open: `HALF_OPEN_FAILURES`, or fewer when the closed limit is lower. */
  private halfOpenLimit(): number {
    return Math.min(HALF_OPEN_FAILURES, this.options.limits.breakerFailures);
  }

  /** The breaker trips: in a night the first and second trip cool down, the third (or a half-open breaker that fails again) is final. */
  private tripBreaker(): void {
    const { limits, cooldown } = this.options;
    const halfOpen = this.doc.halfOpen === true;
    const trip = (this.doc.trips ?? 0) + 1;
    this.doc.trips = trip;
    const list = this.doc.recent.map((f, i) => `${i + 1}. ${f.time} ${f.target} ${f.step} ${f.detail}`).join(" | ");
    const reasons = `${this.doc.consecutiveFailures} failures in a row (limit ${limits.breakerFailures}): ${list}`;
    if (cooldown === undefined) {
      this.trip("circuit_breaker", reasons);
    } else if (halfOpen) {
      this.trip("circuit_breaker", `${this.doc.consecutiveFailures} different groups failed in a row after the cool-down (trip ${trip} of ${MAX_BREAKER_TRIPS}), stopping for good: ${list}`);
    } else if (trip >= MAX_BREAKER_TRIPS) {
      this.trip("circuit_breaker", `trip ${trip} of ${MAX_BREAKER_TRIPS} tonight, stopping for good: ${reasons}`);
    } else {
      this.startCooldown(trip, reasons, cooldown.ms);
    }
  }

  private startCooldown(trip: number, reasons: string, ms: number): void {
    const now = this.now();
    const resumeAt = now + ms;
    const detail = `trip ${trip} of ${MAX_BREAKER_TRIPS}: ${reasons}`;
    this.doc.cooldown = { startedAt: new Date(now).toISOString(), resumeAt, detail, trip };
    this.holding = true;
    this.clearStreak();
    this.save();
    this.options.logger.log({
      agent: "guard",
      target: "-",
      step: "circuit_breaker",
      outcome: "cooling_down",
      detail: `${detail}; cooling down for ${Math.round(ms / 60_000)} min, resuming at ${new Date(resumeAt).toISOString()}; if ${this.halfOpenLimit()} different groups then fail in a row the night stops for good`,
    });
  }

  private trip(reason: StopReason, detail: string): StopInfo {
    const info: StopInfo = { reason, at: new Date(this.now()).toISOString(), detail };
    // A stop that ends a cool-down (a signal, the budget, the wall clock) keeps the breaker half-open for the next start.
    if (this.doc.cooldown !== undefined) {
      delete this.doc.cooldown;
      this.doc.halfOpen = true;
    }
    this.holding = false;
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
