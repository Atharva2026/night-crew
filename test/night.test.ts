import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { autoAnswer } from "../src/agents/fixer.js";
import { parseArgs, runCli } from "../src/cli.js";
import { loadConfig } from "../src/config/env.js";
import { RunLogger } from "../src/log/run-logger.js";
import { resumeLine, retryPreflight, runRounds, sleepUntilWake, type RoundDeps } from "../src/night.js";
import { HealthTracker } from "../src/state/health.js";
import { StopSignal, type StopCheck, type StopInfo } from "../src/state/guard.js";
import type { GroupRecord } from "../src/state/ledger.js";
import { NightState, activeNightDate } from "../src/state/night.js";
import { detectQuestion } from "../src/worker/answer.js";
import { FALLBACK_PREFLIGHT_TIMEOUT_MS } from "../src/agents/fixer.js";
import { fakeClock } from "./night-helpers.js";
import { ROOT, readJsonl, targets } from "./helpers.js";

const HOUR = 3_600_000;
const DATE = "2026-12-21";

function setup(maxMs = 2 * HOUR) {
  const dir = mkdtempSync(join(tmpdir(), "nc-night-"));
  const clock = fakeClock();
  const logger = new RunLogger(join(dir, "runs"), clock.date);
  const start = clock.now();
  const stop: StopInfo = { reason: "wall_clock", at: "", detail: "" };
  const guard: StopCheck = {
    stopReason: () => (clock.now() - start >= maxMs ? stop : undefined),
    assertRunning: () => {
      if (clock.now() - start >= maxMs) throw new StopSignal(stop);
    },
    remainingMs: () => Math.max(0, start + maxMs - clock.now()),
  };
  const night = new NightState(join(dir, "state"), DATE, clock.now);
  const health = new HealthTracker(join(dir, "health.json"));
  return { dir, clock, logger, guard, night, health };
}

type Setup = ReturnType<typeof setup>;

const deps = (s: Setup, visit: RoundDeps["visit"], extra: Partial<RoundDeps> = {}): RoundDeps => ({
  targets,
  visit,
  health: s.health,
  guard: s.guard,
  logger: s.logger,
  night: s.night,
  pollMs: 30 * 60_000,
  retryMs: 5 * 60_000,
  now: s.clock.now,
  sleep: s.clock.sleep,
  halted: () => false,
  ...extra,
});

describe("NightState", () => {
  it("numbers passes per target, resumes an unfinished one and counts the finished", () => {
    const s = setup();
    const state = new NightState(join(s.dir, "n"), DATE, s.clock.now);
    expect(state.resumed).toBe(false);
    state.begin();
    expect(state.nextPass("t")).toBe(1);
    expect(state.nextPass("t")).toBe(1); // not finished: the same pass again
    state.completePass("t");
    state.completePass("t"); // idempotent
    state.completePass("other"); // unknown target: nothing
    expect(state.nextPass("t")).toBe(2);
    expect(state.get().completedPasses).toBe(1);
    expect(state.startRound()).toBe(1);
    state.setWake(s.clock.now() + 1000, "poll");
    expect(state.get()).toMatchObject({ wakeReason: "poll", rounds: 1 });
    state.setWake(undefined);
    expect(state.get().nextWakeAt).toBeUndefined();
  });

  it("is resumed by a second start while the night is running, and keeps its schedule and counts", () => {
    const s = setup();
    const dir = join(s.dir, "n");
    const first = new NightState(dir, DATE, s.clock.now);
    first.begin();
    first.nextPass("t");
    first.completePass("t");
    first.setWake(1234, "poll");
    const second = new NightState(dir, DATE, s.clock.now);
    expect(second.resumed).toBe(true);
    expect(second.previous).toMatchObject({ completedPasses: 1, nextWakeAt: 1234 });
    second.begin();
    expect(second.get()).toMatchObject({ restarts: 1, completedPasses: 1, nextWakeAt: 1234, status: "running" });
    second.finish("budget");
    expect(second.get()).toMatchObject({ status: "finished", endReason: "budget" });
    expect(second.get().nextWakeAt).toBeUndefined();
    const third = new NightState(dir, DATE, s.clock.now);
    expect(third.resumed).toBe(false);
    third.begin();
    expect(third.get().restarts).toBe(1); // a finished night is not a restart
    expect(third.get().endReason).toBeUndefined();
  });

  it("starts fresh from a document it cannot use", () => {
    const s = setup();
    const dir = join(s.dir, "n");
    new NightState(dir, DATE, s.clock.now).begin();
    writeFileSync(join(dir, `night-${DATE}.json`), '{"startedAt": 5}');
    expect(new NightState(dir, DATE, s.clock.now).resumed).toBe(false);
    writeFileSync(join(dir, `night-${DATE}.json`), "{ torn");
    expect(new NightState(dir, DATE, s.clock.now).resumed).toBe(false);
  });

  it("activeNightDate finds the newest running night younger than the budget", () => {
    const s = setup();
    const dir = join(s.dir, "n");
    expect(activeNightDate(join(s.dir, "missing"), s.clock.now(), HOUR)).toBeUndefined();
    const old = new NightState(dir, "2026-12-19", () => s.clock.now() - 20 * HOUR);
    old.begin();
    const running = new NightState(dir, "2026-12-20", () => s.clock.now() - HOUR);
    running.begin();
    const done = new NightState(dir, "2026-12-21", s.clock.now);
    done.begin();
    done.finish("wall_clock");
    writeFileSync(join(dir, "night-nonsense.json"), "{}");
    writeFileSync(join(dir, "night-2026-12-18.json"), "{ torn");
    expect(activeNightDate(dir, s.clock.now(), 9 * HOUR)).toBe("2026-12-20");
    expect(activeNightDate(dir, s.clock.now(), HOUR / 2)).toBeUndefined();
    const newer = new NightState(dir, "2026-12-22", () => s.clock.now() - HOUR / 4);
    newer.begin();
    expect(activeNightDate(dir, s.clock.now(), 9 * HOUR)).toBe("2026-12-22");
  });
});

describe("sleepUntilWake", () => {
  it("never sleeps past the wall clock and saves the wake time", async () => {
    const s = setup(HOUR);
    s.clock.advance(HOUR - 60_000);
    await sleepUntilWake(deps(s, async () => ({ outcome: "drained", processed: 0 })), 30 * 60_000, "poll");
    expect(s.clock.sleeps).toEqual([60_000]);
    expect(s.night.get().nextWakeAt).toBeUndefined();
    const rows = readJsonl(join(s.dir, "runs"));
    expect(rows.map((r) => r.step)).toEqual(["night_sleep", "night_wake"]);
    expect(rows[0]!.detail).toContain("next wake at");
  });
});

describe("runRounds", () => {
  it("re-polls after the poll interval once every queue is empty, until the clock runs out", async () => {
    const s = setup(2 * HOUR);
    const visits: string[] = [];
    await runRounds(deps(s, async (t) => (visits.push(t.repo), { outcome: "drained", processed: 0 })));
    expect(s.clock.sleeps).toEqual([30 * 60_000, 30 * 60_000, 30 * 60_000, 30 * 60_000]);
    expect(visits).toHaveLength(8); // both targets in each of the four rounds
    expect(visits.slice(0, 2)).toEqual(["Atharva2026/fabric.js", "Atharva2026/transform"]);
    expect(readJsonl(join(s.dir, "runs")).filter((r) => r.step === "round" && r.outcome === "idle")).toHaveLength(4);
  });

  it("goes on at once after a round with progress", async () => {
    const s = setup(HOUR);
    let n = 0;
    await runRounds(deps(s, async (t) => ({ outcome: "drained", processed: t.priority === 1 && n++ < 2 ? 3 : 0 })));
    expect(s.clock.sleeps[0]).toBe(30 * 60_000); // the third round was the first with nothing to do
    expect(s.night.get().rounds).toBeGreaterThanOrEqual(3);
  });

  it("falls back to the next target when the first fails or is unhealthy, and tries the first again later", async () => {
    const s = setup(HOUR);
    const visits: string[] = [];
    let failures = 2;
    await runRounds(
      deps(s, async (t) => {
        visits.push(t.repo);
        if (t.priority === 1 && failures-- > 0) {
          s.health.recordFailure("Atharva2026_fabric.js", "workflow");
          s.health.recordFailure("Atharva2026_fabric.js", "workflow");
          return { outcome: "unhealthy", processed: 0 };
        }
        return { outcome: "drained", processed: 0 };
      }),
    );
    // the second target works while the first is down; after the short retry wait the first is visited again
    expect(visits.slice(0, 4)).toEqual(["Atharva2026/fabric.js", "Atharva2026/transform", "Atharva2026/fabric.js", "Atharva2026/transform"]);
    expect(visits.filter((v) => v === "Atharva2026/fabric.js").length).toBeGreaterThanOrEqual(3);
    expect(s.clock.sleeps[0]).toBe(5 * 60_000);
    expect(readJsonl(join(s.dir, "runs")).some((r) => r.step === "target_start" && r.outcome === "skipped_unhealthy")).toBe(false);
  });

  it("skips an unhealthy target within the round and logs it", async () => {
    const s = setup(HOUR);
    s.health.recordFailure("Atharva2026_fabric.js", "workflow");
    s.health.recordFailure("Atharva2026_fabric.js", "workflow");
    const visits: string[] = [];
    await runRounds(deps(s, async (t) => (visits.push(t.repo), { outcome: "drained", processed: 0 }), { sleep: async (ms) => { await s.clock.sleep(ms); } }));
    expect(visits[0]).toBe("Atharva2026/transform");
    expect(readJsonl(join(s.dir, "runs")).some((r) => r.outcome === "skipped_unhealthy")).toBe(true);
  });

  it("a thrown error fails the visit but never the night; a stop signal ends the round", async () => {
    const s = setup(HOUR);
    let n = 0;
    await runRounds(
      deps(s, async (t) => {
        if (n++ === 0) throw new Error("boom");
        if (t.priority === 2 && n > 3) throw new StopSignal({ reason: "signal", at: "", detail: "" });
        return { outcome: "pass_failed", processed: 0 };
      }),
    );
    expect(readJsonl(join(s.dir, "runs")).some((r) => r.step === "round" && r.outcome === "error" && r.detail === "boom")).toBe(true);
  });

  it("stops when the night is halted (disk), and sleeps the rest of a saved wake time on a restart", async () => {
    const s = setup(2 * HOUR);
    await runRounds(deps(s, async () => ({ outcome: "disk_low", processed: 0 }), { halted: () => true }));
    expect(s.clock.sleeps).toEqual([]);

    const saved = new NightState(join(s.dir, "state2"), DATE, s.clock.now);
    saved.begin();
    saved.setWake(s.clock.now() + 10 * 60_000, "every queue is empty; polling SonarQube again later");
    const resumed = new NightState(join(s.dir, "state2"), DATE, s.clock.now);
    resumed.begin();
    let visited = 0;
    await runRounds(deps(s, async () => (visited++, { outcome: "drained", processed: 0 }), { night: resumed, guard: undefined, halted: () => visited >= 2 }));
    expect(s.clock.sleeps[0]).toBe(10 * 60_000);
    expect(readJsonl(join(s.dir, "runs")).some((r) => r.step === "night_sleep" && r.outcome === "resumed")).toBe(true);
  });
});

describe("retryPreflight", () => {
  it("logs every failed attempt, backs off along the list and returns once it works", async () => {
    const s = setup(10 * HOUR);
    let n = 0;
    await retryPreflight(
      "worker preflight",
      async () => {
        if (++n < 5) throw new Error(`down ${n}`);
      },
      { guard: s.guard, logger: s.logger, backoffMinutes: [1, 5], sleep: s.clock.sleep },
    );
    expect(s.clock.sleeps).toEqual([60_000, 300_000, 300_000, 300_000]);
    const rows = readJsonl(join(s.dir, "runs")).filter((r) => r.step === "preflight_retry");
    expect(rows).toHaveLength(4);
    expect(rows[1]!.detail).toBe("worker preflight attempt 2 failed: down 2; trying again in 5 min");
  });

  it("works without a guard and with an empty list, and a stop ends it", async () => {
    const s = setup(HOUR);
    let n = 0;
    await retryPreflight(
      "x",
      async () => {
        if (n++ === 0) throw new Error("first try");
      },
      { logger: s.logger, backoffMinutes: [], sleep: s.clock.sleep },
    );
    expect(s.clock.sleeps).toEqual([30 * 60_000]);
    await expect(retryPreflight("x", async () => Promise.reject(new Error("down")), { guard: s.guard, logger: s.logger, backoffMinutes: [30], sleep: s.clock.sleep })).rejects.toBeInstanceOf(StopSignal);
    await expect(retryPreflight("x", async () => { throw new StopSignal({ reason: "signal", at: "", detail: "" }); }, { logger: s.logger, backoffMinutes: [1], sleep: s.clock.sleep })).rejects.toBeInstanceOf(StopSignal);
  });
});

describe("resumeLine", () => {
  const group = (key: string, state: GroupRecord["state"], step?: GroupRecord["step"]): GroupRecord => ({ key, target: "a/b", rule: "r", files: [], issueKeys: [], lines: 1, state, ...(step === undefined ? {} : { step }), createdAt: "", updatedAt: "" });

  it("prints RESUMED at the time with what is skipped and what continues", () => {
    const line = resumeLine({
      at: new Date("2026-12-21T23:00:00Z"),
      date: DATE,
      startedAt: "2026-12-21T20:00:00.000Z",
      restarts: 1,
      completedPasses: 4,
      groups: [group("a", "pr_open"), group("b", "pr_open"), group("c", "gave_up"), group("d", "fixing", "tirion_done"), group("e", "verifying"), group("f", "queued")],
    });
    expect(line).toBe(
      "RESUMED at 2026-12-21T23:00:00.000Z: night 2026-12-21 (started 2026-12-21T20:00:00.000Z, restart 1); skipping 3 finished group(s) (2 pr_open, 1 gave_up) and 4 completed pass(es), none of it is redone; 2 group(s) in flight continue at their saved step (fixing after tirion_done; verifying after no saved step), 1 queued",
    );
    expect(resumeLine({ at: new Date(0), date: DATE, startedAt: "s", restarts: 2, completedPasses: 0, groups: [] })).toContain("skipping 0 finished group(s) and 0 completed pass(es)");
  });
});

describe("a worker that asks a question", () => {
  it("is detected from a trailing question or a plea for a decision, never from a RESULT line", () => {
    expect(detectQuestion("I found two ways to do it. Which approach should I use?")).toContain("Which approach");
    expect(detectQuestion("Done with the edit.\n\n**Do you want me to also update the tests?**")).toContain("update the tests");
    expect(detectQuestion("I could do it either way. Please confirm before I go on.")).toBeDefined();
    expect(detectQuestion("Edited.\nRESULT: fixed — used Number.parseInt")).toBeUndefined();
    expect(detectQuestion("   ")).toBeUndefined();
    expect(detectQuestion("")).toBeUndefined();
  });

  it("gets a non-interactive answer", () => {
    const reply = autoAnswer("Should I rename it?");
    expect(reply).toContain("Should I rename it?");
    expect(reply).toContain("Nobody is available");
    expect(reply).toContain("could_not_fix");
  });
});

describe("the shift's flags and settings", () => {
  it("parses --max-hours and --only-target", () => {
    expect(parseArgs(["shift", "--max-hours", "1.5", "--only-target", "a/b"])).toMatchObject({ command: "shift", maxHours: 1.5, target: "a/b" });
    for (const bad of ["0", "-2", "many"]) expect(() => parseArgs(["shift", "--max-hours", bad])).toThrow(/--max-hours/);
  });

  it("reads the poll interval, the retry wait and the fallback preflight timeout", () => {
    const base = loadConfig({}, "/tmp/x");
    expect(base).toMatchObject({ pollMs: 30 * 60_000, shiftRetryMs: 5 * 60_000, fallbackPreflightTimeoutMs: 600_000, playbookFile: undefined });
    expect(FALLBACK_PREFLIGHT_TIMEOUT_MS).toBe(600_000);
    const set = loadConfig({ SONAR_POLL_MINUTES: "10", SHIFT_RETRY_MINUTES: "2", FALLBACK_PREFLIGHT_TIMEOUT_SECONDS: "900", PLAYBOOK_FILE: "pb.json" }, "/tmp/x");
    expect(set).toMatchObject({ pollMs: 600_000, shiftRetryMs: 120_000, fallbackPreflightTimeoutMs: 900_000 });
    expect(set.playbookFile).toBe("/tmp/x/pb.json");
    expect(() => loadConfig({ SONAR_POLL_MINUTES: "0" }, "/tmp/x")).toThrow();
  });

  it("rejects --max-hours for fix-one and report, and --max-hours sets the night's clock", async () => {
    const errs: string[] = [];
    const io = { out: () => {}, err: (l: string) => errs.push(l) };
    const env = { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json") };
    const cwd = mkdtempSync(join(tmpdir(), "nc-flags-"));
    expect(await runCli(["fix-one", "--target", "Atharva2026/fabric.js", "--max-hours", "2"], { cwd, env, io })).toBe(1);
    expect(await runCli(["report", "--max-hours", "2"], { cwd, env, io })).toBe(1);
    expect(errs[0]).toMatch(/only applies to shift/);
    expect(errs[1]).toMatch(/report only takes/);
    expect(existsSync(join(cwd, "state"))).toBe(false);
    expect(readFileSync(join(ROOT, "test", "fixtures", "targets.json"), "utf8")).toContain("Atharva2026/fabric.js");
  });
});
