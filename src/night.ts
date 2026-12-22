import { targetSlug, type Target } from "./config/targets.js";
import type { RunLogger } from "./log/run-logger.js";
import { StopSignal, type StopCheck } from "./state/guard.js";
import type { HealthTracker } from "./state/health.js";
import { FINAL_STATES, type GroupRecord } from "./state/ledger.js";
import type { NightState } from "./state/night.js";

/** How one visit of a target ended, as far as the night's loop cares. */
export type VisitResult = { outcome: string; processed: number };

export type RoundDeps = {
  /** Targets in priority order. */
  targets: readonly Target[];
  visit: (target: Target) => Promise<VisitResult>;
  health: Pick<HealthTracker, "isUnhealthy" | "clear">;
  guard?: StopCheck | undefined;
  logger: RunLogger;
  night: NightState;
  /** Wait between polls of SonarQube once every queue is empty. */
  pollMs: number;
  /** Wait before another round when a round ended in failures. */
  retryMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** True when something other than the guard ended the night (the disk is nearly full). */
  halted: () => boolean;
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Sleeps `ms`, never past the night's wall clock, and keeps the wake time in the night's state so a restart goes
 * on with the same schedule instead of starting a new wait.
 */
export async function sleepUntilWake(deps: Pick<RoundDeps, "guard" | "logger" | "night" | "now" | "sleep">, ms: number, reason: string, resumed = false): Promise<void> {
  const wakeAt = deps.now() + ms;
  if (!resumed) deps.night.setWake(wakeAt, reason);
  const sleepMs = Math.max(0, Math.min(ms, deps.guard?.remainingMs() ?? Number.POSITIVE_INFINITY));
  deps.logger.log({
    agent: "shift",
    target: "-",
    step: "night_sleep",
    outcome: resumed ? "resumed" : "sleeping",
    durationMs: sleepMs,
    detail: `${reason}; next wake at ${new Date(wakeAt).toISOString()} (in ${Math.ceil(ms / 60_000)} min)`,
  });
  await deps.sleep(sleepMs);
  deps.night.setWake(undefined);
  deps.logger.log({ agent: "shift", target: "-", step: "night_wake", outcome: "ok", durationMs: sleepMs, detail: `woke after ${Math.round(sleepMs / 1000)}s` });
}

/**
 * The circuit breaker tripped and cools down: waits what is left of it (never past the wall clock, and a signal or the
 * budget ends the night at once), then lets the guard go half-open so the night goes on. A cool-down a killed process
 * left behind is waited out the same way (the shift does it before its preflight, so a restart during a cool-down asks nothing of the workers).
 */
export async function coolDown(deps: Pick<RoundDeps, "guard" | "logger" | "night" | "now" | "sleep">): Promise<void> {
  const { guard } = deps;
  const info = guard?.cooldown?.();
  if (guard === undefined || info === undefined) return;
  const left = info.resumeAt - deps.now();
  if (left > 0) await sleepUntilWake(deps, left, `circuit breaker cool-down (trip ${info.trip})`);
  // The wait may have ended the night (the wall clock, a signal); only a cool-down that still stands is over.
  if (guard.cooldown?.() !== undefined) guard.endCooldown?.();
}

/**
 * The all-night loop. A round visits every target in priority order (the first target's empty queue, a failed pass or
 * an unhealthy state all move on to the next one, and the first is tried again in the next round). A round that made
 * progress is followed at once by another; a round with nothing to do sleeps (the poll interval when every queue is
 * empty, a shorter one after failures) and re-polls SonarQube. It ends when the guard stops the night (budget, wall
 * clock, the circuit breaker's final trip, signal) or the disk is nearly full. A first or second breaker trip only pauses it.
 * A cool-down also stops everything at once; the loop waits it out and goes on. It never waits for input and never ends on a failure.
 */
export async function runRounds(deps: RoundDeps): Promise<void> {
  const { guard, logger, night } = deps;
  /** Everything must stop at its next check: for good, or for the circuit breaker's cool-down. */
  const interrupted = (): boolean => deps.halted() || guard?.stopReason() !== undefined;
  const cooling = (): boolean => guard?.cooldown?.() !== undefined;
  /** The night is over: a stop that is not a cool-down. */
  const ended = (): boolean => deps.halted() || (guard?.stopReason() !== undefined && !cooling());
  const wake = night.get().nextWakeAt;
  if (wake !== undefined && wake > deps.now() && !ended()) {
    await sleepUntilWake(deps, wake - deps.now(), night.get().wakeReason ?? "resuming the sleep of the previous start", true);
  }
  while (!ended()) {
    if (cooling()) {
      await coolDown(deps);
      continue;
    }
    const round = night.startRound();
    logger.log({ agent: "shift", target: "-", step: "round", outcome: "start", detail: `round ${round}` });
    let processed = 0;
    let failed = 0;
    for (const target of deps.targets) {
      if (interrupted()) break;
      if (deps.health.isUnhealthy(targetSlug(target))) {
        logger.log({ agent: "shift", target: target.repo, step: "target_start", outcome: "skipped_unhealthy" });
        failed++;
        continue;
      }
      try {
        const result = await deps.visit(target);
        processed += result.processed;
        if (result.outcome === "unhealthy" || result.outcome === "pass_failed") failed++;
      } catch (error) {
        if (error instanceof StopSignal) break;
        failed++;
        logger.log({ agent: "shift", target: target.repo, step: "round", outcome: "error", detail: errorText(error) });
      }
    }
    if (interrupted()) continue; // the loop condition ends the night, or the top of the loop waits out the cool-down
    logger.log({ agent: "shift", target: "-", step: "round", outcome: processed > 0 ? "progress" : failed > 0 ? "failed" : "idle", detail: `round ${round}: ${processed} group(s) processed, ${failed} target(s) failed` });
    if (processed > 0) continue;
    await sleepUntilWake(deps, failed > 0 ? deps.retryMs : deps.pollMs, failed > 0 ? "a pass failed; trying again later" : "every queue is empty; polling SonarQube again later");
    for (const target of deps.targets) deps.health.clear(targetSlug(target));
  }
}

/** Calls `run` until it succeeds, backing off (a log line every attempt) when it fails. Only the guard ends it. */
export async function retryPreflight(
  label: string,
  run: () => Promise<void>,
  deps: { guard?: StopCheck | undefined; logger: RunLogger; backoffMinutes: readonly number[]; sleep: (ms: number) => Promise<void> },
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    deps.guard?.assertRunning();
    try {
      await run();
      return;
    } catch (error) {
      if (error instanceof StopSignal) throw error;
      const minutes = deps.backoffMinutes[Math.min(attempt - 1, deps.backoffMinutes.length - 1)] ?? 30;
      deps.logger.log({ agent: "shift", target: "-", step: "preflight_retry", outcome: "waiting", detail: `${label} attempt ${attempt} failed: ${errorText(error)}; trying again in ${minutes} min` });
      await deps.sleep(Math.min(minutes * 60_000, deps.guard?.remainingMs() ?? Number.POSITIVE_INFINITY));
    }
  }
}

/** The counts a restart prints: what is already finished (and so is never redone) and what resumes. */
export function resumeLine(options: { at: Date; date: string; startedAt: string; restarts: number; completedPasses: number; groups: readonly GroupRecord[] }): string {
  const final = options.groups.filter((g) => FINAL_STATES.includes(g.state));
  const byState = new Map<string, number>();
  for (const g of final) byState.set(g.state, (byState.get(g.state) ?? 0) + 1);
  const finished = [...byState].map(([state, n]) => `${n} ${state}`).join(", ");
  const inFlight = options.groups.filter((g) => g.state === "fixing" || g.state === "verifying");
  const steps = inFlight.map((g) => `${g.state === "verifying" ? "verifying" : "fixing"} after ${g.step ?? "no saved step"}`);
  const queued = options.groups.filter((g) => g.state === "queued").length;
  return (
    `RESUMED at ${options.at.toISOString()}: night ${options.date} (started ${options.startedAt}, restart ${options.restarts}); ` +
    `skipping ${final.length} finished group(s)${finished === "" ? "" : ` (${finished})`} and ${options.completedPasses} completed pass(es), none of it is redone; ` +
    `${inFlight.length} group(s) in flight continue at their saved step${steps.length === 0 ? "" : ` (${steps.join("; ")})`}, ${queued} queued`
  );
}
