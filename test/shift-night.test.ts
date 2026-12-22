import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunLogger } from "../src/log/run-logger.js";
import { Playbook } from "../src/playbook/playbook.js";
import { runShift, type ShiftOptions } from "../src/shift.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import type { NightDoc } from "../src/state/night.js";
import { FIXED, done, failed } from "./fixer-helpers.js";
import { fakeGit } from "./git-helpers.js";
import { ROOT, fakeWeb, readJsonl, rules, sonarIssue, targets, tmpConfig, tmpConfigIn } from "./helpers.js";
import { fakeClock } from "./night-helpers.js";

const FABRIC = "Atharva2026_fabric.js";
const TRANSFORM = "Atharva2026_transform";
const DATE = "2026-12-21";
const HOUR = 3_600_000;
const MIN = 60_000;
const OK = done("OK");

/** An unattended night on a fake clock: every sleep moves time forward at once. */
function night(options: { hours: number; web: ReturnType<typeof fakeWeb>; worker: NonNullable<ShiftOptions["worker"]>; extra?: Partial<ShiftOptions>; config?: Record<string, unknown> }) {
  const { dir, config: base } = tmpConfig();
  const clock = fakeClock();
  const config = { ...base, maxWallClockMs: options.hours * HOUR, playbookFile: join(dir, "playbook.memory.json"), ...options.config };
  const announced: string[] = [];
  const numstat = { file: "src/file1.ts" };
  const git = fakeGit({ "-c": () => `1\t1\t${numstat.file}\n` });
  const run = () =>
    runShift({
      config,
      targets,
      rules,
      logger: new RunLogger(config.runsDir, clock.date),
      date: DATE,
      fetch: options.web.fetch,
      git: git.git,
      noVerify: true,
      night: { announce: (l) => announced.push(l) },
      now: clock.now,
      sleep: clock.sleep,
      worker: async (input) => {
        if (input.key === "preflight") return OK;
        numstat.file = /src\/file\d\.ts/.exec(input.prompt)?.[0] ?? numstat.file;
        return options.worker(input);
      },
      ...options.extra,
    });
  return { dir, clock, config, run, announced, ledger: () => new FileGroupLedger(join(config.stateDir, "groups.json")), rows: () => readJsonl(config.runsDir) };
}

const nightDoc = (config: { stateDir: string }): NightDoc => JSON.parse(readFileSync(join(config.stateDir, `night-${DATE}.json`), "utf8")) as NightDoc;

describe("the unattended night", () => {
  it("re-polls SonarQube after the poll interval while every queue is empty, then reports and ends at the wall clock", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [], [TRANSFORM]: [] } });
    const n = night({ hours: 2, web, worker: async () => FIXED });
    const summary = await n.run();
    expect(summary.guardStop?.reason).toBe("wall_clock");
    expect(n.clock.sleeps).toEqual([30 * MIN, 30 * MIN, 30 * MIN, 30 * MIN]);
    expect(web.calls.sonar.filter((p) => p === FABRIC)).toHaveLength(5); // the first poll, then one per wake
    expect(web.calls.sonar.filter((p) => p === TRANSFORM)).toHaveLength(5);
    expect(n.rows().filter((r) => r.step === "night_sleep")).toHaveLength(4);
    expect(n.rows().filter((r) => r.step === "night_wake")).toHaveLength(4);
    expect(nightDoc(n.config)).toMatchObject({ status: "finished", endReason: "wall_clock", completedPasses: 8 });
    expect(readFileSync(join(n.config.runsDir, `${DATE}-report.md`), "utf8")).toContain("first night, nothing to compare");
  });

  it("holds the shift lock for the night and removes it when the wall clock ends it", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [], [TRANSFORM]: [] } });
    const seen: boolean[] = [];
    const n = night({ hours: 1, web, worker: async () => FIXED });
    const lock = join(n.config.stateDir, "shift.lock");
    const clock = n.clock;
    const sleep = clock.sleep;
    clock.sleep = async (ms: number) => {
      seen.push(existsSync(lock));
      await sleep(ms);
    };
    await n.run();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it("falls back to the second target when the first fails, works it, and tries the first again later", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)], [TRANSFORM]: [sonarIssue(TRANSFORM, 1)] }, sonarFailures: { [FABRIC]: Infinity } });
    const n = night({ hours: 1, web, worker: async () => FIXED });
    const summary = await n.run();
    expect(summary.guardStop?.reason).toBe("wall_clock");
    expect(n.ledger().list().map((g) => [g.target, g.state])).toEqual([["Atharva2026/transform", "verifying"]]);
    const starts = n.rows().filter((r) => r.step === "target_start" && r.target === "Atharva2026/fabric.js");
    expect(starts.length).toBeGreaterThanOrEqual(3); // tried again after each wait
    expect(summary.outcomes[0]).toMatchObject({ target: "Atharva2026/fabric.js", outcome: expect.stringMatching(/unhealthy|pass_failed/) });
    expect(summary.outcomes.some((o) => o.target === "Atharva2026/transform")).toBe(true);
    expect(n.clock.sleeps[0]).toBe(5 * MIN);
  });

  it("goes back to the first target when its Sonar API recovers", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)], [TRANSFORM]: [] }, sonarFailures: { [FABRIC]: 2 } });
    const n = night({ hours: 1, web, worker: async () => FIXED });
    await n.run();
    expect(n.ledger().list().map((g) => [g.target, g.state])).toEqual([["Atharva2026/fabric.js", "verifying"]]);
  });

  it("stops at the circuit breaker, writes the report with the reason, and leaves the night resumable", async () => {
    const issues = [1, 2, 3, 4, 5].map((i) => sonarIssue(FABRIC, i, { component: `${FABRIC}:src/file${i}.ts` }));
    const web = fakeWeb({ issues: { [FABRIC]: issues, [TRANSFORM]: [] } });
    const n = night({ hours: 5, web, worker: async () => done("RESULT: could_not_fix — too hard"), config: { circuitBreakerFailures: 3 } });
    const summary = await n.run();
    expect(summary.guardStop?.reason).toBe("circuit_breaker");
    expect(n.ledger().list({ state: "gave_up" })).toHaveLength(3);
    expect(n.ledger().list({ state: "queued" })).toHaveLength(2);
    expect(n.clock.sleeps).toEqual([]); // it stops at once, it does not wait out the night
    const md = readFileSync(join(n.config.runsDir, `${DATE}-report.md`), "utf8");
    expect(md).toContain("### The run stopped early");
    expect(md).toContain("## Tonight vs last night");
    expect(nightDoc(n.config).status).toBe("running");
    expect(n.rows().filter((r) => r.step === "shift_end").at(-1)).toMatchObject({ outcome: "stopped", detail: "circuit_breaker" });
    // the playbook learned from the three groups, once
    const book = await Playbook.open(n.config.playbookFile!);
    expect(book.rule("typescript:S7773")).toMatchObject({ attempts: 3, successes: 0 });
  });

  it("waits for the announced quota reset (plus two minutes), then finishes the same group", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)], [TRANSFORM]: [] } });
    let calls = 0;
    const n = night({
      hours: 3,
      web,
      worker: async () => (calls++ === 0 ? failed("quota exhausted; resets in 1h") : FIXED),
      config: { workersFile: join(tmpConfig().dir, "none.json"), ollamaBaseUrl: "http://127.0.0.1:1" },
    });
    await n.run();
    expect(n.clock.sleeps[0]).toBe(62 * MIN);
    expect(n.ledger().list().map((g) => g.state)).toEqual(["verifying"]);
    const wait = n.rows().find((r) => r.outcome === "waiting_for_model")!;
    expect(wait.detail).toContain("quota reset plus 2 min");
    expect(calls).toBe(2);
  });

  it("answers a worker's question itself, retries once, and skips the group when it asks again", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1), sonarIssue(FABRIC, 2)], [TRANSFORM]: [] } });
    const prompts: string[] = [];
    const n = night({
      hours: 1,
      web,
      worker: async ({ prompt }) => {
        prompts.push(prompt);
        if (prompt.includes("src/file0.ts")) return done("There are two ways to do it. Which approach should I take?");
        return prompt.includes("Nobody is available") ? FIXED : done("Edited it.\nShould I also change the tests?");
      },
    });
    await n.run();
    const states = Object.fromEntries(n.ledger().list().map((g) => [g.files[0], g.state]));
    expect(states).toEqual({ "src/file0.ts": "skipped", "src/file1.ts": "verifying" });
    expect(prompts.filter((p) => p.includes("Nobody is available"))).toHaveLength(2); // file1 retried once, file0 once before the skip
    const questions = n.rows().filter((r) => r.step === "worker_question");
    expect(questions.map((r) => r.outcome).sort()).toEqual(["answered", "answered", "skipped"]);
    expect(n.ledger().list().find((g) => g.state === "skipped")!.reason).toContain("nobody can answer");
    const book = await Playbook.open(n.config.playbookFile!);
    expect(book.rule("typescript:S7773")).toMatchObject({ attempts: 1, successes: 0 });
  });

  it("resumes after a kill in the middle of a group: prints RESUMED, redoes nothing that finished", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-night-kill-"));
    const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "test", "fixtures", "night-child.ts"), dir], { cwd: ROOT, stdio: "ignore" });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
    for (const started = Date.now(); !existsSync(join(dir, "blocked")); ) {
      if (child.exitCode !== null || Date.now() - started > 25_000) throw new Error("the night child never reached its second fix");
      await new Promise((r) => setTimeout(r, 25));
    }
    child.kill("SIGKILL");
    expect(await exited).toBe("SIGKILL");
    const effects = () => readFileSync(join(dir, "effects.jsonl"), "utf8").trim().split("\n");
    const sonarBefore = effects().filter((h) => h === "sonarcloud.io").length;
    expect(sonarBefore).toBe(1);

    const config = { ...tmpConfigAt(dir), maxWallClockMs: 2 * HOUR };
    const web = fakeWeb({ issues: {} });
    const clock = fakeClock(new Date().toISOString());
    const announced: string[] = [];
    const prompts: string[] = [];
    let file = "src/file0.ts";
    const summary = await runShift({
      config: { ...config, playbookFile: join(dir, "playbook.memory.json") },
      targets: [targets[0]!],
      rules,
      logger: new RunLogger(config.runsDir),
      date: DATE,
      noVerify: true,
      night: { announce: (l) => announced.push(l) },
      fetch: web.fetch,
      git: fakeGit({ "-c": () => `1\t1\t${file}\n` }).git,
      now: clock.now,
      sleep: clock.sleep,
      worker: async ({ key, prompt }) => {
        if (key === "preflight") return OK;
        prompts.push(prompt);
        file = /src\/file\d\.ts/.exec(prompt)![0];
        return FIXED;
      },
    });
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatch(/^RESUMED at \d{4}-\d{2}-\d{2}T[\d:.]+Z: night 2026-12-21 .*restart 1\); skipping 0 finished group\(s\)/);
    expect(announced[0]).toContain("2 group(s) in flight continue at their saved step (verifying after committed; fixing after worktree_ready)");
    // only the group that was in flight runs again; the one finished before the kill is not touched
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("src/file");
    // the interrupted pass resumes from its checkpoint (no Scout call of its own); every later poll follows a wake
    expect(web.calls.sonar).toHaveLength(clock.sleeps.length + 1);
    expect(new FileGroupLedger(join(config.stateDir, "groups.json")).list().map((g) => g.state)).toEqual(["verifying", "verifying"]);
    expect(summary.guardStop?.reason).toBe("wall_clock");
    expect(nightDoc(config)).toMatchObject({ restarts: 1, status: "finished" });
    const log = readJsonl(config.runsDir).filter((r) => r.step === "shift_resumed");
    expect(log).toHaveLength(1);
  }, 90_000);
});

function tmpConfigAt(dir: string) {
  return tmpConfigIn(dir);
}
