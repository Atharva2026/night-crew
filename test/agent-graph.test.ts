import { describe, expect, it } from "vitest";
import type { LogRecord } from "../src/log/run-logger.js";
import { buildAgentGraph, hasHandovers, layoutAgentGraph } from "../src/report/agent-graph.js";
import { computeReport } from "../src/report/compute.js";
import { renderHtml } from "../src/report/render-html.js";
import { DATE, TARGET, line } from "./report-fixtures.js";

const verdict = (minute: number, step: string, outcome: string, key: string, detail?: string) => line(minute, "verifier", step, outcome, [key], detail === undefined ? {} : { detail });

/** One visit: two fixes, the second sent back once, corrected and passed. */
const night: LogRecord[] = [
  line(0, "shift", "shift_start", "start", [], { detail: `date=${DATE}` }, "-"),
  line(1, "shift", "target_start", "start", [], {}, TARGET),
  line(2, "scout", "scout_fetch_issues", "ok", [], { detail: "470 open issues with a file (total 470, dropped 0)" }),
  line(3, "triage", "triage_pick_issues", "ok", [], { detail: "22 safe groups (22 newly queued), 353 rejections" }),
  line(4, "fixer", "committed", "ok", ["a"], { detail: "abc on x" }),
  line(5, "fixer", "worktree_removed", "ok", ["a"]),
  line(6, "fixer", "committed", "ok", ["b"], { detail: "def on y" }),
  verdict(7, "group_final", "pr_open", "a"),
  line(8, "playbook", "playbook_update", "ok", ["a"]),
  verdict(9, "diff_check", "failed", "b", "isNaN(x) became Number.isNaN(x)"),
  verdict(10, "retry", "requested", "b", "retry 1 of 2"),
  line(11, "fixer", "committed", "ok", ["b"], { detail: "retry 1: ghi on y" }),
  verdict(12, "group_final", "pr_open", "b"),
  line(13, "shift", "target_end", "drained", [], {}, TARGET),
  line(14, "shift", "shift_end", "ok", [], {}, "-"),
];

const page = (records: readonly LogRecord[]): string => renderHtml(computeReport({ date: DATE, records, ledger: [] }), { state: "skipped", detail: "" });

describe("the agents' graph", () => {
  const graph = buildAgentGraph(night);

  it("has one lane per agent and one turn each time the work changes hands", () => {
    expect(graph.lanes).toEqual(["shift", "scout", "triage", "fixer", "verifier"]);
    expect(graph.turns.map((t) => [t.agent, t.label])).toEqual([
      ["shift", "shift started"],
      ["shift", "opened fabric.js"],
      ["scout", "read 470 open issues"],
      ["triage", "picked 22 safe jobs"],
      ["fixer", "2 fixes committed"],
      ["verifier", "1 PR passed the gate, 1 diff check failure, 1 sent back"],
      ["fixer", "1 fix corrected"],
      ["verifier", "1 PR passed the gate"],
      ["shift", "closed fabric.js: nothing left to fix"],
      ["shift", "shift ended"],
    ]);
  });

  it("shows the most serious thing of a turn, links to its first record and leaves routine steps to the log", () => {
    expect(graph.turns.map((t) => t.kind)).toEqual(["start", "info", "info", "info", "fix", "retry", "fix", "pr", "info", "end"]);
    expect(graph.turns[4]).toMatchObject({ first: 4, records: [4, 6] });
    expect(graph.turns[5]).toMatchObject({ first: 7, records: [7, 9, 10] });
  });

  it("draws a line across for every hand-over, also back to the Fixer", () => {
    const rows = layoutAgentGraph(graph);
    expect(rows[5]!.map((c) => c.bar)).toEqual(["none", "none", "none", "right", "left"]);
    expect(rows[6]!.map((c) => c.bar)).toEqual(["none", "none", "none", "right", "left"]);
    expect(rows[6]!.map((c) => c.node)).toEqual([false, false, false, true, false]);
    expect(rows[8]!.map((c) => c.bar)).toEqual(["right", "full", "full", "full", "left"]);
  });

  it("ends a lane at the hand-over after its agent's last turn", () => {
    const rows = layoutAgentGraph(graph);
    expect(rows.map((r) => r[1]!.line)).toEqual(["none", "none", "bottom", "top", "none", "none", "none", "none", "none", "none"]);
    expect(rows.map((r) => r[0]!.line)).toEqual(["bottom", ...Array.from({ length: 8 }, () => "full"), "top"]);
  });

  it("says when a shift resumed, stopped or left a target early, and merges idle waits", () => {
    const g = buildAgentGraph([night[0]!, line(1, "shift", "night_sleep", "ok", [], {}, "-"), line(2, "shift", "night_sleep", "ok", [], {}, "-"), line(3, "shift", "shift_start", "start", [], {}, "-"), line(4, "shift", "target_end", "disk_low", [], {}, TARGET), line(5, "shift", "shift_end", "stopped", [], { detail: "disk_low" }, "-")]);
    expect(g.turns.map((t) => t.label)).toEqual(["shift started", "2 idle waits", "shift resumed", "closed fabric.js: disk low", "shift ended: disk_low"]);
  });

  it("still names a scout and a triage turn whose detail has no number", () => {
    const g = buildAgentGraph([line(0, "scout", "scout_fetch_issues", "ok", []), line(1, "triage", "triage_pick_issues", "ok", []), line(2, "scout", "scout_fetch_issues", "failed", [])]);
    expect(g.turns.map((t) => t.label)).toEqual(["read the open issues", "picked the safe jobs"]);
  });
});

describe("the agents' graph in the report", () => {
  it("has a heading, a jump link, one row per turn, and marks each turn's records in the log", () => {
    const html = page(night);
    expect(html).toContain('<a href="#agents">Agents</a>');
    expect(html).toContain('<h2 id="agents">How the agents worked together</h2>');
    expect(html.match(/data-node="a\d+"/g)).toHaveLength(10);
    expect(html.match(/data-turn="a6"/g)).toHaveLength(3);
  });

  it("is left out when only one agent worked", () => {
    const alone = [night[0]!, night[4]!, night[14]!];
    expect(hasHandovers(buildAgentGraph(alone))).toBe(false);
    expect(page(alone)).not.toContain("#agents");
    expect(layoutAgentGraph(buildAgentGraph([night[0]!]))[0]![0]!.line).toBe("none");
  });

  it("escapes what the log says", () => {
    const html = page([...night.slice(0, 4), line(4, "fixer", "identity_missing", "failed", [], { detail: "<img src=x onerror=alert(1)>" }), ...night.slice(7)]);
    expect(html).not.toContain("<img");
  });

  it("offers the log downloads in the open, after the log", () => {
    const html = page(night);
    expect(html.indexOf('<h2 id="download">')).toBeGreaterThan(html.indexOf("</details>"));
    for (const format of ["text", "json", "jsonl", "csv", "parquet"]) expect(html).toContain(`<option value="${format}">`);
  });
});
