import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunLogger, type LogEntry } from "../src/log/run-logger.js";
import { runShift } from "../src/shift.js";
import { ShiftGuard, StopSignal, classifyRecord, type GuardLimits } from "../src/state/guard.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import { FIXED, done, failed, harness } from "./fixer-helpers.js";
import { fakeGit } from "./git-helpers.js";
import { fakeWeb, readJsonl, rules, sonarIssue, targets, tmpConfig } from "./helpers.js";

const LIMITS: GuardLimits = { maxCostUsd: 1, breakerFailures: 3, maxWallClockMs: 3_600_000 };

function setup(limits: Partial<GuardLimits> = {}, dir = mkdtempSync(join(tmpdir(), "nc-guard-"))) {
  let clock = Date.parse("2026-12-21T22:00:00Z");
  const logger = new RunLogger(join(dir, "runs"), () => new Date(clock));
  const guard = new ShiftGuard({ path: join(dir, "guard.json"), logger, limits: { ...LIMITS, ...limits }, now: () => clock });
  guard.start();
  const log = (entry: Partial<LogEntry> & Pick<LogEntry, "step" | "outcome">) => logger.log({ agent: "fixer", target: "a/b", ...entry });
  return { dir, guard, logger, log, advance: (ms: number) => void (clock += ms), clock: () => clock, restart: (more: Partial<GuardLimits> = {}) => {
    guard.close();
    const next = new ShiftGuard({ path: join(dir, "guard.json"), logger, limits: { ...LIMITS, ...limits, ...more }, now: () => clock });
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
