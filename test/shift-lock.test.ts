import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { RunLogger } from "../src/log/run-logger.js";
import { computeReport } from "../src/report/compute.js";
import { buildMessage } from "../src/report/discord.js";
import { renderHtml } from "../src/report/render-html.js";
import { INTERIM_NOTE, renderMarkdown } from "../src/report/render-md.js";
import { writeReport } from "../src/report/reporter.js";
import { installSignalReporter, type SignalProcess } from "../src/report/signals.js";
import { runShift } from "../src/shift.js";
import { lockPath, pidAlive, readShiftLock, removeShiftLock, shiftIsRunning, writeShiftLock, type KillFn } from "../src/state/lock.js";
import { done } from "./fixer-helpers.js";
import { fakeGit } from "./git-helpers.js";
import { fakeWeb, rules, sonarIssue, targets, tmpConfig } from "./helpers.js";
import { DATE, cleanNight, failureNight, line, writeNight } from "./report-fixtures.js";

const SKIPPED = { state: "skipped", detail: "no discord" } as const;

const killWith =
  (code: string | undefined): KillFn =>
  () => {
    if (code !== undefined) throw Object.assign(new Error(code), { code });
  };

/** The pid of a process that has already exited: dead for `process.kill(pid, 0)`. */
const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid;

const tmpState = () => mkdtempSync(join(tmpdir(), "nc-lock-"));

describe("the shift lock file", () => {
  it("pidAlive: alive when signal 0 works, alive on EPERM, dead on ESRCH or any other error", () => {
    expect(pidAlive(123, killWith(undefined))).toBe(true);
    expect(pidAlive(123, killWith("EPERM"))).toBe(true);
    expect(pidAlive(123, killWith("ESRCH"))).toBe(false);
    expect(pidAlive(123, killWith("EINVAL"))).toBe(false);
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(deadPid())).toBe(false);
  });

  it("writes pid, startedAt and the night, atomically, and removes it", () => {
    const dir = tmpState();
    expect(writeShiftLock(dir, DATE, { pid: 4242, now: () => new Date("2026-12-21T01:00:00Z"), kill: killWith("ESRCH") })).toBe(true);
    expect(readShiftLock(dir)).toEqual({ pid: 4242, startedAt: "2026-12-21T01:00:00.000Z", date: DATE });
    expect(existsSync(`${lockPath(dir)}.tmp`)).toBe(false);
    removeShiftLock(dir, 4242);
    expect(existsSync(lockPath(dir))).toBe(false);
    removeShiftLock(dir, 4242); // idempotent
  });

  it("overwrites a stale lock, and one of its own pid, but not the lock of another live process", () => {
    const dir = tmpState();
    writeFileSync(lockPath(dir), JSON.stringify({ pid: 111, startedAt: "x", date: "2026-01-01" }));
    expect(writeShiftLock(dir, DATE, { pid: 222, kill: killWith("ESRCH") })).toBe(true);
    expect(readShiftLock(dir)?.pid).toBe(222);
    expect(writeShiftLock(dir, DATE, { pid: 222, kill: killWith(undefined) })).toBe(true); // our own
    expect(writeShiftLock(dir, DATE, { pid: 333, kill: killWith("EPERM") })).toBe(false);
    expect(readShiftLock(dir)?.pid).toBe(222);
    removeShiftLock(dir, 333); // not ours: left alone
    expect(readShiftLock(dir)?.pid).toBe(222);
  });

  it("a missing, corrupt or malformed lock reads as no lock", () => {
    const dir = tmpState();
    expect(readShiftLock(dir)).toBeUndefined();
    for (const text of ["{not json", "null", JSON.stringify({ pid: "1", startedAt: "x", date: "d" }), JSON.stringify({ pid: 1 })]) {
      writeFileSync(lockPath(dir), text);
      expect(readShiftLock(dir)).toBeUndefined();
      removeShiftLock(dir);
      expect(existsSync(lockPath(dir))).toBe(true);
    }
    expect(writeShiftLock(dir, DATE, { pid: 5 })).toBe(true);
  });

  it("a shift is running only with a lock whose pid is alive and whose night matches", () => {
    const dir = tmpState();
    expect(shiftIsRunning(dir, DATE)).toBe(false);
    writeShiftLock(dir, DATE, { pid: process.pid });
    expect(shiftIsRunning(dir, DATE)).toBe(true);
    expect(shiftIsRunning(dir, DATE, killWith("EPERM"))).toBe(true);
    expect(shiftIsRunning(dir, DATE, killWith("ESRCH"))).toBe(false);
    expect(shiftIsRunning(dir, "2026-12-22")).toBe(false);
  });
});

describe("the lock across the exit paths of a shift", () => {
  const web = () => fakeWeb({ issues: { "Atharva2026_fabric.js": [1, 2, 3, 4].map((n) => sonarIssue("Atharva2026_fabric.js", n, { component: `Atharva2026_fabric.js:src/f${n}.ts` })) } });
  const logger = (runsDir: string) => new RunLogger(runsDir, () => new Date(`${DATE}T22:00:00Z`));

  it("is written at the start, holds this process, and is gone after a circuit-breaker stop", async () => {
    const { config } = tmpConfig();
    const during: unknown[] = [];
    const summary = await runShift({
      noVerify: true,
      config: { ...config, circuitBreakerFailures: 2 },
      targets: [targets[0]!],
      rules,
      logger: logger(config.runsDir),
      date: DATE,
      fetch: web().fetch,
      git: fakeGit({ "-c": () => "1\t1\tsrc/f1.ts\n" }).git,
      worker: async (input) => {
        during.push(readShiftLock(config.stateDir));
        return input.key === "preflight" ? done("OK") : done("RESULT: could_not_fix — too hard");
      },
    });
    expect(summary.guardStop?.reason).toBe("circuit_breaker");
    expect(during[0]).toMatchObject({ pid: process.pid, date: DATE });
    expect(existsSync(lockPath(config.stateDir))).toBe(false);
    // the final report ran after the lock was gone: not interim
    expect(readFileSync(join(config.runsDir, `${DATE}-report.md`), "utf8")).not.toContain(INTERIM_NOTE);
  });

  it("is removed when the shift ends with an error", async () => {
    const { config } = tmpConfig();
    await expect(
      runShift({
        noVerify: true,
        config,
        targets: [targets[0]!],
        rules,
        logger: logger(config.runsDir),
        date: DATE,
        fetch: web().fetch,
        git: fakeGit({}).git,
        worker: async () => {
          throw new Error("worker exploded");
        },
      }),
    ).rejects.toThrow();
    expect(existsSync(lockPath(config.stateDir))).toBe(false);
    expect(readFileSync(join(config.runsDir, `${DATE}.jsonl`), "utf8")).toContain('"step":"shift_end"');
  });

  it("overwrites a stale lock at the next start", async () => {
    const { config } = tmpConfig();
    mkdirSync(config.stateDir, { recursive: true });
    writeFileSync(lockPath(config.stateDir), JSON.stringify({ pid: deadPid(), startedAt: "2026-12-20T00:00:00Z", date: "2026-12-20" }));
    const during: unknown[] = [];
    await runShift({
      noVerify: true,
      config: { ...config, circuitBreakerFailures: 2 },
      targets: [targets[0]!],
      rules,
      logger: logger(config.runsDir),
      date: DATE,
      fetch: web().fetch,
      git: fakeGit({ "-c": () => "1\t1\tsrc/f1.ts\n" }).git,
      worker: async (input) => {
        during.push(readShiftLock(config.stateDir));
        return input.key === "preflight" ? done("OK") : done("RESULT: could_not_fix — too hard");
      },
    });
    expect(during[0]).toMatchObject({ pid: process.pid, date: DATE });
    expect(existsSync(lockPath(config.stateDir))).toBe(false);
  });

  it("leaves the lock of another live process alone and says so", async () => {
    const { config } = tmpConfig();
    mkdirSync(config.stateDir, { recursive: true });
    const other = { pid: process.ppid, startedAt: "2026-12-21T00:00:00.000Z", date: DATE };
    writeFileSync(lockPath(config.stateDir), JSON.stringify(other));
    await runShift({ config, targets: [targets[0]!], rules, logger: logger(config.runsDir), date: DATE, fetch: fakeWeb({ issues: { "Atharva2026_fabric.js": [] } }).fetch, git: fakeGit({}).git, worker: async () => done("OK"), noVerify: true });
    expect(readShiftLock(config.stateDir)).toEqual(other);
    expect(readFileSync(join(config.runsDir, `${DATE}.jsonl`), "utf8")).toContain('"step":"shift_lock","outcome":"held"');
  });

  it("a lock that cannot be written or removed is logged and does not fail the shift", async () => {
    const { config } = tmpConfig();
    mkdirSync(lockPath(config.stateDir), { recursive: true }); // a directory where the lock file goes
    await runShift({ config, targets: [targets[0]!], rules, logger: logger(config.runsDir), date: DATE, fetch: fakeWeb({ issues: { "Atharva2026_fabric.js": [] } }).fetch, git: fakeGit({}).git, worker: async () => done("OK"), noVerify: true });
    expect(readFileSync(join(config.runsDir, `${DATE}.jsonl`), "utf8")).toContain('"step":"shift_lock","outcome":"error"');
  });

  it("a dry run writes no lock", async () => {
    const { config } = tmpConfig();
    await runShift({ config, targets: [targets[0]!], rules, logger: logger(config.runsDir), date: DATE, fetch: fakeWeb({ issues: {} }).fetch, dryRun: true });
    expect(existsSync(lockPath(config.stateDir))).toBe(false);
  });

  it("is removed on a signal, before the end is logged and the final report is written", async () => {
    const dir = tmpState();
    const runsDir = join(dir, "runs");
    const log = new RunLogger(runsDir, () => new Date(`${DATE}T02:00:00Z`));
    log.log({ agent: "shift", target: "-", step: "shift_start", outcome: "start", detail: `date=${DATE}` });
    writeShiftLock(dir, DATE);
    const handlers = new Map<string, () => void>();
    const exits: number[] = [];
    const proc: SignalProcess = { once: (s, h) => void handlers.set(s, h), off: () => undefined, exit: (c) => void exits.push(c) };
    const seen: boolean[] = [];
    installSignalReporter({ proc, logger: log, control: {}, unlock: () => removeShiftLock(dir), report: async () => void seen.push(existsSync(lockPath(dir))) });
    handlers.get("SIGTERM")!();
    for (let i = 0; i < 200 && exits.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(exits).toEqual([143]);
    expect(seen).toEqual([false]);
    expect(existsSync(lockPath(dir))).toBe(false);
  });

  it("a lock that cannot be removed on a signal does not stop the exit", async () => {
    const log = new RunLogger(join(tmpState(), "runs"), () => new Date(`${DATE}T02:00:00Z`));
    const handlers = new Map<string, () => void>();
    const exits: number[] = [];
    const proc: SignalProcess = { once: (s, h) => void handlers.set(s, h), off: () => undefined, exit: (c) => void exits.push(c) };
    installSignalReporter({
      proc,
      logger: log,
      control: {},
      unlock: () => {
        throw new Error("EACCES");
      },
      report: async () => undefined,
    });
    handlers.get("SIGINT")!();
    for (let i = 0; i < 200 && exits.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(exits).toEqual([130]);
  });
});

describe("the interim report of a running shift", () => {
  const running = () => {
    const n = cleanNight();
    n.records.pop(); // no shift_end: the log ends at the sonar_open_issues line
    return n;
  };

  it("is not a crash: nothing under What went wrong, no 'process died', a neutral timeline event at the last log time", () => {
    const n = running();
    const data = computeReport({ date: DATE, ...n, running: true });
    expect(data.interim).toBe(true);
    expect(data.wrong).toEqual([]);
    expect(data.timeline.map((e) => e.label)).not.toContain("process died");
    expect(data.timeline.at(-1)).toEqual({ time: data.lastTime, kind: "target", label: "still running (interim report)" });
    const md = renderMarkdown(data, SKIPPED);
    expect(md).toContain(INTERIM_NOTE);
    expect(md).not.toContain("start without an end");
    expect(md.indexOf(INTERIM_NOTE)).toBeLessThan(md.indexOf("## What went wrong"));
    expect(renderHtml(data, SKIPPED)).toContain(INTERIM_NOTE);
    expect(buildMessage(data, "x")).toMatch(/^Interim report: night shift 2026-12-21 is still running\./);
  });

  it("keeps today's wording when the shift is not running", () => {
    for (const flag of [false, undefined]) {
      const data = computeReport({ date: DATE, ...running(), ...(flag === undefined ? {} : { running: flag }) });
      expect(data.interim).toBe(false);
      expect(data.wrong.map((s) => s.title)).toEqual(["Crashes and resumes"]);
      expect(data.wrong[0]!.items[0]).toContain("the log has a start without an end: the shift is still running, or it was killed and not restarted");
      expect(data.timeline.some((e) => e.label === "process died")).toBe(true);
      expect(data.timeline.some((e) => e.label.includes("interim"))).toBe(false);
      const md = renderMarkdown(data, SKIPPED);
      expect(md).not.toContain(INTERIM_NOTE);
      expect(buildMessage(data, "x")).toMatch(/^Clocking out\./);
    }
  });

  it("a finished night is never interim, even when a lock says the shift is running", () => {
    const data = computeReport({ date: DATE, ...cleanNight(), running: true });
    expect(data.interim).toBe(false);
    expect(data.timeline.some((e) => e.label.includes("interim"))).toBe(false);
  });

  it("a mid-log crash followed by a resume reads as before, running or not", () => {
    const night = failureNight();
    const before = computeReport({ date: DATE, ...night });
    const live = computeReport({ date: DATE, ...night, running: true });
    expect(live).toEqual(before);
    expect(live.wrong.find((s) => s.title === "Crashes and resumes")?.items).toEqual([expect.stringContaining("the process died; resumed at 01:20")]);
    expect(live.interim).toBe(false);
  });

  it("a crash followed by a resume while the shift is still running: the old crash stays, the live tail is interim", () => {
    const night = failureNight();
    const records = night.records.filter((r) => r.step !== "shift_end");
    const data = computeReport({ date: DATE, records, ledger: night.ledger, running: true });
    expect(data.interim).toBe(true);
    expect(data.wrong.find((s) => s.title === "Crashes and resumes")?.items).toHaveLength(1);
    expect(data.timeline.filter((e) => e.label === "process died")).toHaveLength(1);
  });

  it("an empty log is not interim", () => {
    expect(computeReport({ date: DATE, records: [line(0, "fixer", "x", "ok")], ledger: [], running: true }).interim).toBe(false);
  });

  it("the report command checks the lock: live pid and same night is interim, a dead pid or another night is not", async () => {
    const n = writeNight(running());
    const run = async (kill: KillFn, date = DATE) => {
      await runCli(["report", "--date", date, "--no-discord"], { cwd: n.dir, env: {}, io: { out: () => undefined, err: () => undefined }, kill });
      return readFileSync(join(n.runsDir, `${date}-report.md`), "utf8");
    };
    writeFileSync(lockPath(n.stateDir), JSON.stringify({ pid: 4242, startedAt: "2026-12-21T01:00:00Z", date: DATE }));
    expect(await run(killWith(undefined))).toContain(INTERIM_NOTE);
    expect(await run(killWith("EPERM"))).toContain(INTERIM_NOTE);
    const dead = await run(killWith("ESRCH"));
    expect(dead).not.toContain(INTERIM_NOTE);
    expect(dead).toContain("the log has a start without an end");
    writeFileSync(lockPath(n.stateDir), JSON.stringify({ pid: 4242, startedAt: "2026-12-21T01:00:00Z", date: "2026-12-20" }));
    expect(await run(killWith(undefined))).not.toContain(INTERIM_NOTE);
  });

  it("writeReport passes the running flag through", async () => {
    const n = writeNight(running());
    const result = await writeReport({ date: DATE, runsDir: n.runsDir, stateDir: n.stateDir, running: true, discord: false });
    expect(result.data.interim).toBe(true);
    expect((await writeReport({ date: DATE, runsDir: n.runsDir, stateDir: n.stateDir, discord: false })).data.interim).toBe(false);
  });
});
