import type { LogRecord } from "../log/run-logger.js";
import type { Bar, Cell } from "./graph.js";
import { classify, type NodeKind } from "./milestones.js";

/** The lanes, left to right. The shift's own lane comes first; guard records belong to it. */
const LANES = ["shift", "scout", "triage", "fixer", "verifier"] as const;
type AgentLane = (typeof LANES)[number];

/** One turn: what one agent did, on one target, before the work moved to another agent. */
export type AgentTurn = {
  id: string;
  agent: string;
  lane: number;
  kind: NodeKind;
  label: string;
  target: string;
  from: string;
  to: string;
  /** Index (in the night's records) of the record the turn links to. */
  first: number;
  records: number[];
};

export type AgentGraph = { lanes: string[]; turns: AgentTurn[] };

/** What one record adds to a turn. `text` stands alone; `one` and `many` are counted. */
type Part = { kind: NodeKind; key: string; one: string; many: string; text?: string };

const WORDS: Record<string, [string, string]> = {
  fix: ["fix committed", "fixes committed"],
  fix_retry: ["fix corrected", "fixes corrected"],
  pr: ["PR passed the gate", "PRs passed the gate"],
  retry: ["sent back", "sent back"],
  final_gave_up: ["given up", "given up"],
  final_rejected: ["refused", "refused"],
  final_skipped: ["skipped", "skipped"],
  diff: ["diff check failure", "diff check failures"],
  tests: ["test failure", "test failures"],
  lint: ["lint failure", "lint failures"],
  gate: ["SonarQube gate failure", "SonarQube gate failures"],
  sonar_timeout: ["SonarQube timeout", "SonarQube timeouts"],
  worker_failed: ["worker run failed", "worker runs failed"],
  model: ["wait for the model", "waits for the model"],
  network: ["wait for the network", "waits for the network"],
};

/** The kind a turn shows when it holds several: the most serious one. */
const SEVERITY: NodeKind[] = ["crash", "stop", "giveup", "retry", "reject", "timeout", "wait", "switch", "skip", "pr", "fix", "end", "resume", "start", "idle", "info"];

const text = (kind: NodeKind, key: string, label: string): Part => ({ kind, key, one: label, many: label, text: label });

const shortTarget = (target: string): string => target.slice(target.lastIndexOf("/") + 1);

/** The number a detail starts with, as in "470 open issues with a file". */
const leading = (r: LogRecord): string | undefined => /^\d+/.exec(r.detail ?? "")?.[0];

function shiftPart(r: LogRecord, started: boolean): Part | undefined {
  if (r.step === "shift_start") return started ? text("resume", "resume", "shift resumed") : text("start", "start", "shift started");
  if (r.step === "shift_end") return text(r.outcome === "ok" ? "end" : "stop", "end", r.outcome === "ok" ? "shift ended" : `shift ended: ${r.detail ?? r.outcome}`);
  if (r.step === "target_start" && r.outcome === "start") return text("info", "visit", `opened ${shortTarget(r.target)}`);
  if (r.step === "target_end") return text(r.outcome === "drained" ? "info" : "skip", "visit_end", `closed ${shortTarget(r.target)}: ${r.outcome === "drained" ? "nothing left to fix" : r.outcome.replaceAll("_", " ")}`);
  return milestonePart(r);
}

function milestonePart(r: LogRecord): Part | undefined {
  const m = classify(r);
  if (m === undefined) return undefined;
  const words = WORDS[m.key];
  if (words !== undefined) return { kind: m.kind, key: m.key, one: words[0], many: words[1] };
  return { ...text(m.kind, m.key, m.one), many: m.many };
}

function partOf(r: LogRecord, lane: AgentLane, started: boolean): Part | undefined {
  if (lane === "shift") return shiftPart(r, started);
  const n = leading(r);
  if (lane === "scout") return r.step === "scout_fetch_issues" && r.outcome === "ok" ? text("info", "scout", n === undefined ? "read the open issues" : `read ${n} open issues`) : undefined;
  if (lane === "triage" && r.step === "triage_pick_issues" && r.outcome === "ok") return text("info", "triage", n === undefined ? "picked the safe jobs" : `picked ${n} safe jobs`);
  return milestonePart(r);
}

const laneOf = (agent: string): AgentLane | undefined => (agent === "guard" ? "shift" : LANES.find((l) => l === agent));

type Open = Omit<AgentTurn, "id" | "lane" | "kind" | "label"> & { agent: AgentLane; parts: Map<string, { part: Part; count: number }> };

function labelOf(parts: Open["parts"]): string {
  return [...parts.values()]
    .map(({ part, count }) => {
      if (part.text === undefined) return `${count} ${count === 1 ? part.one : part.many}`;
      return count === 1 ? part.text : part.many.replace("{n}", String(count));
    })
    .join(", ");
}

const kindOf = (parts: Open["parts"]): NodeKind => {
  const kinds = new Set([...parts.values()].map(({ part }) => part.kind));
  return SEVERITY.find((k) => kinds.has(k)) ?? "info";
};

/** Shift events stay apart (only idle waits merge); another agent's records in a row, on one target, are one turn. */
function continues(turn: Open | undefined, lane: AgentLane, target: string, part: Part): turn is Open {
  if (turn === undefined || turn.agent !== lane || turn.target !== target) return false;
  return lane !== "shift" || (part.kind === "idle" && turn.parts.has(part.key));
}

/**
 * The night as a hand-over between agents, from the records alone. Routine records (and the playbook's, the guideline
 * reader's and the reporter's) start no turn; they are in the log.
 */
export function buildAgentGraph(records: readonly LogRecord[]): AgentGraph {
  const turns: Open[] = [];
  let started = false;
  records.forEach((r, index) => {
    const lane = laneOf(r.agent);
    const part = lane === undefined ? undefined : partOf(r, lane, started);
    if (lane === undefined || part === undefined) return;
    if (r.step === "shift_start") started = true;
    let turn = turns.at(-1);
    if (!continues(turn, lane, r.target, part)) {
      turn = { agent: lane, target: r.target, from: r.time, to: r.time, first: index, records: [], parts: new Map() };
      turns.push(turn);
    }
    turn.to = r.time;
    turn.records.push(index);
    const seen = turn.parts.get(part.key);
    if (seen === undefined) turn.parts.set(part.key, { part, count: 1 });
    else seen.count++;
  });
  const lanes = LANES.filter((l) => l === "shift" || turns.some((t) => t.agent === l));
  return { lanes, turns: turns.map(({ parts, ...t }, i) => ({ ...t, id: `a${i + 1}`, lane: lanes.indexOf(t.agent), kind: kindOf(parts), label: labelOf(parts) })) };
}

/** True when at least two agents besides the shift took a turn: only then is there a hand-over to draw. */
export const hasHandovers = (graph: AgentGraph): boolean => graph.lanes.length > 2;

/** For every lane, the rows of each stretch it is drawn in: from a turn to the hand-over after its last one in a visit. */
function stretches(graph: AgentGraph): [number, number][][] {
  const out: [number, number][][] = graph.lanes.map(() => []);
  let visit: ([number, number] | undefined)[] = [];
  graph.turns.forEach((turn, row) => {
    if (turn.lane === 0) {
      visit = [];
      return;
    }
    const open = visit[turn.lane];
    const until = Math.min(row + 1, graph.turns.length - 1);
    if (open === undefined) out[turn.lane]!.push((visit[turn.lane] = [row, until]));
    else open[1] = until;
  });
  return out;
}

function barOf(lane: number, from: number, to: number): Bar {
  const [low, high] = from < to ? [from, to] : [to, from];
  if (low === high || lane < low || lane > high) return "none";
  if (lane === low) return "right";
  return lane === high ? "left" : "full";
}

/** The cells of every turn's row: the lanes running through it and the hand-over from the agent before. */
export function layoutAgentGraph(graph: AgentGraph): Cell[][] {
  const spans = stretches(graph);
  const last = graph.turns.length - 1;
  spans[0] = last > 0 ? [[0, last]] : [];
  return graph.turns.map((turn, row) =>
    graph.lanes.map((_, lane): Cell => {
      const span = spans[lane]!.find(([a, b]) => row >= a && row <= b && a !== b);
      const line = span === undefined ? "none" : row === span[0] ? "bottom" : row === span[1] ? "top" : "full";
      return { line, bar: barOf(lane, graph.turns[row - 1]?.lane ?? turn.lane, turn.lane), style: "solid", node: lane === turn.lane };
    }),
  );
}
