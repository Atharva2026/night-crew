import { describe, expect, it } from "vitest";
import type { LogRecord } from "../src/log/run-logger.js";
import { computeReport } from "../src/report/compute.js";
import { MAX_NODES, buildGraph, layoutGraph, type GraphNode } from "../src/report/graph.js";
import { classify, recordIsProblem } from "../src/report/milestones.js";
import { DATE, TARGET, cleanNight, failureNight, line } from "./report-fixtures.js";

const OTHER = "Atharva2026/transform";
const start = (minute: number) => line(minute, "shift", "shift_start", "start", [], { detail: `date=${DATE}` });
const end = (minute: number, outcome = "ok", detail?: string) => line(minute, "shift", "shift_end", outcome, [], detail === undefined ? {} : { detail });
const committed = (minute: number, key: string, target = TARGET) => line(minute, "fixer", "committed", "ok", [key], { detail: "abc on x" }, target);
const pr = (minute: number, key: string, target = TARGET) => line(minute, "verifier", "group_final", "pr_open", [key], {}, target);
const visit = (minute: number, step: "target_start" | "target_end", target: string, outcome = step === "target_start" ? "start" : "drained") => line(minute, "shift", step, outcome, [], {}, target);
const kinds = (nodes: readonly GraphNode[]) => nodes.map((n) => n.kind);

describe("a circuit breaker that only pauses the night", () => {
  const paused = [start(0), line(1, "guard", "circuit_breaker", "cooling_down", [], { detail: "trip 1 of 3: 5 failures in a row" }, "-"), line(16, "guard", "circuit_breaker", "half_open", [], { detail: "cool-down over" }, "-"), pr(17, "a"), line(18, "guard", "circuit_breaker", "closed", [], { detail: "closed again" }, "-"), end(19)];

  it("is a wait node on the shift lane, not a stop", () => {
    const g = buildGraph(paused);
    expect(kinds(g.nodes)).toEqual(["start", "wait", "pr", "end"]);
    expect(g.nodes[1]!.label).toBe("circuit breaker paused the shift: trip 1 of 3: 5 failures in a row");
  });

  it("is listed under what went wrong as a pause and never as an early stop", () => {
    const data = computeReport({ date: DATE, records: paused, ledger: [] });
    expect(data.stops).toEqual([]);
    expect(data.wrong.find((w) => w.title === "The circuit breaker paused the run")?.items).toHaveLength(1);
    expect(data.wrong.some((w) => w.title === "The run stopped early")).toBe(false);
    expect(data.timeline.filter((e) => e.kind === "stop")).toEqual([]);
  });
});

describe("merging consecutive similar events", () => {
  it("merges fixes into one node with a count and a time range, and keeps a rejection between them apart", () => {
    const records = [start(0), committed(1, "a"), committed(2, "b"), committed(3, "c"), line(4, "verifier", "tests", "failed", ["c"], { detail: "npm test: exit 1" }), committed(5, "d"), end(6)];
    const g = buildGraph(records);
    expect(g.nodes.map((n) => [n.kind, n.count])).toEqual([["start", 1], ["fix", 3], ["reject", 1], ["fix", 1], ["end", 1]]);
    expect(g.nodes[1]).toMatchObject({ label: "3 fixes committed", from: records[1]!.time, to: records[3]!.time, first: 1, records: [1, 2, 3] });
    expect(g.nodes[3]!.label).toBe("fix committed");
  });

  it("never hides a stop, crash, rejection, retry, give-up or timeout inside a success node", () => {
    const records = [
      start(0),
      pr(1, "a"),
      pr(2, "b"),
      line(3, "verifier", "sonar_wait", "timeout", ["c"], { durationMs: 1 }),
      line(4, "verifier", "sonar_wait", "timeout", ["d"]),
      line(5, "verifier", "retry", "requested", ["e"], { detail: "retry 1 of 2" }),
      line(6, "verifier", "group_final", "gave_up", ["e"], { detail: "gate ERROR" }),
      pr(7, "f"),
      line(8, "guard", "circuit_breaker", "stopped", [], { detail: "5 failures" }, "-"),
      end(9, "stopped", "circuit_breaker"),
    ];
    const g = buildGraph(records);
    expect(g.nodes.map((n) => n.label)).toEqual(["shift started (date=2026-12-21)", "2 PRs passed the gate", "2 SonarQube timeouts", "retry requested: retry 1 of 2", "gave up: gate ERROR", "PR passed the gate", "circuit breaker tripped: 5 failures", "shift ended: stopped (circuit_breaker)"]);
    expect(kinds(g.nodes)).toEqual(["start", "pr", "timeout", "retry", "giveup", "pr", "stop", "stop"]);
  });

  it("widens the merging when a long night has more than the maximum of nodes, without merging problems into successes", () => {
    const records: LogRecord[] = [start(0)];
    for (let i = 0; i < 90; i++) {
      records.push(committed(1 + i * 3, `f${i}`), pr(2 + i * 3, `p${i}`));
      if (i % 9 === 0) records.push(line(3 + i * 3, "verifier", "tests", "failed", [`f${i}`], { detail: `failure ${i}` }));
    }
    records.push(end(400));
    const g = buildGraph(records);
    expect(g.nodes.length).toBeLessThanOrEqual(MAX_NODES);
    expect(g.nodes.length).toBeGreaterThan(5);
    const failed = g.nodes.filter((n) => n.kind === "reject").reduce((sum, n) => sum + n.count, 0);
    expect(failed).toBe(10);
    expect(g.nodes.filter((n) => n.kind === "fix").reduce((sum, n) => sum + n.count, 0)).toBe(90);
    expect(g.nodes.filter((n) => n.kind === "pr").reduce((sum, n) => sum + n.count, 0)).toBe(90);
    for (const n of g.nodes) expect(n.records.length).toBe(n.count);
  });

  it("keeps all the records of a long fixture night in some node or in the log, about 20 to 60 nodes for 1200 records", () => {
    const records: LogRecord[] = [start(0)];
    for (let round = 0; round < 40; round++) {
      records.push(visit(round * 20 + 1, "target_start", round % 2 === 0 ? TARGET : OTHER));
      for (let i = 0; i < 26; i++) records.push(line(round * 20 + 2, "fixer", i % 2 === 0 ? "checkout_fetch" : "install", "ok", [`k${round}-${i}`], {}, round % 2 === 0 ? TARGET : OTHER));
      records.push(committed(round * 20 + 3, `c${round}`, round % 2 === 0 ? TARGET : OTHER), pr(round * 20 + 4, `p${round}`, round % 2 === 0 ? TARGET : OTHER));
      if (round % 7 === 3) records.push(line(round * 20 + 5, "verifier", "tests", "failed", [`c${round}`], { detail: "npm test" }, TARGET));
      records.push(visit(round * 20 + 6, "target_end", round % 2 === 0 ? TARGET : OTHER));
      records.push(line(round * 20 + 7, "shift", "night_sleep", "sleeping", [], { durationMs: 60_000 }, "-"));
    }
    records.push(end(900));
    expect(records.length).toBeGreaterThan(1200);
    const g = buildGraph(records);
    expect(g.nodes.length).toBeGreaterThanOrEqual(8);
    expect(g.nodes.length).toBeLessThanOrEqual(60);
  });
});

describe("gaps and the shift's own lane", () => {
  it("labels the time the shift was not running: a stop and a resume, and a crash and a resume", () => {
    const records = [start(0), committed(1, "a"), end(10, "stopped", "wall_clock"), start(86), committed(87, "b"), start(100), end(110)];
    const g = buildGraph(records);
    expect(g.nodes.map((n) => n.kind)).toEqual(["start", "fix", "stop", "resume", "fix", "crash", "resume", "end"]);
    expect(g.nodes[3]!.gapBefore).toEqual({ kind: "stopped", ms: 76 * 60_000 });
    expect(g.nodes[5]).toMatchObject({ kind: "crash", first: 4, records: [] });
    expect(g.nodes[6]!.gapBefore).toEqual({ kind: "died", ms: 13 * 60_000 });
    const rows = layoutGraph(g);
    const gaps = rows.filter((r) => r.type === "gap");
    expect(gaps.map((r) => r.label)).toEqual(["stopped 1h 16m", "not running 13m 00s"]);
    expect(gaps[0]!.cells[0]).toMatchObject({ line: "full", style: "dashed" });
  });

  it("labels polling time as idle, not as work", () => {
    const records = [start(0), line(1, "shift", "night_sleep", "sleeping", [], { durationMs: 1_800_000 }), line(31, "shift", "night_wake", "ok"), line(31, "shift", "night_sleep", "sleeping", [], { durationMs: 1_800_000 }), committed(62, "a"), end(63)];
    const g = buildGraph(records);
    expect(g.nodes[1]).toMatchObject({ kind: "idle", label: "2 idle waits", idleMs: 3_600_000 });
    const rows = layoutGraph(g);
    const idle = rows.find((r) => r.type === "gap");
    expect(idle).toMatchObject({ kind: "idle", label: "idle 1h 00m" });
    expect(idle!.cells[0]!.style).toBe("dotted");
  });

  it("a trailing start without an end is a crash, or a neutral note while the shift runs", () => {
    const records = [start(0), committed(1, "a")];
    expect(kinds(buildGraph(records).nodes)).toEqual(["start", "fix", "crash"]);
    const live = buildGraph(records, { interim: true });
    expect(live.nodes.at(-1)).toMatchObject({ kind: "info", label: "still running (interim report)" });
  });

  it("one record or none", () => {
    expect(buildGraph([])).toEqual({ lanes: ["-"], nodes: [], recordCount: 0 });
    expect(layoutGraph(buildGraph([]))).toEqual([]);
    const one = buildGraph([line(0, "fixer", "checkout_fetch", "ok", ["a"])]);
    expect(one.nodes).toHaveLength(1);
    expect(one.nodes[0]).toMatchObject({ kind: "info", first: 0, records: [0] });
    expect(layoutGraph(one)).toHaveLength(1);
    const only = buildGraph([start(0)], { interim: false });
    expect(only.nodes.map((n) => n.kind)).toEqual(["start", "crash"]);
  });
});

describe("lanes", () => {
  const records = [
    start(0),
    visit(1, "target_start", TARGET),
    committed(2, "a"),
    visit(3, "target_start", OTHER),
    committed(4, "b", OTHER),
    pr(5, "b", OTHER),
    visit(6, "target_end", OTHER),
    pr(7, "a"),
    visit(8, "target_end", TARGET),
    end(9),
  ];
  const g = buildGraph(records);

  it("gives each target its own lane, in order of first work", () => {
    expect(g.lanes).toEqual(["-", TARGET, OTHER]);
    expect(g.nodes.map((n) => [n.kind, n.lane])).toEqual([["start", 0], ["fix", 1], ["fix", 2], ["pr", 2], ["pr", 1], ["end", 0]]);
    expect(g.nodes.filter((n) => n.join).map((n) => n.lane)).toEqual([2, 1]);
  });

  it("branches off the shift lane, runs beside it and joins it again", () => {
    const rows = layoutGraph(g);
    const cells = rows.map((r) => r.cells.map((c) => `${c.line[0]}${c.bar[0]}${c.node ? "*" : ""}`));
    expect(rows).toHaveLength(6);
    // the first fix opens lane 1: a line going down and a connector to the shift lane
    expect(rows[1]!.cells[1]).toMatchObject({ line: "bottom", bar: "left", node: true });
    expect(rows[1]!.cells[0]!.bar).toBe("right");
    // lane 2 opens beside lane 1, which passes through, and the connector crosses it
    expect(rows[2]!.cells[1]).toMatchObject({ line: "full", bar: "full" });
    expect(rows[2]!.cells[2]).toMatchObject({ line: "bottom", bar: "left", node: true });
    // lane 2 joins after its last node, lane 1 goes on
    expect(rows[3]!.cells[2]).toMatchObject({ line: "top", bar: "left", node: true });
    expect(rows[4]!.cells[1]).toMatchObject({ line: "top", node: true });
    expect(rows[4]!.cells[2]!.line).toBe("none");
    expect(cells[5]![0]).toContain("*");
    expect(rows[0]!.cells[0]!.line).toBe("bottom");
    expect(rows[5]!.cells[0]!.line).toBe("top");
  });

  it("joins every open lane when the shift stops", () => {
    const stopped = buildGraph([start(0), committed(1, "a"), line(2, "guard", "budget_stop", "stopped", [], { detail: "$5" }, "-"), end(3, "stopped", "budget")]);
    const rows = layoutGraph(stopped);
    expect(stopped.nodes.map((n) => n.kind)).toEqual(["start", "fix", "stop", "stop"]);
    expect(rows[2]!.cells[1]).toMatchObject({ line: "top", bar: "left" });
    expect(rows[3]!.cells[1]!.line).toBe("none");
  });

  it("a lane that is not closed by a visit end opens again at its next node", () => {
    const again = buildGraph([start(0), committed(1, "a"), line(2, "guard", "budget_stop", "stopped", [], {}, "-"), committed(3, "b")]);
    const rows = layoutGraph(again);
    expect(rows[3]!.cells[1]).toMatchObject({ line: "bottom", bar: "left" });
  });
});

describe("what a night's graph says", () => {
  it("the failure night: stops, crash, resume, retries and give-ups are all nodes", () => {
    const g = buildGraph(failureNight().records);
    const k = new Set(kinds(g.nodes));
    for (const kind of ["start", "crash", "resume", "stop", "giveup", "retry", "reject", "wait", "switch", "timeout", "pr", "fix", "skip"]) expect(k.has(kind as GraphNode["kind"])).toBe(true);
    expect(g.nodes.length).toBeLessThanOrEqual(MAX_NODES);
    const ids = g.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const n of g.nodes) expect(n.first).toBeGreaterThanOrEqual(0);
  });

  it("the clean night is a start, one fix, one PR and an end", () => {
    const g = buildGraph(cleanNight().records);
    expect(g.nodes.map((n) => n.label)).toEqual(["shift started (date=2026-12-21 run=2026-12-21)", "fix committed", "PR passed the gate", "shift ended"]);
  });
});

describe("classifying records", () => {
  it("leaves routine steps and the reporter out", () => {
    expect(classify(line(0, "fixer", "install", "ok", ["a"]))).toBeUndefined();
    expect(classify(line(0, "reporter", "report_written", "ok", [], {}, "-"))).toBeUndefined();
    expect(classify(line(0, "shift", "shift_start", "start"))).toBeUndefined();
    expect(classify(line(0, "shift", "round", "idle", [], {}, "-"))).toBeUndefined();
  });

  it("names unusual outcomes of a group's end and of a visit", () => {
    expect(classify(line(0, "verifier", "group_final", "weird", ["a"]))).toMatchObject({ kind: "skip", one: "weird" });
    expect(classify(line(0, "shift", "target_end", "pass_failed", [], {}, TARGET))).toMatchObject({ kind: "reject", key: "visit_pass_failed" });
    expect(classify(line(0, "shift", "target_start", "skipped_unhealthy", [], {}, TARGET))).toMatchObject({ kind: "skip" });
    expect(classify(line(0, "shift", "pass_scout", "failed", [], { detail: "boom" }, TARGET))).toMatchObject({ kind: "reject", one: "pass scout failed: boom" });
    expect(classify(line(0, "shift", "round", "error", [], { detail: "x" }, TARGET))).toMatchObject({ kind: "reject" });
  });

  it("marks the records of the problems-only filter", () => {
    expect(recordIsProblem(line(0, "verifier", "tests", "failed", ["a"]))).toBe(true);
    expect(recordIsProblem(line(0, "fixer", "tirion_run", "waiting_for_model", ["a"]))).toBe(true);
    expect(recordIsProblem(line(0, "shift", "shift_end", "stopped"))).toBe(true);
    expect(recordIsProblem(line(0, "shift", "shift_end", "ok"))).toBe(false);
    expect(recordIsProblem(line(0, "fixer", "worker_switch", "switched_to_fallback", [], {}, "-"))).toBe(true);
    expect(recordIsProblem(line(0, "fixer", "install", "ok", ["a"]))).toBe(false);
  });
});
