import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunLogger, type LogEntry } from "../src/log/run-logger.js";
import { runShift } from "../src/shift.js";
import { ShiftGuard, StopSignal, classifyRecord, type CooldownOptions, type GuardLimits } from "../src/state/guard.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import { FIXED, done, failed, harness } from "./fixer-helpers.js";
import { fakeGit } from "./git-helpers.js";
import { fakeWeb, readJsonl, rules, sonarIssue, targets, tmpConfig } from "./helpers.js";

const LIMITS: GuardLimits = { maxCostUsd: 1, breakerFailures: 3, maxWallClockMs: 3_600_000 };

function setup(limits: Partial<GuardLimits> = {}, dir = mkdtempSync(join(tmpdir(), "nc-guard-")), cooldown?: CooldownOptions) {
  let clock = Date.parse("2026-12-21T22:00:00Z");
  const logger = new RunLogger(join(dir, "runs"), () => new Date(clock));
  const cool = cooldown === undefined ? {} : { cooldown };
  const guard = new ShiftGuard({ path: join(dir, "guard.json"), logger, limits: { ...LIMITS, ...limits }, ...cool, now: () => clock });
  guard.start();
  const log = (entry: Partial<LogEntry> & Pick<LogEntry, "step" | "outcome">) => logger.log({ agent: "fixer", target: "a/b", ...entry });
  return { dir, guard, logger, log, advance: (ms: number) => void (clock += ms), clock: () => clock, restart: (more: Partial<GuardLimits> = {}) => {
    guard.close();
    const next = new ShiftGuard({ path: join(dir, "guard.json"), logger, limits: { ...LIMITS, ...limits, ...more }, ...cool, now: () => clock });
    next.start();
    return next;
  } };
}

let boom = 0;
const fail = (log: ReturnType<typeof setup>["log"], n = 1) => {
  for (let i = 0; i < n; i++) log({ step: "tirion_run", outcome: "failed", detail: `boom ${boom++}` });
};

describe("classifyRecord", () => {
  const c = (step: string, outcome: string, detail?: string, agent = "fixer") => classifyRecord({ agent, step, outcome, ...(detail === undefined ? {} : { detail }) });

  it("counts real failures", () => {
    for (const outcome of ["failed", "timed_out", "cancelled"]) expect(c("tirion_run", outcome)).toBe("failure");
    expect(c("tirion_done", "could_not_fix")).toBe("failure");
    expect(c("retry_run", "could_not_fix")).toBe("failure");
    expect(c("diff_check", "rejected")).toBe("failure");
    expect(c("diff_check", "failed", undefined, "verifier")).toBe("failure");
    for (const step of ["install", "tests", "lint", "sonar_verdict"]) expect(c(step, "failed", undefined, "verifier")).toBe("failure");
    expect(c("infra", "skipped", undefined, "verifier")).toBe("failure");
  });

  it("does not count transient waits, probes, switches or derived lines", () => {
    expect(c("tirion_run", "waiting_for_model")).toBe("neutral");
    expect(c("network_wait", "waiting_for_network", undefined, "verifier")).toBe("neutral");
    expect(c("worker_probe", "still_limited")).toBe("neutral");
    expect(c("worker_switch", "switched_to_fallback")).toBe("neutral");
    expect(c("tirion_done", "failed")).toBe("neutral");
    expect(c("group_final", "gave_up")).toBe("neutral");
    expect(c("preflight", "preflight_failed")).toBe("neutral");
    expect(c("tirion_run", "failed", undefined, "guard")).toBe("neutral");
  });

  it("treats a first commit and an opened PR as success, and a retry amend as neither", () => {
    expect(c("committed", "ok", "abc on branch: fix(sonar): resolve x")).toBe("success");
    expect(c("committed", "ok", "retry 1: amended to abc on branch")).toBe("neutral");
    expect(c("committed", "resumed")).toBe("neutral");
    expect(c("group_final", "pr_open", undefined, "verifier")).toBe("success");
    expect(c("pr_ready", "ok", undefined, "verifier")).toBe("success");
  });
});

describe("ShiftGuard", () => {
  it("trips the circuit breaker after N failures in a row, names them, and logs it once", () => {
    const s = setup();
    boom = 0;
    fail(s.log, 2);
    expect(s.guard.stopReason()).toBeUndefined();
    fail(s.log, 1);
    const stop = s.guard.stopReason();
    expect(stop?.reason).toBe("circuit_breaker");
    expect(stop?.detail).toContain("3 failures in a row (limit 3)");
    expect(stop?.detail).toContain("boom 2");
    fail(s.log, 2);
    expect(readJsonl(join(s.dir, "runs")).filter((r) => r.step === "circuit_breaker")).toHaveLength(1);
    expect(() => s.guard.assertRunning()).toThrow(StopSignal);
  });

  it("does not count transient waits and resets the streak on a success", () => {
    const s = setup();
    fail(s.log, 2);
    for (let i = 0; i < 10; i++) s.log({ step: "tirion_run", outcome: "waiting_for_model", detail: "rate limit" });
    expect(s.guard.failureStreak).toBe(2);
    s.log({ step: "committed", outcome: "ok", detail: "abc: fix" });
    expect(s.guard.failureStreak).toBe(0);
    fail(s.log, 2);
    expect(s.guard.stopReason()).toBeUndefined();
  });

  it("sums the cost of tirion_run lines only, and stops at the budget", () => {
    const s = setup();
    s.log({ step: "tirion_run", outcome: "ok", cost: 0.4 });
    s.log({ step: "tirion_done", outcome: "fixed", cost: 0.4 }); // the same usage repeated: not spend
    s.log({ step: "retry_run", outcome: "fixed", cost: 0.4 });
    expect(s.guard.cost).toBeCloseTo(0.4);
    expect(s.guard.stopReason()).toBeUndefined();
    s.log({ step: "tirion_run", outcome: "ok", cost: 0.7 });
    expect(s.guard.stopReason()).toMatchObject({ reason: "budget", detail: expect.stringContaining("$1.10 of the $1.00") });
    expect(readJsonl(join(s.dir, "runs")).some((r) => r.step === "budget_stop")).toBe(true);
  });

  it("stops at the wall clock and shortens waits to what is left", () => {
    const s = setup({ maxWallClockMs: 2 * 3_600_000 });
    s.advance(3_600_000);
    expect(s.guard.remainingMs()).toBe(3_600_000);
    expect(s.guard.stopReason()).toBeUndefined();
    s.advance(3_600_000);
    expect(s.guard.remainingMs()).toBe(0);
    expect(s.guard.stopReason()).toMatchObject({ reason: "wall_clock" });
  });

  it("keeps the first reason even when another limit is reached later", () => {
    const s = setup({ maxCostUsd: 100 });
    fail(s.log, 3);
    s.advance(10 * 3_600_000);
    expect(s.guard.stopReason()?.reason).toBe("circuit_breaker");
    expect(s.guard.requestStop("SIGTERM").reason).toBe("circuit_breaker");
  });

  it("a signal stops everything at the next check", () => {
    const s = setup();
    expect(s.guard.requestStop("received SIGINT").reason).toBe("signal");
    expect(() => s.guard.assertRunning()).toThrow(/signal/);
  });

  it("a restart keeps the clock and the spend, clears a breaker or a signal, and keeps a budget stop", () => {
    const s = setup();
    s.log({ step: "tirion_run", outcome: "ok", cost: 0.5 });
    fail(s.log, 3);
    expect(s.guard.stopReason()?.reason).toBe("circuit_breaker");
    s.advance(60_000);
    const again = s.restart();
    expect(again.cost).toBeCloseTo(0.5);
    expect(again.startedAt).toBe("2026-12-21T22:00:00.000Z");
    expect(again.failureStreak).toBe(0);
    expect(again.stopReason()).toBeUndefined();

    const over = s.restart({ maxCostUsd: 0.4 });
    s.log({ step: "install", outcome: "ok" });
    expect(over.stopReason()?.reason).toBe("budget");
    const third = s.restart({ maxCostUsd: 0.4 });
    expect(third.stopReason()?.reason).toBe("budget");
  });

  it("ignores lines of the shift, the guard and the reporter", () => {
    const s = setup();
    for (const agent of ["shift", "guard", "reporter"]) s.logger.log({ agent, target: "-", step: "tirion_run", outcome: "failed", cost: 50 });
    expect(s.guard.cost).toBe(0);
    expect(s.guard.failureStreak).toBe(0);
  });

  it("stops listening after close", () => {
    const s = setup();
    s.guard.close();
    fail(s.log, 5);
    expect(s.guard.failureStreak).toBe(0);
  });
});

describe("ShiftGuard circuit breaker with cool-downs", () => {
  const COOL: CooldownOptions = { ms: 15 * 60_000 };
  const cool = (limits: Partial<GuardLimits> = {}) => setup({ breakerFailures: 5, ...limits }, undefined, COOL);
  type S = ReturnType<typeof setup>;
  /** One group that fails `attempts` times (attempts and retries), as the Fixer logs it. */
  const badGroup = (s: S, key: string, attempts = 3) => {
    for (let i = 0; i < attempts; i++) s.log({ step: "tirion_run", outcome: "failed", detail: `boom ${key}`, issueKeys: [key] });
  };
  const goodGroup = (s: S, key: string) => s.log({ step: "committed", outcome: "ok", detail: "abc: fix", issueKeys: [key] });
  const trips = (s: S, n: number, from = 0) => {
    for (let i = 0; i < n; i++) badGroup(s, `g${from + i}`, 1);
  };
  const events = (s: S, outcome: string) => readJsonl(join(s.dir, "runs")).filter((r) => r.step === "circuit_breaker" && r.outcome === outcome);

  it("counts a group once however many attempts it takes: two bad groups with retries do not trip", () => {
    const s = cool();
    badGroup(s, "a", 3);
    badGroup(s, "b", 3);
    expect(s.guard.failureStreak).toBe(2);
    expect(s.guard.stopReason()).toBeUndefined();
    expect(s.guard.cooldown()).toBeUndefined();
    expect(s.guard.trips).toBe(0);
  });

  it("trips on five different bad groups and cools down instead of ending the night", () => {
    const s = cool();
    trips(s, 4);
    expect(s.guard.cooldown()).toBeUndefined();
    badGroup(s, "g4", 1);
    const info = s.guard.cooldown();
    expect(info).toMatchObject({ trip: 1, resumeAt: s.clock() + COOL.ms });
    expect(info?.detail).toContain("5 failures in a row (limit 5)");
    // everything stops at once while it cools down, but the night is not over
    expect(s.guard.stopReason()).toMatchObject({ reason: "circuit_breaker" });
    expect(() => s.guard.assertRunning()).toThrow(StopSignal);
    expect(events(s, "cooling_down")).toHaveLength(1);
    expect(events(s, "stopped")).toHaveLength(0);
    expect(s.guard.failureStreak).toBe(0);
  });

  it("goes half-open after the cool-down, and a success closes the breaker", () => {
    const s = cool();
    trips(s, 5);
    s.advance(COOL.ms);
    s.guard.endCooldown();
    expect(s.guard.cooldown()).toBeUndefined();
    expect(s.guard.stopReason()).toBeUndefined();
    expect(s.guard.halfOpen).toBe(true);
    expect(s.guard.generation).toBe(1);
    expect(events(s, "half_open")).toHaveLength(1);
    goodGroup(s, "ok1");
    expect(s.guard.halfOpen).toBe(false);
    expect(events(s, "closed")).toHaveLength(1);
    expect(s.guard.trips).toBe(1);
    // closed again: it takes five more bad groups to trip
    trips(s, 4, 10);
    expect(s.guard.cooldown()).toBeUndefined();
  });

  it("half-open: one bad group with all its retries is not enough, two different bad groups end the night for good", () => {
    const s = cool();
    trips(s, 5);
    s.advance(COOL.ms);
    s.guard.endCooldown();
    badGroup(s, "h1", 3);
    expect(s.guard.stopReason()).toBeUndefined();
    badGroup(s, "h2", 1);
    const stop = s.guard.stopReason();
    expect(stop).toMatchObject({ reason: "circuit_breaker", detail: expect.stringContaining("2 different groups failed in a row after the cool-down") });
    expect(s.guard.cooldown()).toBeUndefined();
    expect(events(s, "stopped")).toHaveLength(1);
  });

  it("half-open: a success between two bad groups starts the count again", () => {
    const s = cool();
    trips(s, 5);
    s.advance(COOL.ms);
    s.guard.endCooldown();
    badGroup(s, "h1");
    goodGroup(s, "ok");
    badGroup(s, "h2");
    expect(s.guard.stopReason()).toBeUndefined();
  });

  it("the third trip of a night is final", () => {
    const s = cool();
    trips(s, 5);
    expect(s.guard.cooldown()?.trip).toBe(1);
    s.advance(COOL.ms);
    s.guard.endCooldown();
    goodGroup(s, "ok1"); // closes the breaker, the trip count stays
    trips(s, 5, 10);
    expect(s.guard.cooldown()?.trip).toBe(2);
    s.advance(COOL.ms);
    s.guard.endCooldown();
    goodGroup(s, "ok2");
    trips(s, 5, 20);
    expect(s.guard.cooldown()).toBeUndefined();
    expect(s.guard.stopReason()).toMatchObject({ reason: "circuit_breaker", detail: expect.stringContaining("trip 3 of 3 tonight, stopping for good") });
    expect(events(s, "cooling_down")).toHaveLength(2);
  });

  it("keeps the trip count and a pending cool-down across a restart, and a person restarting after the final stop begins again", () => {
    const s = cool();
    trips(s, 5);
    expect(s.guard.trips).toBe(1);
    s.advance(60_000);
    const again = s.restart();
    expect(again.trips).toBe(1);
    expect(again.cooldown()).toMatchObject({ trip: 1, resumeAt: Date.parse("2026-12-21T22:00:00Z") + COOL.ms });
    // the restarted process does not hold anything until the shift loop takes the cool-down up
    expect(again.stopReason()).toBeUndefined();
    again.close();

    const done3 = cool();
    trips(done3, 5);
    for (const [from, key] of [[10, "x"], [20, "y"]] as const) {
      done3.advance(COOL.ms);
      done3.guard.endCooldown();
      goodGroup(done3, key);
      trips(done3, 5, from);
    }
    expect(done3.guard.stopReason()?.reason).toBe("circuit_breaker");
    expect(done3.guard.trips).toBe(3);
    expect(done3.restart().trips).toBe(0);
  });

  it("drops a cool-down found on disk when the night is not an unattended one", () => {
    const s = cool();
    trips(s, 5);
    s.guard.close();
    const plain = new ShiftGuard({ path: join(s.dir, "guard.json"), logger: s.logger, limits: { ...LIMITS, breakerFailures: 5 }, now: s.clock });
    plain.start();
    expect(plain.cooldown()).toBeUndefined();
    expect(plain.trips).toBe(0);
    plain.close();
  });

  it("a signal, the budget or the wall clock ends a cool-down at once", () => {
    const sig = cool();
    trips(sig, 5);
    expect(sig.guard.requestStop("received SIGINT").reason).toBe("signal");
    expect(sig.guard.cooldown()).toBeUndefined();
    sig.guard.endCooldown(); // nothing to end any more
    expect(sig.guard.halfOpen).toBe(true);
    expect(sig.guard.stopReason()?.reason).toBe("signal");

    const wall = cool({ maxWallClockMs: 3_600_000 });
    trips(wall, 5);
    wall.advance(2 * 3_600_000);
    expect(wall.guard.cooldown()).toBeUndefined();
    expect(wall.guard.stopReason()?.reason).toBe("wall_clock");

    const budget = cool({ maxCostUsd: 1 });
    trips(budget, 5);
    budget.log({ step: "tirion_run", outcome: "ok", cost: 2 });
    expect(budget.guard.cooldown()).toBeUndefined();
    expect(budget.guard.stopReason()?.reason).toBe("budget");
  });

  it("counts infrastructure failures without a group every time", () => {
    const s = cool({ breakerFailures: 3 });
    for (let i = 0; i < 3; i++) s.log({ agent: "verifier", step: "infra", outcome: "skipped" });
    expect(s.guard.cooldown()?.trip).toBe(1);
  });
});

describe("the Fixer under the guard", () => {
  const stopAfter = (n: number) => {
    let seen = 0;
    return {
      stopReason: () => (seen >= n ? { reason: "budget" as const, at: "now", detail: "test" } : undefined),
      assertRunning() {
        const info = this.stopReason();
        if (info) throw new StopSignal(info);
      },
      remainingMs: () => Number.POSITIVE_INFINITY,
      tick: () => void seen++,
    };
  };

  it("takes no group when the guard says stop, and leaves the queue alone", async () => {
    const h = harness({ script: () => FIXED });
    const guard = stopAfter(0);
    const fixer = new (h.fixer.constructor as new (d: object) => typeof h.fixer)({ ...(h.fixer as unknown as { deps: object }).deps, guard });
    expect(await fixer.run("Atharva2026/fabric.js")).toMatchObject({ processed: 0, stopped: "guard" });
    expect(h.group().state).toBe("queued");
  });

  it("gives a group up after MAX_ATTEMPTS_PER_ISSUE worker failures", async () => {
    const h = harness({ script: () => failed("segfault") });
    const fixer = new (h.fixer.constructor as new (d: object) => typeof h.fixer)({ ...(h.fixer as unknown as { deps: object }).deps, maxAttempts: 2 });
    expect(await fixer.run("Atharva2026/fabric.js")).toMatchObject({ gaveUp: 1 });
    expect(h.runs).toHaveLength(2);
    expect(h.group().reason).toMatch(/after 2 attempts/);
  });

  it("a stop in the middle of a wait leaves the group in fixing and the wait saved", async () => {
    let calls = 0;
    const h = harness({ script: () => (calls++ === 0 ? failed("Claude Code stopped before it answered: provider stream failed") : FIXED), fallback: false });
    const slept: number[] = [];
    let limited = false;
    const guard = {
      stopReason: () => (limited ? { reason: "wall_clock" as const, at: "now", detail: "late" } : undefined),
      assertRunning() {
        const info = this.stopReason();
        if (info) throw new StopSignal(info);
      },
      remainingMs: () => 10_000,
    };
    const fixer = new (h.fixer.constructor as new (d: object) => typeof h.fixer)({
      ...(h.fixer as unknown as { deps: object }).deps,
      guard,
      sleep: async (ms: number) => {
        slept.push(ms);
        limited = true;
      },
    });
    expect(await fixer.run("Atharva2026/fabric.js")).toMatchObject({ processed: 0, stopped: "guard" });
    expect(slept).toEqual([10_000]);
    expect(h.group().state).toBe("fixing");
    expect(h.state.get().nextAttemptAt).toBeDefined();
    expect(h.rows().some((r) => r.step === "model_wait")).toBe(true);
    expect(done("x").status).toBe("succeeded");
  });
});

describe("runShift with the circuit breaker", () => {
  it("stops the run cleanly after N real failures in a row and leaves the rest queued", async () => {
    const issues = [1, 2, 3, 4, 5].map((n) => sonarIssue("Atharva2026_fabric.js", n, { component: `Atharva2026_fabric.js:src/f${n}.ts` }));
    const web = fakeWeb({ issues: { "Atharva2026_fabric.js": issues } });
    const { config } = tmpConfig();
    let runs = 0;
    const summary = await runShift({
      noVerify: true,
      config: { ...config, circuitBreakerFailures: 3 },
      targets: [targets[0]!],
      rules,
      logger: new RunLogger(config.runsDir),
      date: "2026-12-21",
      fetch: web.fetch,
      git: fakeGit({ "-c": () => "1\t1\tsrc/f1.ts\n" }).git,
      worker: async (input) => {
        if (input.key === "preflight") return done("OK");
        runs++;
        return done("RESULT: could_not_fix — too hard");
      },
    });
    expect(runs).toBe(3);
    expect(summary.guardStop?.reason).toBe("circuit_breaker");
    expect(summary.outcomes).toEqual([{ target: "Atharva2026/fabric.js", outcome: "stopped", passes: 1, retried: false }]);
    const ledger = new FileGroupLedger(join(config.stateDir, "groups.json"));
    expect(ledger.list({ state: "gave_up" })).toHaveLength(3);
    expect(ledger.list({ state: "queued" })).toHaveLength(2);
    const rows = readJsonl(config.runsDir);
    expect(rows.filter((r) => r.step === "circuit_breaker")).toHaveLength(1);
    expect(rows.some((r) => r.step === "sonar_open_issues" && r.outcome === "after" && r.openIssues === 5)).toBe(true);

    // The same night restarted: the breaker is cleared by the start, the rest of the queue is worked.
    const next = await runShift({
      noVerify: true,
      config: { ...config, circuitBreakerFailures: 3 },
      targets: [targets[0]!],
      rules,
      logger: new RunLogger(config.runsDir),
      date: "2026-12-21",
      fetch: web.fetch,
      git: fakeGit({ "-c": () => "1\t1\tsrc/f1.ts\n" }).git,
      worker: async (input) => (input.key === "preflight" ? done("OK") : FIXED),
    });
    expect(next.guardStop).toBeUndefined();
    expect(new FileGroupLedger(join(config.stateDir, "groups.json")).list({ state: "queued" })).toHaveLength(0);
  });

  it("stops at the cost budget", async () => {
    const issues = [1, 2, 3].map((n) => sonarIssue("Atharva2026_fabric.js", n, { component: `Atharva2026_fabric.js:src/f${n}.ts` }));
    const web = fakeWeb({ issues: { "Atharva2026_fabric.js": issues } });
    const { config } = tmpConfig();
    const summary = await runShift({
      noVerify: true,
      config: { ...config, maxCostUsd: 0.5 },
      targets: [targets[0]!],
      rules,
      logger: new RunLogger(config.runsDir),
      date: "2026-12-21",
      fetch: web.fetch,
      git: fakeGit({ "-c": () => "1\t1\tsrc/f1.ts\n" }).git,
      worker: async (input) => (input.key === "preflight" ? done("OK") : { ...FIXED, stderr: "tirion: completed in 1s · 10 input / 5 output tokens · $0.3000" }),
    });
    expect(summary.guardStop).toMatchObject({ reason: "budget" });
    expect(new FileGroupLedger(join(config.stateDir, "groups.json")).list({ state: "queued" })).toHaveLength(1);
  });
});
