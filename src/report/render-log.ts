import type { AgentGraph } from "./agent-graph.js";
import { createHash } from "node:crypto";
import type { LogRecord } from "../log/run-logger.js";
import { formatDuration } from "./compute.js";
import { dateOnChange, escapeHtml, timeHtml } from "./escape.js";
import { LOG_FIELDS, exportRecord } from "../log/formats.js";
import { graphNodeOfRecord } from "./graph-index.js";
import type { GraphModel } from "./graph.js";
import { recordIsProblem } from "./milestones.js";
import { money } from "./render-md.js";
import type { ReportZone } from "./zone.js";

/**
 * The log formats the browser can make, as plain functions of the page's records (an array of objects). They produce,
 * byte for byte, what `renderText`, `renderJson`, `renderJsonl` and `renderCsv` write on the server; the tests run this
 * very text and compare. A constant: no log text is ever put into it.
 */
export const FORMAT_SCRIPT = `var NL_FIELDS=${JSON.stringify(LOG_FIELDS)};
function nlPick(r){var o={};NL_FIELDS.forEach(function(f){if(r[f]!==undefined&&r[f]!==null){o[f]=r[f];}});return o;}
function nlText(rs){return rs.map(function(r){var keys=r.issueKeys.length===0?"-":r.issueKeys.join(",");var detail=r.detail===undefined?"":" | "+r.detail;var worker=r.worker===undefined?"":" worker="+r.worker+(r.model===undefined?"":"/"+r.model);var tokens=r.tokensIn===undefined&&r.tokensOut===undefined?"":" tokens="+(r.tokensIn||0)+"/"+(r.tokensOut||0);var open=r.openIssues===undefined?"":" open_issues="+r.openIssues;return r.time+" ["+r.agent+"] target="+r.target+" issues="+keys+" step="+r.step+" outcome="+r.outcome+" duration="+r.durationMs+"ms cost=$"+r.cost.toFixed(4)+worker+tokens+open+detail+"\\n";}).join("");}
function nlJson(rs){return JSON.stringify(rs.map(nlPick),null,2)+"\\n";}
function nlJsonl(rs){return rs.map(function(r){return JSON.stringify(nlPick(r))+"\\n";}).join("");}
function nlCell(t){var i=0;while(i<t.length&&t.charAt(i)===" "){i++;}var c=t.charAt(i);if(c==="="||c==="+"||c==="-"||c==="@"||c==="\\t"||c==="\\r"){t="'"+t;}return /[",\\r\\n]/.test(t)?'"'+t.split('"').join('""')+'"':t;}
function nlCsv(rs){var rows=[NL_FIELDS.join(",")];rs.forEach(function(r){rows.push(NL_FIELDS.map(function(f){var v=r[f];if(f==="issueKeys"){return nlCell(JSON.stringify(v));}if(v===undefined||v===null){return "";}return typeof v==="number"?String(v):nlCell(String(v));}).join(","));});return rows.map(function(x){return x+"\\r\\n";}).join("");}
`;

/**
 * The page's only script. It is a constant: no log text is ever put into it (the records sit in a JSON data block that
 * the script parses). It reveals the filter form and the format chooser, filters the rows by their data attributes and
 * text, highlights the records of a clicked graph node, and makes the Text, JSON, JSONL and CSV downloads in the browser.
 * Without it the graph and the log are plain HTML.
 */
export const PAGE_SCRIPT = `(function(){
${FORMAT_SCRIPT}var log=document.getElementById("log");
if(!log){return;}
var box=document.getElementById("logbox");
var rows=Array.prototype.slice.call(log.children);
var form=document.getElementById("lf");
var q=document.getElementById("lq");
var sel={agent:document.getElementById("la"),target:document.getElementById("lt"),outcome:document.getElementById("lo")};
var prob=document.getElementById("lp");
var shown=document.getElementById("shown");
var texts=null;
function text(i){if(texts===null){texts=rows.map(function(li){return li.textContent.toLowerCase();});}return texts[i];}
function apply(){
var needle=q.value.toLowerCase();var n=0;
rows.forEach(function(li,i){
var ok=(!sel.agent.value||li.getAttribute("data-agent")===sel.agent.value)&&(!sel.target.value||li.getAttribute("data-target")===sel.target.value)&&(!sel.outcome.value||li.getAttribute("data-outcome")===sel.outcome.value)&&(!prob.checked||li.hasAttribute("data-problem"))&&(needle===""||text(i).indexOf(needle)>=0);
li.hidden=!ok;if(ok){n++;}
});
shown.textContent="showing "+n+" of "+rows.length+" records";
}
function reset(){q.value="";sel.agent.value="";sel.target.value="";sel.outcome.value="";prob.checked=false;apply();}
function highlight(id){
rows.forEach(function(li){li.classList.toggle("hl",li.getAttribute("data-node")===id||li.getAttribute("data-turn")===id);});
var first=log.querySelector(".hl");
if(first&&first.hidden){reset();}
}
if(form){
form.hidden=false;
form.addEventListener("submit",function(e){e.preventDefault();});
form.addEventListener("input",apply);
form.addEventListener("change",apply);
document.getElementById("lr").addEventListener("click",reset);
}
var xf=document.getElementById("xf");
if(xf){
xf.hidden=false;
var xfmt=document.getElementById("xfmt");var xsel=document.getElementById("xsel");var xdl=document.getElementById("xdl");var xpl=document.getElementById("xpl");
var MAKE={text:[nlText,"log","text/plain"],json:[nlJson,"json","application/json"],jsonl:[nlJsonl,"jsonl","application/x-ndjson"],csv:[nlCsv,"csv","text/csv"]};
var chosen=function(){var all=JSON.parse(document.getElementById("logdata").textContent);if(xsel.value!=="filtered"){return all;}return all.filter(function(r,i){return !rows[i].hidden;});};
var sync=function(){xdl.disabled=xfmt.value==="parquet"&&!xpl;};
var save=function(){
if(xfmt.value==="parquet"){if(xpl){xpl.click();}return;}
var m=MAKE[xfmt.value];
var url=URL.createObjectURL(new Blob([m[0](chosen())],{type:m[2]+";charset=utf-8"}));
var a=document.createElement("a");a.href=url;a.download=xf.getAttribute("data-date")+(xsel.value==="filtered"?"-filtered":"")+"."+m[1];
document.body.appendChild(a);a.click();document.body.removeChild(a);
setTimeout(function(){URL.revokeObjectURL(url);},1000);
};
xfmt.addEventListener("change",sync);xdl.addEventListener("click",save);xf.addEventListener("submit",function(e){e.preventDefault();});sync();
}
document.addEventListener("click",function(e){
var a=e.target&&e.target.closest?e.target.closest("a[data-node]"):null;
if(!a){return;}
if(box){box.open=true;}
highlight(a.getAttribute("data-node"));
});
function fromHash(){
var m=/^#r(\\d+)$/.exec(location.hash);
if(!m){return;}
var li=document.getElementById("r"+m[1]);
if(li){if(box){box.open=true;}if(!li.classList.contains("hl")){highlight(li.getAttribute("data-node")||"");}li.scrollIntoView();}
}
window.addEventListener("hashchange",fromHash);
fromHash();
})();`;

/** The Content-Security-Policy that lets only that script run: nothing from the log can add another. */
export function contentSecurityPolicy(): string {
  const hash = createHash("sha256").update(PAGE_SCRIPT).digest("base64");
  return `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'`;
}

const durationText = (ms: number): string => (ms <= 0 ? "" : ms < 1000 ? `${ms}ms` : formatDuration(ms));

function extras(r: LogRecord): string {
  const parts: string[] = [];
  if (r.issueKeys.length > 0) parts.push(`issues ${r.issueKeys.join(", ")}`);
  if (r.worker !== undefined) parts.push(`worker ${r.worker}${r.model === undefined ? "" : `/${r.model}`}`);
  if (r.tokensIn !== undefined || r.tokensOut !== undefined) parts.push(`tokens ${r.tokensIn ?? 0}/${r.tokensOut ?? 0}`);
  if (r.openIssues !== undefined) parts.push(`open issues ${r.openIssues}`);
  return parts.length === 0 ? "" : `<div class="rx">${escapeHtml(parts.join(" · "))}</div>`;
}

/** One record as a list item with a stable id (`r<position in the night>`) and the data attributes the filters read. */
export function recordHtml(r: LogRecord, index: number, node: string | undefined, zone: ReportZone, date: string, turn?: string): string {
  const attrs = [`id="r${index + 1}"`, `data-agent="${escapeHtml(r.agent)}"`, `data-target="${escapeHtml(r.target)}"`, `data-outcome="${escapeHtml(r.outcome)}"`];
  if (recordIsProblem(r)) attrs.push("data-problem");
  if (node !== undefined) attrs.push(`data-node="${node}"`);
  if (turn !== undefined) attrs.push(`data-turn="${turn}"`);
  const cost = r.cost > 0 ? ` <span class="rc">${money(r.cost)}</span>` : "";
  const duration = durationText(r.durationMs);
  const detail = r.detail === undefined || r.detail === "" ? "" : `<pre class="rd">${escapeHtml(r.detail)}</pre>`;
  return (
    `<li class="rec" ${attrs.join(" ")}><div class="rh"><span class="rt">${timeHtml(zone, r.time, date)}</span> <b>${escapeHtml(r.agent)}</b> ` +
    `<span class="rg">${escapeHtml(r.target)}</span> <span class="rs">${escapeHtml(r.step)}</span> <span class="ro">${escapeHtml(r.outcome)}</span>` +
    `${duration === "" ? "" : ` <span class="rm">${duration}</span>`}${cost}</div>${extras(r)}${detail}</li>`
  );
}

function options(label: string, values: readonly string[]): string {
  return `<option value="">${escapeHtml(label)}</option>${values.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("")}`;
}

const distinct = (values: readonly string[]): string[] => [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The "Actual logs" section: every record, in order, in a details element that starts closed. */
export function renderLog(records: readonly LogRecord[], graph: GraphModel, date: string, zone: ReportZone, agents: AgentGraph): string {
  const owner = graphNodeOfRecord(graph);
  const turns = new Map(agents.turns.flatMap((t) => t.records.map((index): [number, string] => [index, t.id])));
  const dateOf = dateOnChange(zone);
  const n = records.length;
  const form =
    `<form id="lf" class="filters" hidden><label>Search <input type="search" id="lq" autocomplete="off"></label> ` +
    `<label>Agent <select id="la">${options("all", distinct(records.map((r) => r.agent)))}</select></label> ` +
    `<label>Target <select id="lt">${options("all", distinct(records.map((r) => r.target)))}</select></label> ` +
    `<label>Outcome <select id="lo">${options("all", distinct(records.map((r) => r.outcome)))}</select></label> ` +
    `<label><input type="checkbox" id="lp"> problems only</label> <button type="button" id="lr">Reset</button></form>`;
  return (
    `<h2 id="logs">Actual logs</h2>` +
    `<details id="logbox"><summary>${n} log record${n === 1 ? "" : "s"}, in order (click to open)</summary>` +
    `<p class="muted">Every record of the night${records[0] === undefined ? "" : `, from ${escapeHtml(zone.stamp(records[0].time))}`}. ${escapeHtml(zone.note(records[0]?.time, records.at(-1)?.time))}; hover a time for UTC. The log files and exports stay in UTC. The raw file: <a href="${escapeHtml(date)}.jsonl">${escapeHtml(date)}.jsonl</a> (next to this report).</p>` +
    `${form}<p id="shown" class="muted" aria-live="polite">showing ${n} of ${n} records</p>` +
    `<ol class="log" id="log">${records.map((r, i) => recordHtml(r, i, owner.get(i), zone, dateOf(r.time), turns.get(i))).join("")}</ol></details>`
  );
}

/** The records as a JSON data block: `<` and `>` are escaped, so nothing in a log line can close the element. A data block is not a script to the CSP. */
function dataBlock(records: readonly LogRecord[]): string {
  const json = JSON.stringify(records.map((r) => exportRecord(r, (text) => text))).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return `<script type="application/json" id="logdata">${json}</script>`;
}

/**
 * The download chooser. Text, JSON, JSONL and CSV are made by the page's script from the embedded records (all of
 * them or the ones the filters leave); Parquet is a file the export wrote, so the page links it when it exists and
 * otherwise shows the command that makes it.
 */
export function renderDownloads(records: readonly LogRecord[], date: string, parquetExported: boolean): string {
  const safe = escapeHtml(date);
  const command = `npm run logs -- --date ${safe} --format parquet`;
  const parquet = parquetExported
    ? `Parquet: <a id="xpl" href="${safe}.parquet" download>${safe}.parquet</a> (typed columns, UTC timestamps; written by the night's export, next to this report).`
    : `Parquet is not in the browser and ${safe}.parquet does not exist yet. Make it with <code>${command}</code>.`;
  return (
    `<h2 id="download">Download the log</h2>` +
    `<p class="muted">Every format holds the same records and fields, so you can load the night into your own tools.</p>` +
    `<form id="xf" class="filters" data-date="${safe}" hidden><label>Format <select id="xfmt"><option value="text">Text</option><option value="json">JSON</option><option value="jsonl">JSONL</option><option value="csv">CSV</option><option value="parquet">Parquet</option></select></label> ` +
    `<label>Records <select id="xsel"><option value="all">all (${records.length})</option><option value="filtered">filtered (what the log above shows)</option></select></label> ` +
    `<button type="button" id="xdl">Download</button></form>` +
    `<p class="muted" id="xpq">${parquet} Text, JSON, JSONL and CSV are made in your browser from this page's own records, times in UTC.</p>` +
    `<ul><li><b>CSV</b>: Excel, Google Sheets, or a database import.</li><li><b>JSONL</b>: log systems that read one record per line, or jq.</li><li><b>JSON</b>: scripts and web tools; one array.</li><li><b>Parquet</b>: DuckDB, pandas, Spark and data warehouses.</li><li><b>Text</b>: reading, or grep.</li></ul>${dataBlock(records)}`
  );
}
