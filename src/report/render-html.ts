import { comparisonSummary, type Comparison } from "./compare.js";
import { fixSummary, formatDuration, type ReportData, type TimelineKind } from "./compute.js";
import { INTERIM_NOTE, countRows, money, num, type DiscordStatus } from "./render-md.js";

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const COLORS: Record<TimelineKind, string> = { start: "#4a90d9", end: "#4a90d9", fix: "#2e9e5b", pr: "#1b7a43", bad: "#d64545", wait: "#e0a030", switch: "#8e5bd6", stop: "#a01818", target: "#7a8794" };

const WAIT_COLORS = { model: "#f3d9a4", network: "#b9d6f2", sonar: "#dcdcdc" };

const CSS = `
body{font:14px/1.45 system-ui,sans-serif;margin:0;background:#f4f5f7;color:#1c2330}
main{max-width:980px;margin:0 auto;padding:20px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:22px 0 8px;border-bottom:1px solid #d5d9e0;padding-bottom:4px}h3{font-size:14px;margin:12px 0 4px}
.card{background:#fff;border:1px solid #d5d9e0;border-radius:6px;padding:10px 14px;margin:8px 0}
.wrong{border-left:5px solid #d64545}.fine{border-left:5px solid #2e9e5b}
ul{margin:4px 0;padding-left:20px}table{border-collapse:collapse;width:100%;background:#fff}th,td{border:1px solid #d5d9e0;padding:4px 8px;text-align:left;vertical-align:top}th{background:#eceff3}
.num{text-align:right;font-variant-numeric:tabular-nums}.muted{color:#5b6573}code{background:#eceff3;padding:0 3px;border-radius:3px}
svg{width:100%;height:auto;background:#fff;border:1px solid #d5d9e0;border-radius:6px}
`;

const list = (items: string[]): string => `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</ul>`;

function table(head: string[], rows: string[][], numeric: number[] = []): string {
  const th = head.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c, i) => `<td${numeric.includes(i) ? ' class="num"' : ""}>${escapeHtml(c)}</td>`).join("")}</tr>`).join("");
  return `<table><tr>${th}</tr>${body}</table>`;
}

/** An inline SVG: the night as a horizontal axis with wait spans, fallback periods and one tick per event. */
export function timelineSvg(data: ReportData): string {
  const width = 960;
  const height = 150;
  const left = 20;
  const right = width - 20;
  if (data.firstTime === undefined || data.lastTime === undefined) return `<svg viewBox="0 0 ${width} 40" role="img" aria-label="empty timeline"><text x="${left}" y="24" fill="#5b6573">no records</text></svg>`;
  const start = Date.parse(data.firstTime);
  const span = Math.max(1, Date.parse(data.lastTime) - start);
  const x = (iso: string): number => left + ((Date.parse(iso) - start) / span) * (right - left);
  const parts: string[] = [`<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="timeline of the night">`];
  for (const f of data.fallbacks) parts.push(`<rect x="${x(f.from).toFixed(1)}" y="30" width="${Math.max(2, x(f.to ?? f.from) - x(f.from)).toFixed(1)}" height="14" fill="#cfe9d6"><title>fallback ${escapeHtml(f.model)}</title></rect>`);
  for (const w of data.waits) parts.push(`<rect x="${x(w.from).toFixed(1)}" y="50" width="${Math.max(2, x(w.to) - x(w.from)).toFixed(1)}" height="14" fill="${WAIT_COLORS[w.kind]}"><title>${w.kind} wait</title></rect>`);
  parts.push(`<line x1="${left}" x2="${right}" y1="90" y2="90" stroke="#9aa4b1"/>`);
  for (const e of data.timeline) {
    const px = x(e.time).toFixed(1);
    const tall = e.kind === "stop" || e.kind === "bad";
    parts.push(`<line x1="${px}" x2="${px}" y1="${tall ? 72 : 80}" y2="100" stroke="${COLORS[e.kind]}" stroke-width="2"><title>${escapeHtml(`${e.time.slice(11, 19)} ${e.label}`)}</title></line>`);
  }
  parts.push(`<text x="${left}" y="124" fill="#5b6573" font-size="11">${escapeHtml(data.firstTime.slice(0, 16).replace("T", " "))}</text>`);
  parts.push(`<text x="${right}" y="124" text-anchor="end" fill="#5b6573" font-size="11">${escapeHtml(data.lastTime.slice(0, 16).replace("T", " "))}</text>`);
  parts.push(`<text x="${left}" y="22" fill="#5b6573" font-size="11">green band: on the fallback worker; orange: waiting for the model; blue: network; grey: SonarQube analysis. Red ticks are failures and stops.</text>`);
  parts.push("</svg>");
  return parts.join("");
}

/** The one-page dashboard: self-contained (inline CSS and SVG, no scripts, no external assets). */
export function renderHtml(data: ReportData, discord: DiscordStatus, comparison?: Comparison): string {
  const h: string[] = [];
  h.push(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Night shift report ${escapeHtml(data.date)}</title><style>${CSS}</style></head><body><main>`);
  h.push(`<h1>Night shift report ${escapeHtml(data.date)}</h1>`);
  h.push(
    `<p class="muted">${data.firstTime === undefined ? "The log has no records for this night." : `${escapeHtml(data.firstTime)} to ${escapeHtml(data.lastTime ?? "")} (${formatDuration(data.durationMs)}), from ${data.records} log records. Computed from the log and the ledger; nothing is estimated.`}</p>`,
  );
  if (data.interim) h.push(`<p class="muted"><strong>${escapeHtml(INTERIM_NOTE)}</strong></p>`);
  h.push("<h2>What went wrong</h2>");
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
  h.push("<h2>PRs waiting for your approval</h2>");
  h.push(
    data.prs.length === 0
      ? "<p>None.</p>"
      : `<ul>${data.prs.map((p) => `<li>${p.url.startsWith("https://") ? `<a href="${escapeHtml(p.url)}">${escapeHtml(p.url)}</a>` : "(no link recorded)"} ${escapeHtml(p.target)}${p.rule === undefined ? "" : `: ${escapeHtml(p.rule)}`}${p.files.length === 0 ? "" : ` in ${escapeHtml(p.files.join(", "))}`} (${p.issues} issue(s))</li>`).join("")}</ul>`,
  );
  h.push("<h2>Cost and tokens</h2>", `<p>${escapeHtml(fixSummary(data.usage))}.</p>`);
  h.push(table(["Worker", "Model", "Runs", "Fixes", "Tokens in", "Tokens out", "Cost (notional)"], data.usage.map((u) => [u.worker, u.model, String(u.runs), String(u.fixes), String(u.tokensIn), String(u.tokensOut), money(u.cost)]), [2, 3, 4, 5, 6]));
  h.push(`<p class="muted">Total: ${data.totals.tokensIn} tokens in, ${data.totals.tokensOut} tokens out, ${money(data.totals.cost)}.</p>`);
  if (comparison !== undefined) {
    h.push("<h2>Tonight vs last night</h2>", `<p>${escapeHtml(comparisonSummary(comparison))}</p>`);
    if (comparison.previous !== undefined) {
      const rows = [...comparison.rows, ...comparison.rules.map((r) => ({ ...r, label: `Playbook ${r.label}` })), { label: "Playbook fragile files", tonight: String(comparison.fragile.tonight), last: String(comparison.fragile.last) }];
      h.push(table(["Measure", "Tonight", "Last night"], rows.map((r) => [r.label, r.tonight, r.last]), [1, 2]));
    }
  }
  h.push("<h2>Timeline</h2>", timelineSvg(data));
  const shown = data.timeline.slice(0, 200);
  h.push(`<ul>${shown.map((e) => `<li><span style="color:${COLORS[e.kind]}">&#9679;</span> ${escapeHtml(e.time.slice(11, 19))} ${escapeHtml(e.label)}</li>`).join("")}</ul>`);
  if (data.timeline.length > shown.length) h.push(`<p class="muted">… and ${data.timeline.length - shown.length} more event(s) in the log.</p>`);
  h.push(`<h2>Notifications</h2><p>Discord: ${escapeHtml(discord.state)}${discord.detail === "" ? "" : ` (${escapeHtml(discord.detail)})`}.</p>`);
  h.push("</main></body></html>");
  return h.join("\n");
}
