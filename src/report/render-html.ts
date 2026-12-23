import { buildAgentGraph } from "./agent-graph.js";
import { comparisonSummary, type Comparison } from "./compare.js";
import { fixSummary, formatDuration, type ReportData } from "./compute.js";
import { escapeHtml } from "./escape.js";
import { buildGraph } from "./graph.js";
import { PAGE_SCRIPT, contentSecurityPolicy, renderDownloads, renderLog } from "./render-log.js";
import { renderAgentGraph, renderGraph } from "./render-graph.js";
import { INTERIM_NOTE, countRows, money, num, type DiscordStatus } from "./render-md.js";

export { escapeHtml };

const CSS = `
:root{color-scheme:light dark;--bg:#f4f5f7;--card:#fff;--fg:#1c2330;--muted:#566070;--border:#d5d9e0;--th:#eceff3;--line:#8d97a5;--hover:#e8eef7;--hl:#fff3c4;--focus:#1a56b0;--link:#1a56b0;--blue:#2a63ad;--green:#1b7f47;--red:#c42f2f;--dred:#8c1c1c;--orange:#a85f00;--purple:#7144c0;--grey:#68727f}
@media (prefers-color-scheme:dark){:root{--bg:#14171c;--card:#1d222a;--fg:#e4e8ee;--muted:#a3adba;--border:#3a424e;--th:#272d36;--line:#7c8796;--hover:#262f3c;--hl:#4a4318;--focus:#7fb2ff;--link:#8db9ff;--blue:#6aa6f0;--green:#4cc486;--red:#ff7b7b;--dred:#ff9a9a;--orange:#f0b050;--purple:#b99aff;--grey:#a3adba}}
body{font:14px/1.45 system-ui,sans-serif;margin:0;background:var(--bg);color:var(--fg)}
main{max-width:980px;margin:0 auto;padding:16px}
a{color:var(--link)}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:22px 0 8px;border-bottom:1px solid var(--border);padding-bottom:4px}h3{font-size:14px;margin:12px 0 4px}
nav{display:flex;flex-wrap:wrap;gap:6px 16px;margin:8px 0}nav a{font-weight:600}
.card{background:var(--card);border:1px solid var(--border);border-radius:6px;padding:10px 14px;margin:8px 0}
.wrong{border-left:5px solid var(--red)}.fine{border-left:5px solid var(--green)}
ul{margin:4px 0;padding-left:20px}li{overflow-wrap:anywhere}.tw{overflow-x:auto}table{border-collapse:collapse;width:100%;background:var(--card)}th,td{border:1px solid var(--border);padding:4px 8px;text-align:left;vertical-align:top}th{background:var(--th)}
.num{text-align:right;font-variant-numeric:tabular-nums}.muted{color:var(--muted)}code{background:var(--th);padding:0 3px;border-radius:3px}
[hidden]{display:none!important}
.graph,.log,.legend,.lanes{list-style:none;margin:0;padding:0}
.legend{display:flex;flex-wrap:wrap;gap:4px 14px;margin:8px 0}.legend li,.lanes li{display:flex;align-items:center;gap:4px}.lanes{margin:4px 0 8px;color:var(--muted)}
.key{display:inline-block;width:22px;border-top:2px dashed var(--line)}.key.dotted{border-top-style:dotted}
.gr{display:flex;align-items:stretch;min-height:28px}.gut{display:flex;flex:none}
.c{position:relative;width:22px;flex:none}.c::before,.c::after{content:"";position:absolute}
.l-full::before{left:10px;top:0;bottom:0;border-left:2px solid var(--line)}.l-top::before{left:10px;top:0;height:13px;border-left:2px solid var(--line)}.l-bottom::before{left:10px;top:13px;bottom:0;border-left:2px solid var(--line)}
.s-dashed::before{border-left-style:dashed}.s-dotted::before{border-left-style:dotted}
.b-left::after{left:0;width:11px;top:12px;border-top:2px solid var(--line)}.b-right::after{left:11px;right:0;top:12px;border-top:2px solid var(--line)}.b-full::after{left:0;right:0;top:12px;border-top:2px solid var(--line)}
.n{position:absolute;left:4px;top:6px;fill:var(--c);stroke:var(--c);stroke-width:1.5;stroke-linejoin:round}.n.o{fill:var(--card)}.n path.x{fill:none;stroke-width:3}
.legend .n{position:static}
.k-start,.k-resume,.k-end{--c:var(--blue)}.k-stop,.k-giveup{--c:var(--dred)}.k-crash,.k-reject{--c:var(--red)}.k-fix,.k-pr{--c:var(--green)}.k-retry,.k-wait,.k-timeout{--c:var(--orange)}.k-switch{--c:var(--purple)}.k-idle,.k-skip,.k-info{--c:var(--grey)}
.gn{display:block;flex:1;min-width:0;padding:3px 6px;color:inherit;text-decoration:none;border-radius:4px;overflow-wrap:anywhere}.gn:hover{background:var(--hover)}.gn:focus-visible,a:focus-visible,summary:focus-visible,input:focus-visible,select:focus-visible,button:focus-visible{outline:2px solid var(--focus);outline-offset:1px}
.gt{font-variant-numeric:tabular-nums;color:var(--muted)}.gm{color:var(--muted);margin-left:6px;font-size:12px}
.gp{min-height:40px}.gap-label{align-self:center;color:var(--muted);font-style:italic;padding-left:6px}
.agbox{max-height:560px;overflow:auto;border:1px solid var(--border);border-radius:6px;background:var(--card);padding:0 8px 8px}.agbox:focus-visible{outline:2px solid var(--focus)}
.ag .c{width:56px}.ag .c::before{left:27px;border-left-color:var(--a)}.ag .b-left::after{width:28px}.ag .b-right::after{left:28px}.ag .n{left:21px}
.ag .c:nth-child(1){--a:var(--line)}.ag .c:nth-child(2){--a:var(--blue)}.ag .c:nth-child(3){--a:var(--purple)}.ag .c:nth-child(4){--a:var(--orange)}.ag .c:nth-child(5){--a:var(--green)}
.aghead{display:flex;position:sticky;top:0;z-index:1;background:var(--card);border-bottom:1px solid var(--border);padding:6px 0}.aghead .c{text-align:center;font-weight:600;font-size:12px}.aghead .c span{border-bottom:3px solid var(--a)}
.an{text-transform:capitalize}
summary{cursor:pointer;font-weight:600;padding:4px 0}
.filters{display:flex;flex-wrap:wrap;gap:6px 12px;margin:8px 0}.filters label{display:flex;align-items:center;gap:4px}.filters input[type=search]{width:12em;max-width:100%}
.rec{border-bottom:1px solid var(--border);padding:4px 6px}.rec:target{outline:2px solid var(--focus)}.rec.hl{background:var(--hl)}
.rh{display:flex;flex-wrap:wrap;gap:2px 10px}.rt,.rm,.rc,.rx{color:var(--muted);font-variant-numeric:tabular-nums}.rx{font-size:12px}
.dt{color:var(--muted)}.tm{white-space:nowrap}
	.rd{margin:2px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
@media (max-width:480px){.ag .c{width:34px}.ag .c::before{left:16px}.ag .b-left::after{width:17px}.ag .b-right::after{left:17px}.ag .n{left:10px}.aghead .c{font-size:9px}main{padding:10px}.card{padding:8px 10px}.filters input[type=search]{width:100%}}
`;

const list = (items: string[]): string => `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>`;

function table(head: string[], rows: string[][], numeric: number[] = []): string {
  const th = head.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c, i) => `<td${numeric.includes(i) ? ' class="num"' : ""}>${escapeHtml(c)}</td>`).join("")}</tr>`).join("");
  return `<div class="tw"><table><tr>${th}</tr>${body}</table></div>`;
}

function prList(data: ReportData): string {
  if (data.prs.length === 0) return "<p>None.</p>";
  const items = data.prs.map((p) => {
    const link = p.url.startsWith("https://") ? `<a href="${escapeHtml(p.url)}">${escapeHtml(p.url)}</a>` : "(no link recorded)";
    return `<li>${link} ${escapeHtml(p.target)}${p.rule === undefined ? "" : `: ${escapeHtml(p.rule)}`}${p.files.length === 0 ? "" : ` in ${escapeHtml(p.files.join(", "))}`} (${p.issues} issue(s))</li>`;
  });
  return `<ul>${items.join("")}</ul>`;
}

function comparisonBlock(comparison: Comparison): string[] {
  const out = ["<h2>Tonight vs last night</h2>", `<p>${escapeHtml(comparisonSummary(comparison))}</p>`];
  if (comparison.previous !== undefined) {
    const rows = [...comparison.rows, ...comparison.rules.map((r) => ({ ...r, label: `Playbook ${r.label}` })), { label: "Playbook fragile files", tonight: String(comparison.fragile.tonight), last: String(comparison.fragile.last) }];
    out.push(table(["Measure", "Tonight", "Last night"], rows.map((r) => [r.label, r.tonight, r.last]), [1, 2]));
  }
  return out;
}

const INTRO_NONE = "The log has no records for this night.";

function intro(data: ReportData): string {
  if (data.firstTime === undefined) return INTRO_NONE;
  const { zone } = data;
  return `${escapeHtml(zone.stamp(data.firstTime))} to ${escapeHtml(zone.stamp(data.lastTime ?? data.firstTime))} (${formatDuration(data.durationMs)}), from ${data.records} log records. Computed from the log and the ledger; nothing is estimated.`;
}

/** The zone, named once at the top: "Times are IST (UTC+5:30)". The logs and exports are UTC, and so is the hover. */
export function zoneLine(data: ReportData): string {
  return `${data.zone.note(data.firstTime, data.lastTime)}. Hover a time to see it in UTC. The log files (runs/${data.date}.jsonl and the exports) stay in UTC.`;
}

function exportList(data: ReportData): string[] {
  if (data.exports.length === 0) return [];
  const items = data.exports.map((e) => {
    const what = e.state === "error" ? `failed: ${e.error ?? "unknown error"}` : e.state === "working" ? `the working log, kept as it is (${e.records} records)` : `written (${e.records} records)`;
    return `${e.format} runs/${e.file}: ${what}`;
  });
  return ["<h2>Log files</h2>", list(items)];
}

/**
 * The one-page dashboard: self-contained (inline CSS, SVG and one constant script, no external assets). It opens with
 * what went wrong, then the numbers, the timeline as a graph and the full log. The script only adds filtering and
 * highlighting: without it the graph and every log record are still plain HTML.
 */
export function renderHtml(data: ReportData, discord: DiscordStatus, comparison?: Comparison, parquetExported = false): string {
  const graph = buildGraph(data.log, { interim: data.interim });
  const agents = buildAgentGraph(data.log);
  const agentsHtml = renderAgentGraph(agents, data.zone);
  const h: string[] = [];
  h.push(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy()}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Night shift report ${escapeHtml(data.date)}</title><style>${CSS}</style></head><body><main>`,
  );
  h.push(`<h1>Night shift report ${escapeHtml(data.date)}</h1>`, `<p class="muted">${intro(data)}</p>`, `<p class="muted"><strong>${escapeHtml(zoneLine(data))}</strong></p>`);
  h.push(`<nav aria-label="Jump to"><a href="#wrong">What went wrong</a> <a href="#prs">PRs</a> ${agentsHtml === "" ? "" : '<a href="#agents">Agents</a> '}<a href="#timeline">Timeline</a> <a href="#logs">Actual logs</a> <a href="#download">Download the log</a></nav>`);
  if (data.interim) h.push(`<p class="muted"><strong>${escapeHtml(INTERIM_NOTE)}</strong></p>`);
  h.push('<h2 id="wrong">What went wrong</h2>');
  if (data.wrong.length === 0) h.push('<div class="card fine">Nothing: the night had no early stop, crash, rejection, skip, give-up or wait.</div>');
  for (const s of data.wrong) h.push(`<div class="card wrong"><h3>${escapeHtml(s.title)}</h3>${list(s.items)}</div>`);
  h.push("<h2>Counts</h2>", table(["Measure", "Value"], countRows(data.counts), [1]));
  h.push("<h2>SonarQube open issues</h2>");
  h.push(
    data.sonar.length === 0
      ? '<p class="muted">No SonarQube counts in the log.</p>'
      : table(["Target", "Before", "After", "Fixed in open PRs"], data.sonar.map((s) => [s.target, num(s.before), num(s.after), String(s.inPrs)]), [1, 2, 3]),
    '<p class="muted">SonarQube counts the default branch, so "after" only moves when PRs are merged.</p>',
  );
  h.push('<h2 id="prs">PRs waiting for your approval</h2>', prList(data));
  h.push("<h2>Cost and tokens</h2>", `<p>${escapeHtml(fixSummary(data.usage))}.</p>`);
  h.push(table(["Worker", "Model", "Runs", "Fixes", "Tokens in", "Tokens out", "Cost (notional)"], data.usage.map((u) => [u.worker, u.model, String(u.runs), String(u.fixes), String(u.tokensIn), String(u.tokensOut), money(u.cost)]), [2, 3, 4, 5, 6]));
  h.push(`<p class="muted">Total: ${data.totals.tokensIn} tokens in, ${data.totals.tokensOut} tokens out, ${money(data.totals.cost)}.</p>`);
  if (comparison !== undefined) h.push(...comparisonBlock(comparison));
  if (agentsHtml !== "") h.push(agentsHtml);
  h.push('<h2 id="timeline">Timeline</h2>', renderGraph(graph, data.zone));
  h.push(renderLog(data.log, graph, data.date, data.zone, agents), renderDownloads(data.log, data.date, parquetExported));
  h.push(...exportList(data));
  h.push(`<h2>Notifications</h2><p>Discord: ${escapeHtml(discord.state)}${discord.detail === "" ? "" : ` (${escapeHtml(discord.detail)})`}.</p>`);
  h.push(`<script>${PAGE_SCRIPT}</script></main></body></html>`);
  return h.join("\n");
}
