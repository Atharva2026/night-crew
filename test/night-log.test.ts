import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { RunLogger, type LogRecord } from "../src/log/run-logger.js";
import { loadPrevious } from "../src/report/compare.js";
import { computeReport } from "../src/report/compute.js";
import { loadNight, selectNight } from "../src/report/load.js";
import { writeReport } from "../src/report/reporter.js";
import { FIXED, done } from "./fixer-helpers.js";
import { fakeGit } from "./git-helpers.js";
import { ROOT, fakeWeb } from "./helpers.js";
import { fakeClock } from "./night-helpers.js";
import { line } from "./report-fixtures.js";

const FABRIC = "Atharva2026_fabric.js";
const TRANSFORM = "Atharva2026_transform";
const NIGHT = "2026-12-23";
const LAST = "2026-12-22";
const HOUR = 3_600_000;

const rec = (time: string, agent: string, step: string, outcome: string, detail?: string): LogRecord => ({
  time,
  agent,
  target: "-",
  issueKeys: [],
  step,
  outcome,
  durationMs: 0,
  cost: 0,
  ...(detail === undefined ? {} : { detail }),
});
const start = (time: string, date: string): LogRecord => rec(time, "shift", "shift_start", "start", `date=${date} run=${date}`);
const jsonl = (records: LogRecord[]): string => `${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

/** Run #1: the night 2026-12-22, ended at 09:52Z, its log and snapshot committed. */
function lastNight(dir: string): { path: string; bytes: string } {
  const runs = join(dir, "runs");
  mkdirSync(runs, { recursive: true });
  const path = join(runs, `${LAST}.jsonl`);
  writeFileSync(path, jsonl([start("2026-12-21T22:00:00.000Z", LAST), rec("2026-12-22T09:52:00.000Z", "shift", "shift_end", "ok")]));
  const snapshot = { date: LAST, counts: { Fixed: 3 }, cost: 4.5, playbook: { rules: [], files: [] } };
  writeFileSync(join(runs, `${LAST}-snapshot.json`), JSON.stringify(snapshot));
  return { path, bytes: readFileSync(path, "utf8") };
}

function cli(dir: string, clock: ReturnType<typeof fakeClock>) {
  const web = fakeWeb({ issues: { [FABRIC]: [], [TRANSFORM]: [] } });
  const git = fakeGit();
  const err: string[] = [];
  return (argv: string[]) =>
    runCli(argv, {
      cwd: dir,
      env: { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json"), PLAYBOOK_FILE: join(dir, "playbook.memory.json") },
      io: { out: () => undefined, err: (l) => err.push(l) },
      fetch: web.fetch,
      now: clock.date,
      shift: { now: clock.now, sleep: clock.sleep, git: git.git, worker: async (input) => (input.key === "preflight" ? done("OK") : FIXED) },
    }).then((code) => ({ code, err }));
}

const readRecords = (path: string): LogRecord[] =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as LogRecord);

describe("a night is named by its date, not by the clock", () => {
  it("RunLogger with a night date writes every line to that night's files, past midnight too", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-nightlog-"));
    const clock = fakeClock("2026-12-22T16:00:00Z");
    const logger = new RunLogger(dir, clock.date, NIGHT);
    logger.log({ agent: "shift", target: "-", step: "a", outcome: "ok" });
    clock.advance(9 * HOUR);
    const late = logger.log({ agent: "shift", target: "-", step: "b", outcome: "ok" });
    expect(late.time).toBe("2026-12-23T01:00:00.000Z"); // the record keeps the real time
    expect(readdirSync(dir).sort()).toEqual([`${NIGHT}.jsonl`, `${NIGHT}.log`]);
    expect(readRecords(join(dir, `${NIGHT}.jsonl`)).map((r) => r.time)).toEqual(["2026-12-22T16:00:00.000Z", "2026-12-23T01:00:00.000Z"]);
    expect(readFileSync(join(dir, `${NIGHT}.log`), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("RunLogger without a night date still names its files by the clock", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-nightlog-"));
    const clock = fakeClock("2026-12-22T23:59:00Z");
    const logger = new RunLogger(dir, clock.date);
    logger.log({ agent: "x", target: "-", step: "a", outcome: "ok" });
    clock.advance(2 * 60_000);
    logger.log({ agent: "x", target: "-", step: "b", outcome: "ok" });
    expect(readdirSync(dir).sort()).toEqual(["2026-12-22.jsonl", "2026-12-22.log", "2026-12-23.jsonl", "2026-12-23.log"]);
  });

  it("a night dated tomorrow, started this evening, keeps its own files, guard, report and comparison", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-nightlog-"));
    const before = lastNight(dir);
    // Run #1's guard: an old clock and nearly all the budget spent. The new night must not read it.
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state", `guard-${LAST}.json`), JSON.stringify({ startedAt: "2026-12-21T22:00:00.000Z", cost: 14.9, consecutiveFailures: 0, recent: [] }));
    const clock = fakeClock("2026-12-22T16:00:00Z");
    const { code, err } = await cli(dir, clock)(["shift", "--date", NIGHT, "--max-hours", "9", "--no-verify"]);
    expect(err).toEqual([]);
    expect(code).toBe(0);

    expect(readFileSync(before.path, "utf8")).toBe(before.bytes);
    expect(readdirSync(join(dir, "runs")).filter((f) => f.endsWith(".jsonl") || f.endsWith(".log")).sort()).toEqual([`${LAST}.jsonl`, `${NIGHT}.jsonl`, `${NIGHT}.log`]);
    const records = readRecords(join(dir, "runs", `${NIGHT}.jsonl`));
    expect(records[0]).toMatchObject({ step: "shift_start", detail: `date=${NIGHT} run=${NIGHT}` });
    expect(records[0]!.time).toBe("2026-12-22T16:00:00.000Z");
    expect(records.some((r) => r.time >= "2026-12-23T00:00:00.000Z")).toBe(true); // it ran past midnight UTC, in the same file
    expect(records.filter((r) => r.step === "shift_end").at(-1)).toMatchObject({ outcome: "stopped", detail: "wall_clock" }); // the budget was not Run #1's

    const guard = JSON.parse(readFileSync(join(dir, "state", `guard-${NIGHT}.json`), "utf8")) as { startedAt: string; cost: number };
    expect(guard).toMatchObject({ startedAt: "2026-12-22T16:00:00.000Z", cost: 0 });
    expect(existsSync(join(dir, "state", `health-${NIGHT}.json`))).toBe(true);

    // The report of the night covers its first record to its last, and compares with 2026-12-22.
    const loaded = loadNight(join(dir, "runs"), NIGHT);
    expect(loaded.records.map((r) => r.time)).toEqual(records.map((r) => r.time));
    const data = computeReport({ date: NIGHT, records: loaded.records, ledger: [] });
    expect(data.firstTime).toBe(records[0]!.time);
    expect(data.lastTime).toBe(records.at(-1)!.time);
    expect(data.durationMs).toBe(Date.parse(records.at(-1)!.time) - Date.parse(records[0]!.time));
    expect(loadPrevious(join(dir, "runs"), NIGHT)?.date).toBe(LAST);
    const report = await writeReport({ date: NIGHT, runsDir: join(dir, "runs"), stateDir: join(dir, "state"), discord: false });
    expect(report.comparison.previous).toBe(LAST);
    // Run #1 still reads as its own night: nothing of Run #2 is in it.
    expect(loadNight(join(dir, "runs"), LAST).records.map((r) => r.step)).toEqual(["shift_start", "shift_end"]);
  });

  it("a restart without --date after midnight UTC continues the night's own files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-nightlog-"));
    const before = lastNight(dir);
    const runs = join(dir, "runs");
    const state = join(dir, "state");
    mkdirSync(state, { recursive: true });
    const first = [start("2026-12-22T16:00:00.000Z", NIGHT), rec("2026-12-22T16:05:00.000Z", "shift", "night_sleep", "sleeping")];
    writeFileSync(join(runs, `${NIGHT}.jsonl`), jsonl(first));
    writeFileSync(join(state, `guard-${NIGHT}.json`), JSON.stringify({ startedAt: "2026-12-22T16:00:00.000Z", cost: 1, consecutiveFailures: 0, recent: [] }));
    writeFileSync(
      join(state, `night-${NIGHT}.json`),
      JSON.stringify({ date: NIGHT, startedAt: "2026-12-22T16:00:00.000Z", status: "running", restarts: 0, rounds: 1, completedPasses: 0, passes: {} }),
    );
    const clock = fakeClock("2026-12-24T00:30:00Z"); // 32.5 hours into a 40 hour night, on the clock's day 2026-12-24
    const { code, err } = await cli(dir, clock)(["shift", "--max-hours", "40", "--no-verify"]);
    expect(err).toEqual([]);
    expect(code).toBe(0);

    expect(readdirSync(runs).filter((f) => f.endsWith(".jsonl")).sort()).toEqual([`${LAST}.jsonl`, `${NIGHT}.jsonl`]);
    expect(readFileSync(before.path, "utf8")).toBe(before.bytes);
    const records = readRecords(join(runs, `${NIGHT}.jsonl`));
    expect(records.slice(0, 2)).toEqual(first);
    expect(records.find((r) => r.step === "shift_resumed")?.time).toBe("2026-12-24T00:30:00.000Z");
    expect(records.at(-1)!.time >= "2026-12-24T00:30:00.000Z").toBe(true);
    expect(loadNight(runs, NIGHT).records).toHaveLength(records.length);
    expect(readFileSync(join(runs, `${NIGHT}-report.md`), "utf8")).toContain(NIGHT);
  });

  it("`report` without --date reports the running night, with its own logger file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-nightlog-"));
    const runs = join(dir, "runs");
    const state = join(dir, "state");
    mkdirSync(state, { recursive: true });
    mkdirSync(runs, { recursive: true });
    writeFileSync(join(runs, `${NIGHT}.jsonl`), jsonl([start("2026-12-22T16:00:00.000Z", NIGHT), rec("2026-12-22T16:05:00.000Z", "shift", "night_sleep", "sleeping")]));
    writeFileSync(
      join(state, `night-${NIGHT}.json`),
      JSON.stringify({ date: NIGHT, startedAt: "2026-12-22T16:00:00.000Z", status: "running", restarts: 0, rounds: 1, completedPasses: 0, passes: {} }),
    );
    const clock = fakeClock("2026-12-23T03:00:00Z");
    const { code } = await cli(dir, clock)(["report", "--no-discord"]);
    expect(code).toBe(0);
    expect(existsSync(join(runs, `${NIGHT}-report.md`))).toBe(true);
    expect(readdirSync(runs).filter((f) => f.endsWith(".jsonl"))).toEqual([`${NIGHT}.jsonl`]);
  });
});

describe("loading a night from the logs", () => {
  const dirWith = (files: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), "nc-nightlog-"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  };

  it("still reads an older night that the clock split over two files, and not the next night in the second file", () => {
    const night = [start("2026-12-20T22:00:00.000Z", "2026-12-20"), rec("2026-12-20T23:50:00.000Z", "fixer", "tirion_run", "ok")];
    const rest = [rec("2026-12-21T00:10:00.000Z", "fixer", "tirion_run", "ok"), rec("2026-12-21T02:00:00.000Z", "shift", "shift_end", "ok"), rec("2026-12-21T02:00:05.000Z", "reporter", "report_written", "ok")];
    const next = [start("2026-12-21T22:00:00.000Z", "2026-12-21"), rec("2026-12-21T22:05:00.000Z", "fixer", "tirion_run", "ok")];
    const dir = dirWith({ "2026-12-20.jsonl": jsonl(night), "2026-12-21.jsonl": jsonl([...rest, ...next]) });
    expect(loadNight(dir, "2026-12-20").records.map((r) => r.time)).toEqual([...night, ...rest].map((r) => r.time));
    expect(loadNight(dir, "2026-12-21").records.map((r) => r.time)).toEqual(next.map((r) => r.time));
  });

  it("a night that was cut off without an end takes the whole next file up to another night's start", () => {
    const today = [start("2026-12-20T22:00:00.000Z", "2026-12-20")];
    const tomorrow = [rec("2026-12-21T00:10:00.000Z", "fixer", "tirion_run", "ok"), start("2026-12-21T08:00:00.000Z", "2026-12-21")];
    expect(selectNight(today, tomorrow, "2026-12-20")).toHaveLength(2);
  });

  it("a restart of an ended night that ran into the next file is read through", () => {
    const today = [start("2026-12-20T22:00:00.000Z", "2026-12-20"), rec("2026-12-20T23:00:00.000Z", "shift", "shift_end", "stopped")];
    const tomorrow = [rec("2026-12-21T00:30:00.000Z", "reporter", "report_written", "ok"), start("2026-12-21T00:40:00.000Z", "2026-12-20"), rec("2026-12-21T01:00:00.000Z", "shift", "shift_end", "ok")];
    expect(selectNight(today, tomorrow, "2026-12-20")).toHaveLength(5);
  });

  it("another night's file is not this night's, and its torn lines are not counted", () => {
    const run1 = [start("2026-12-21T22:00:00.000Z", LAST), rec("2026-12-22T09:52:00.000Z", "shift", "shift_end", "ok")];
    const run2 = [start("2026-12-22T16:00:00.000Z", NIGHT), rec("2026-12-23T01:00:00.000Z", "fixer", "tirion_run", "ok"), rec("2026-12-23T02:00:00.000Z", "shift", "shift_end", "ok")];
    const dir = dirWith({ [`${LAST}.jsonl`]: jsonl(run1), [`${NIGHT}.jsonl`]: `${jsonl(run2)}{"torn":`, "2026-12-24.jsonl": jsonl([rec("2026-12-23T23:00:00.000Z", "shift", "x", "ok")]) });
    expect(loadNight(dir, LAST)).toEqual({ records: run1, unreadable: 0 });
    const own = loadNight(dir, NIGHT);
    expect(own.records.map((r) => r.time)).toEqual(run2.map((r) => r.time));
    expect(own.unreadable).toBe(1);
  });

  it("a log without start markers is read whole", () => {
    const records = [line(0, "fixer", "tirion_run", "ok")];
    expect(selectNight(records, [], "2026-12-21")).toEqual(records);
  });
});
