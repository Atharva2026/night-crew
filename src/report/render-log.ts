import { createHash } from "node:crypto";
import type { LogRecord } from "../log/run-logger.js";
import { formatDuration } from "./compute.js";
import { clockTime, escapeHtml } from "./escape.js";
import { graphNodeOfRecord } from "./graph-index.js";
import type { GraphModel } from "./graph.js";
import { recordIsProblem } from "./milestones.js";
import { money } from "./render-md.js";

/**
 * The page's only script. It is a constant: no log text is ever put into it. It reveals the filter form, filters the
 * rows by their data attributes and text, and highlights the records of a clicked graph node. Without it the graph and
 * the log are plain HTML.
 */
export const PAGE_SCRIPT = `(function(){
var log=document.getElementById("log");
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
rows.forEach(function(li){li.classList.toggle("hl",li.getAttribute("data-node")===id);});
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
if(li){if(box){box.open=true;}highlight(li.getAttribute("data-node")||"");}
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
export function recordHtml(r: LogRecord, index: number, node: string | undefined): string {
  const attrs = [`id="r${index + 1}"`, `data-agent="${escapeHtml(r.agent)}"`, `data-target="${escapeHtml(r.target)}"`, `data-outcome="${escapeHtml(r.outcome)}"`];
  if (recordIsProblem(r)) attrs.push("data-problem");
  if (node !== undefined) attrs.push(`data-node="${node}"`);
  const cost = r.cost > 0 ? ` <span class="rc">${money(r.cost)}</span>` : "";
  const duration = durationText(r.durationMs);
  const detail = r.detail === undefined || r.detail === "" ? "" : `<pre class="rd">${escapeHtml(r.detail)}</pre>`;
  return (
    `<li class="rec" ${attrs.join(" ")}><div class="rh"><span class="rt">${clockTime(r.time)}</span> <b>${escapeHtml(r.agent)}</b> ` +
    `<span class="rg">${escapeHtml(r.target)}</span> <span class="rs">${escapeHtml(r.step)}</span> <span class="ro">${escapeHtml(r.outcome)}</span>` +
    `${duration === "" ? "" : ` <span class="rm">${duration}</span>`}${cost}</div>${extras(r)}${detail}</li>`
  );
}

function options(label: string, values: readonly string[]): string {
  return `<option value="">${escapeHtml(label)}</option>${values.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("")}`;
}

const distinct = (values: readonly string[]): string[] => [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** The "Actual logs" section: every record, in order, in a details element that starts closed. */
export function renderLog(records: readonly LogRecord[], graph: GraphModel, date: string): string {
  const owner = graphNodeOfRecord(graph);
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
    `<p class="muted">Every record of the night, times in UTC. The raw file: <a href="${escapeHtml(date)}.jsonl">${escapeHtml(date)}.jsonl</a> (next to this report).</p>` +
    `${form}<p id="shown" class="muted" aria-live="polite">showing ${n} of ${n} records</p>` +
    `<ol class="log" id="log">${records.map((r, i) => recordHtml(r, i, owner.get(i))).join("")}</ol></details>`
  );
}
