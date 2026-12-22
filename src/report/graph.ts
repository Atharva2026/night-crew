import type { LogRecord } from "../log/run-logger.js";
import { formatDuration } from "./compute.js";
import { MAIN, PROBLEM_KINDS, classify, flat, type Milestone, type NodeKind } from "./milestones.js";

/** A night with more nodes than this is merged more widely. */
export const MAX_NODES = 60;

export type GapKind = "stopped" | "died";

export type GraphNode = {
  id: string;
  kind: NodeKind;
  /** 0 is the shift; the targets follow in the order they first appear. */
  lane: number;
  label: string;
  count: number;
  /** ISO times of the first and last record merged into the node. */
  from: string;
  to: string;
  /** Index (in the night's records) of the record the node links to. */
  first: number;
  /** Indexes of the records the node stands for. */
  records: number[];
  /** True when the node ends a visit of its target: the lane joins the shift again after it. */
  join: boolean;
  /** The shift was not running between the previous node and this one. */
  gapBefore?: { kind: GapKind; ms: number };
  /** Total of the idle waits an idle node stands for. */
  idleMs?: number;
};

export type GraphModel = { lanes: string[]; nodes: GraphNode[]; recordCount: number };

type Raw = {
  kind: NodeKind;
  key: string;
  one: string;
  many: string;
  lane: string;
  time: string;
  index: number;
  /** False for a node the builder made up from a neighbouring record (a crash): it highlights nothing. */
  owns: boolean;
  join: boolean;
  segment: number;
  gap?: { kind: GapKind; ms: number };
  idleMs?: number;
};

const BARRIERS = new Set<NodeKind>(["start", "resume", "end", "crash", "stop"]);

class Builder {
  readonly raw: Raw[] = [];
  private segment = 0;
  private state: "none" | "running" | "ended" = "none";
  private barrierTime = "";
  private lastIndex = -1;
  private lastTime = "";
  private readonly runLast = new Map<string, Raw>();

  private push(item: Omit<Raw, "segment" | "join" | "owns"> & { owns?: boolean }): Raw {
    if (BARRIERS.has(item.kind)) {
      this.segment++;
      this.runLast.clear();
    }
    const raw: Raw = { owns: true, ...item, join: false, segment: this.segment };
    this.raw.push(raw);
    if (item.lane !== MAIN) this.runLast.set(item.lane, raw);
    return raw;
  }

  private shiftStart(r: LogRecord, index: number): void {
    let gapKind: GapKind = "stopped";
    if (this.state === "running") {
      this.push({ kind: "crash", key: "crash", one: "process died: the log has no end for that start", many: "{n} crashes", lane: MAIN, time: this.lastTime, index: this.lastIndex, owns: false });
      this.barrierTime = this.lastTime;
      gapKind = "died";
    }
    const first = this.state === "none";
    const gap = first ? {} : { gap: { kind: gapKind, ms: Math.max(0, Date.parse(r.time) - Date.parse(this.barrierTime)) } };
    this.push({ kind: first ? "start" : "resume", key: first ? "start" : "resume", one: withDetail(first ? "shift started" : "shift resumed", r.detail), many: "{n} starts", lane: MAIN, time: r.time, index, ...gap });
    this.state = "running";
  }

  private shiftEnd(r: LogRecord, index: number): void {
    const ok = r.outcome === "ok";
    this.push({ kind: ok ? "end" : "stop", key: "end", one: ok ? "shift ended" : withDetail(`shift ended: ${r.outcome}`, r.detail), many: "{n} ends", lane: MAIN, time: r.time, index });
    this.state = "ended";
    this.barrierTime = r.time;
  }

  private milestone(r: LogRecord, index: number, m: Milestone): void {
    this.push({ kind: m.kind, key: m.key, one: m.one, many: m.many, lane: m.lane, time: r.time, index, ...(m.kind === "idle" ? { idleMs: r.durationMs } : {}) });
  }

  add(r: LogRecord, index: number): void {
    if (r.agent === "shift" && r.step === "shift_start") this.shiftStart(r, index);
    else if (r.agent === "shift" && r.step === "shift_end") this.shiftEnd(r, index);
    else {
      const m = classify(r);
      if (m !== undefined) this.milestone(r, index, m);
      if (r.agent === "shift" && r.step === "target_end") this.closeVisit(r.target);
    }
    this.lastIndex = index;
    this.lastTime = r.time;
  }

  /** The last node of a visit ends it: the lane joins the shift after that node. */
  private closeVisit(target: string): void {
    const last = this.runLast.get(target);
    if (last !== undefined) last.join = true;
    this.runLast.delete(target);
  }

  finish(interim: boolean, recordCount: number): void {
    if (this.state === "running") {
      const crash = !interim;
      this.push({
        kind: crash ? "crash" : "info",
        key: crash ? "crash" : "interim",
        one: crash ? "the log ends without a shift end: the process was killed, or the shift is still running" : "still running (interim report)",
        many: "{n} crashes",
        lane: MAIN,
        time: this.lastTime,
        index: this.lastIndex,
        owns: false,
      });
    }
    if (this.raw.length === 0 && recordCount > 0) {
      this.push({ kind: "info", key: "records", one: `${recordCount} log record(s), none of them a milestone of the graph`, many: "{n} infos", lane: MAIN, time: this.lastTime, index: 0 });
    }
  }
}

function withDetail(head: string, detail: string | undefined): string {
  const rest = flat(detail, 80);
  return rest === "" ? head : `${head} (${rest})`;
}

type Work = {
  kind: NodeKind;
  key: string;
  one: string;
  many: string;
  lane: string;
  segment: number;
  order: number;
  from: string;
  to: string;
  first: number;
  records: number[];
  count: number;
  join: boolean;
  gap?: { kind: GapKind; ms: number };
  idleMs?: number;
};

/**
 * Merges the raw milestones. Tier 0: consecutive in one lane and one visit. Tier 1: also across the visits of a lane and
 * across other successes. Tier 2: across anything but a stop, crash, resume or end. A problem kind never merges with
 * another kind, whatever the tier.
 */
function mergeRaw(raw: readonly Raw[], tier: 0 | 1 | 2): Work[] {
  const nodes: Work[] = [];
  const lastOfLane = new Map<string, Work>();
  const lastByKey = new Map<string, Work>();
  const lastProblem = new Map<string, number>();
  for (const r of raw) {
    const same = (w: Work | undefined): Work | undefined => (w !== undefined && w.kind === r.kind && w.key === r.key && w.segment === r.segment ? w : undefined);
    let cand = BARRIERS.has(r.kind) ? undefined : same(tier === 0 ? lastOfLane.get(r.lane) : lastByKey.get(`${r.lane}|${r.kind}|${r.key}`));
    if (cand !== undefined && tier === 0 && cand.join) cand = undefined;
    if (cand !== undefined && tier === 1 && (lastProblem.get(r.lane) ?? -1) > cand.order) cand = undefined;
    if (cand !== undefined) {
      cand.count++;
      cand.to = r.time;
      cand.join ||= r.join;
      if (r.owns) cand.records.push(r.index);
      if (r.idleMs !== undefined) cand.idleMs = (cand.idleMs ?? 0) + r.idleMs;
      continue;
    }
    const work: Work = {
      kind: r.kind,
      key: r.key,
      one: r.one,
      many: r.many,
      lane: r.lane,
      segment: r.segment,
      order: nodes.length,
      from: r.time,
      to: r.time,
      first: r.index,
      records: r.owns ? [r.index] : [],
      count: 1,
      join: r.join,
      ...(r.gap === undefined ? {} : { gap: r.gap }),
      ...(r.idleMs === undefined ? {} : { idleMs: r.idleMs }),
    };
    nodes.push(work);
    lastOfLane.set(r.lane, work);
    lastByKey.set(`${r.lane}|${r.kind}|${r.key}`, work);
    if (PROBLEM_KINDS.has(r.kind)) lastProblem.set(r.lane, work.order);
  }
  return nodes;
}

/**
 * The graph of a night: lane names and merged nodes, from the records alone. `interim` is true for a report of a
 * running shift, whose trailing start without an end is not a crash.
 */
export function buildGraph(records: readonly LogRecord[], options: { interim?: boolean } = {}): GraphModel {
  const builder = new Builder();
  records.forEach((r, index) => builder.add(r, index));
  builder.finish(options.interim === true, records.length);
  let work = mergeRaw(builder.raw, 0);
  if (work.length > MAX_NODES) work = mergeRaw(builder.raw, 1);
  if (work.length > MAX_NODES) work = mergeRaw(builder.raw, 2);
  const lanes = [MAIN, ...new Set(work.map((w) => w.lane).filter((l) => l !== MAIN))];
  const nodes = work.map((w, i): GraphNode => {
    const gap = w.gap === undefined ? {} : { gapBefore: w.gap };
    const idle = w.idleMs === undefined ? {} : { idleMs: w.idleMs };
    return { id: `n${i + 1}`, kind: w.kind, lane: lanes.indexOf(w.lane), label: w.count === 1 ? w.one : w.many.replace("{n}", String(w.count)), count: w.count, from: w.from, to: w.to, first: w.first, records: w.records, join: w.join, ...gap, ...idle };
  });
  return { lanes, nodes, recordCount: records.length };
}

export type Line = "none" | "full" | "top" | "bottom";
export type Bar = "none" | "left" | "right" | "full";
export type Cell = { line: Line; bar: Bar; style: "solid" | "dashed" | "dotted"; node: boolean };

export type GapRowKind = GapKind | "idle";

export type GraphRow = { type: "node"; node: GraphNode; cells: Cell[] } | { type: "gap"; kind: GapRowKind; ms: number; label: string; cells: Cell[] };

const blank = (lanes: number): Cell[] => Array.from({ length: lanes }, () => ({ line: "none", bar: "none", style: "solid", node: false }));

function addBar(cell: Cell, bar: Bar): void {
  if (bar === "none" || cell.bar === bar) return;
  cell.bar = cell.bar === "none" ? bar : "full";
}

/** A connector along the node's height between lane `lane` and the shift lane. */
function connect(cells: Cell[], lane: number): void {
  addBar(cells[0]!, "right");
  for (let k = 1; k < lane; k++) addBar(cells[k]!, "full");
  addBar(cells[lane]!, "left");
}

const CLOSING = new Set<NodeKind>(["start", "resume", "end", "crash", "stop"]);

/**
 * The layout of the graph, top to bottom: one row per node (plus a row for each dashed or dotted edge), and for every
 * lane what to draw in that row: a line through, a branch off the shift lane, a join back into it, the node itself.
 */
export function layoutGraph(model: GraphModel): GraphRow[] {
  const width = model.lanes.length;
  const open = Array.from({ length: width }, () => false);
  const rows: GraphRow[] = [];
  const through = (cells: Cell[]): void => {
    for (let k = 1; k < width; k++) if (open[k]) cells[k]!.line = "full";
  };
  const gap = (kind: GapRowKind, ms: number, label: string): void => {
    const cells = blank(width);
    cells[0]!.line = "full";
    cells[0]!.style = kind === "idle" ? "dotted" : "dashed";
    through(cells);
    rows.push({ type: "gap", kind, ms, label, cells });
  };
  model.nodes.forEach((node, i) => {
    if (node.gapBefore !== undefined) gap(node.gapBefore.kind, node.gapBefore.ms, `${node.gapBefore.kind === "died" ? "not running" : "stopped"} ${formatDuration(node.gapBefore.ms)}`);
    const cells = blank(width);
    cells[0]!.line = "full";
    cells[node.lane]!.node = true;
    if (CLOSING.has(node.kind)) {
      // The shift stops, ends or starts: every lane still open joins the shift lane here.
      for (let k = 1; k < width; k++) {
        if (!open[k]) continue;
        cells[k]!.line = "top";
        connect(cells, k);
        open[k] = false;
      }
    } else if (node.lane > 0) {
      const opening = !open[node.lane];
      through(cells);
      cells[node.lane]!.line = opening ? (node.join ? "none" : "bottom") : node.join ? "top" : "full";
      if (opening || node.join) connect(cells, node.lane);
      open[node.lane] = !node.join;
    } else {
      through(cells);
    }
    rows.push({ type: "node", node, cells });
    const next = model.nodes[i + 1];
    if (node.kind === "idle" && node.idleMs !== undefined && node.idleMs > 0 && next !== undefined) gap("idle", node.idleMs, `idle ${formatDuration(node.idleMs)}`);
  });
  const firstRow = rows[0];
  const lastRow = rows.at(-1);
  if (firstRow !== undefined && lastRow !== undefined) {
    firstRow.cells[0]!.line = firstRow === lastRow ? "none" : "bottom";
    if (firstRow !== lastRow) lastRow.cells[0]!.line = "top";
  }
  return rows;
}
