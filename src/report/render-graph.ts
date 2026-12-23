import { dateOnChange, escapeHtml, timeHtml } from "./escape.js";
import { hasHandovers, layoutAgentGraph, type AgentGraph, type AgentTurn } from "./agent-graph.js";
import { layoutGraph, type Cell, type GraphModel, type GraphNode, type GraphRow } from "./graph.js";
import type { NodeKind } from "./milestones.js";
import type { ReportZone } from "./zone.js";

type Shape = "circle" | "square" | "diamond" | "up" | "down" | "right" | "hexagon" | "cross" | "bar";

const PATHS: Record<Shape, string> = {
  circle: '<circle cx="7" cy="7" r="5"/>',
  square: '<rect x="2" y="2" width="10" height="10"/>',
  diamond: '<path d="M7 1L13 7L7 13L1 7Z"/>',
  up: '<path d="M7 1.5L13 12.5H1Z"/>',
  down: '<path d="M1 1.5H13L7 12.5Z"/>',
  right: '<path d="M2 1.5L12.5 7L2 12.5Z"/>',
  hexagon: '<path d="M4 1.5H10L13 7L10 12.5H4L1 7Z"/>',
  cross: '<path d="M3 3L11 11M11 3L3 11" class="x"/>',
  bar: '<rect x="1" y="4.5" width="12" height="5"/>',
};

/** Name, shape, whether it is hollow, for every node kind. The colour comes from the `k-<kind>` CSS class. */
const KINDS: Record<NodeKind, { name: string; shape: Shape; hollow: boolean }> = {
  start: { name: "shift started", shape: "right", hollow: false },
  resume: { name: "shift resumed", shape: "right", hollow: true },
  end: { name: "shift ended", shape: "square", hollow: false },
  stop: { name: "stop", shape: "hexagon", hollow: false },
  crash: { name: "crash", shape: "cross", hollow: false },
  fix: { name: "fix committed", shape: "circle", hollow: false },
  pr: { name: "PR passed the gate", shape: "diamond", hollow: false },
  reject: { name: "rejection or failure", shape: "down", hollow: false },
  retry: { name: "retry", shape: "up", hollow: false },
  giveup: { name: "gave up", shape: "bar", hollow: false },
  wait: { name: "wait for model or network", shape: "diamond", hollow: true },
  timeout: { name: "timeout", shape: "square", hollow: true },
  idle: { name: "idle (polling)", shape: "circle", hollow: true },
  switch: { name: "worker switch", shape: "hexagon", hollow: true },
  skip: { name: "skipped or needs you", shape: "down", hollow: true },
  info: { name: "note", shape: "circle", hollow: false },
};

export const kindName = (kind: NodeKind): string => KINDS[kind].name;

function shapeSvg(kind: NodeKind): string {
  const meta = KINDS[kind];
  return `<svg class="n k-${kind}${meta.hollow ? " o" : ""}" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true" focusable="false">${PATHS[meta.shape]}</svg>`;
}

function cellHtml(cell: Cell, node: { kind: NodeKind } | undefined): string {
  const classes = ["c"];
  if (cell.line !== "none") classes.push(`l-${cell.line}`, `s-${cell.style}`);
  if (cell.bar !== "none") classes.push(`b-${cell.bar}`);
  return `<span class="${classes.join(" ")}">${cell.node && node !== undefined ? shapeSvg(node.kind) : ""}</span>`;
}

/** The node's time, or its first and last time, in the zone (the last one carries its date when it is on another day). */
function range(node: GraphNode, zone: ReportZone): string {
  const from = zone.clock(node.from, true);
  if (node.count === 1 || node.from === node.to) return from;
  return `${from}–${zone.day(node.to) === zone.day(node.from) ? zone.clock(node.to, true) : zone.stamp(node.to)}`;
}

function nodeRow(row: Extract<GraphRow, { type: "node" }>, lanes: readonly string[], zone: ReportZone, dateOf: (iso: string) => string): string {
  const { node } = row;
  const gutter = row.cells.map((c) => cellHtml(c, node)).join("");
  const lane = node.lane === 0 ? "" : `<span class="gm">${escapeHtml(lanes[node.lane] ?? "")}</span>`;
  const count = node.count > 1 ? ` <span class="gm">${node.count} records, ${range(node, zone)}</span>` : "";
  const text = `${range(node, zone)} ${kindName(node.kind)}: ${node.label}`;
  return (
    `<li class="gr"><span class="gut" aria-hidden="true">${gutter}</span>` +
    `<a class="gn" href="#r${node.first + 1}" data-node="${node.id}" aria-label="${escapeHtml(text)}. Jump to its first log record."><span class="gt">${timeHtml(zone, node.from, dateOf(node.from))}</span> ` +
    `<span class="gl">${escapeHtml(node.label)}</span>${lane}${count}</a></li>`
  );
}

function gapRow(row: Extract<GraphRow, { type: "gap" }>): string {
  const gutter = row.cells.map((c) => cellHtml(c, undefined)).join("");
  return `<li class="gr gp"><span class="gut" aria-hidden="true">${gutter}</span><span class="gap-label">${escapeHtml(row.label)}</span></li>`;
}

function legend(model: GraphModel): string {
  const used = [...new Set(model.nodes.map((n) => n.kind))];
  const items = used.map((k) => `<li>${shapeSvg(k)} ${escapeHtml(kindName(k))}</li>`);
  items.push('<li><span class="key dashed"></span> shift not running</li>', '<li><span class="key dotted"></span> idle (polling)</li>');
  return `<ul class="legend" aria-label="Legend">${items.join("")}</ul>`;
}

function turnRow(turn: AgentTurn, cells: readonly Cell[], zone: ReportZone, dateOf: (iso: string) => string): string {
  const gutter = cells.map((c) => cellHtml(c, turn)).join("");
  const target = turn.target === "-" || turn.agent === "shift" ? "" : `<span class="gm">${escapeHtml(turn.target)}</span>`;
  return (
    `<li class="gr"><span class="gut ag" aria-hidden="true">${gutter}</span>` +
    `<a class="gn" href="#r${turn.first + 1}" data-node="${turn.id}" aria-label="${escapeHtml(`${zone.clock(turn.from, true)} ${turn.agent}: ${turn.label}`)}. Jump to its first log record."><span class="gt">${timeHtml(zone, turn.from, dateOf(turn.from))}</span> ` +
    `<b class="an">${escapeHtml(turn.agent)}</b> <span class="gl">${escapeHtml(turn.label)}</span>${target}</a></li>`
  );
}

/** The agents' graph: one lane per agent, one row per turn, and a line across for every hand-over. Empty without two agents. */
export function renderAgentGraph(graph: AgentGraph, zone: ReportZone): string {
  if (!hasHandovers(graph)) return "";
  const cells = layoutAgentGraph(graph);
  const dateOf = dateOnChange(zone);
  const kinds = [...new Set(graph.turns.map((t) => t.kind))];
  return (
    `<h2 id="agents">How the agents worked together</h2>` +
    `<p class="muted">Like a git graph, with one lane per agent. Each row is one agent's turn, and a line across is work handed to the next agent; a line back to the Fixer is a fix the Verifier did not accept. Click a row to see its log records.</p>` +
    `<ul class="legend" aria-label="Legend">${kinds.map((k) => `<li>${shapeSvg(k)} ${escapeHtml(kindName(k))}</li>`).join("")}</ul>` +
    `<div class="agbox" tabindex="0" role="region" aria-label="Agents' graph"><div class="aghead ag" aria-hidden="true">${graph.lanes.map((l) => `<span class="c"><span>${escapeHtml(l)}</span></span>`).join("")}</div>` +
    `<ol class="graph" aria-label="Turns of the agents">${graph.turns.map((t, i) => turnRow(t, cells[i]!, zone, dateOf)).join("")}</ol></div>`
  );
}

/** The timeline graph: a legend and one list item per node and per dashed or dotted edge. Every label is escaped. */
export function renderGraph(model: GraphModel, zone: ReportZone): string {
  if (model.nodes.length === 0) return '<p class="muted">No records, so no graph.</p>';
  const rows = layoutGraph(model);
  const lanes = model.lanes.slice(1).map((name, i) => `<li>lane ${i + 1}: ${escapeHtml(name)}</li>`);
  const lanesHtml = lanes.length === 0 ? "" : `<ul class="lanes">${lanes.join("")}</ul>`;
  const dateOf = dateOnChange(zone);
  const items = rows.map((row) => (row.type === "node" ? nodeRow(row, model.lanes, zone, dateOf) : gapRow(row)));
  return (
    `<p class="muted">${escapeHtml(zone.note(model.nodes[0]?.from, model.nodes.at(-1)?.to))}; hover a time for UTC. Time runs down. The left lane is the shift; each target branches off it when work on it starts and joins it again when it ends or the shift stops. ` +
    `Similar events in a row are one node with a count. Click a node, or press Enter on it, to jump to its first record in the log below.</p>` +
    `${legend(model)}${lanesHtml}<ol class="graph" aria-label="Timeline of the night">${items.join("")}</ol>`
  );
}
