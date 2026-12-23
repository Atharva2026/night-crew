import { comparisonSummary, type Comparison } from "./compare.js";
import { dateOnChange } from "./escape.js";
import { fixSummary, formatDuration, type Counts, type ReportData } from "./compute.js";

export const ratio = (r: { ok: number; total: number }): string => `${r.ok}/${r.total}`;

/** The counts, in the order and wording both report formats print them. */
export function countRows(c: Counts): [string, string][] {
  return [
    ["Fixed (committed fixes)", String(c.fixed)],
    ["Tests green", ratio(c.testsGreen)],
    ["SonarQube gate passed", ratio(c.gatePassed)],
    ["Regressions (tests, lint or new SonarQube issues)", String(c.regressions)],
    ["Rejected", String(c.rejected)],
    ["Skipped", String(c.skipped)],
    ["Gave up", String(c.gaveUp)],
    ["PRs opened", String(c.prsOpened)],
    ["PRs ready for approval", String(c.prsReady)],
    ["Retries used", String(c.retriesUsed)],
    ["Issues not queued by Triage", String(c.notQueued)],
    ["Of those, needing you (.github/ or scripts/)", String(c.needsYou)],
  ];
}

export const money = (n: number): string => `$${n.toFixed(4)}`;

export const num = (n: number | undefined): string => (n === undefined ? "n/a" : String(n));

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll(/\s+/g, " ");

function table(head: string[], rows: string[][]): string[] {
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)];
}

export type DiscordStatus = { state: "sent" | "skipped" | "failed"; detail: string };

export const INTERIM_NOTE = "Interim report of a running shift: the shift has not ended, so these numbers are what the log holds so far.";

/** The Markdown report. It opens with what went wrong. */
export function renderMarkdown(data: ReportData, discord: DiscordStatus, comparison?: Comparison): string {
  const out: string[] = [`# Night shift report ${data.date}`, ""];
  out.push(
    data.firstTime === undefined
      ? "The log has no records for this night."
      : `From ${data.zone.stamp(data.firstTime)} to ${data.zone.stamp(data.lastTime ?? data.firstTime)} (${formatDuration(data.durationMs)}), from ${data.records} log records. Everything below is computed from \`runs/${data.date}.jsonl\` and the ledger; nothing is estimated.`,
    "",
    `**${data.zone.note(data.firstTime, data.lastTime)}.** The log files (\`runs/${data.date}.jsonl\` and the exports) stay in UTC.`,
    "",
    "## What went wrong",
    "",
  );
  if (data.interim) out.splice(2, 0, INTERIM_NOTE, "");
  if (data.wrong.length === 0) {
    out.push("Nothing: the night had no early stop, crash, rejection, skip, give-up or wait.", "");
  }
  for (const section of data.wrong) {
    out.push(`### ${section.title}`, "", ...section.items.map((i) => `- ${i}`), "");
  }
  out.push("## Counts", "", ...table(["Measure", "Value"], countRows(data.counts).map(([k, v]) => [k, v])), "");
  out.push("## SonarQube open issues", "");
  out.push(
    ...(data.sonar.length === 0
      ? ["No SonarQube counts in the log."]
      : table(
          ["Target", "Before", "After", "Fixed in open PRs"],
          data.sonar.map((s) => [s.target, num(s.before), num(s.after), String(s.inPrs)]),
        )),
    "",
    "SonarQube counts the default branch, so \"after\" only moves when PRs are merged; the issues fixed in open PRs are listed beside it.",
    "",
  );
  out.push("## PRs waiting for your approval", "");
  out.push(
    ...(data.prs.length === 0
      ? ["None."]
      : data.prs.map((p) => `- [${p.url === "" ? "(no link recorded)" : p.url}](${p.url}) ${p.target}${p.rule === undefined ? "" : `: ${p.rule}`}${p.files.length === 0 ? "" : ` in ${p.files.join(", ")}`} (${p.issues} issue(s))`)),
    "",
  );
  out.push("## Cost and tokens", "", `${fixSummary(data.usage)}.`, "");
  out.push(
    ...table(
      ["Worker", "Model", "Runs", "Fixes", "Tokens in", "Tokens out", "Cost (notional)"],
      data.usage.map((u) => [u.worker, u.model, String(u.runs), String(u.fixes), String(u.tokensIn), String(u.tokensOut), money(u.cost)]),
    ),
    "",
    `Total: ${data.totals.tokensIn} tokens in, ${data.totals.tokensOut} tokens out, ${money(data.totals.cost)}.`,
    "",
  );
  if (comparison !== undefined) {
    out.push("## Tonight vs last night", "", comparisonSummary(comparison), "");
    if (comparison.previous !== undefined) {
      out.push(...table(["Measure", "Tonight", "Last night"], [...comparison.rows, ...comparison.rules.map((r) => ({ ...r, label: `Playbook ${r.label}` })), { label: "Playbook fragile files", tonight: String(comparison.fragile.tonight), last: String(comparison.fragile.last) }].map((r) => [r.label, r.tonight, r.last])), "");
    }
  }
  out.push("## Timeline", "", "The HTML report next to this file has the timeline as a graph of connected nodes and the full log of every record (\"Actual logs\"); this list is the short form.", `${data.zone.note(data.firstTime, data.lastTime)}; the date shows when it changes at midnight.`, "");
  const shown = data.timeline.slice(0, 200);
  const dateOf = dateOnChange(data.zone);
  out.push(...shown.map((e) => `- ${dateOf(e.time) === "" ? data.zone.clock(e.time, true) : data.zone.stamp(e.time)} ${e.label}`));
  if (data.timeline.length > shown.length) out.push(`- … and ${data.timeline.length - shown.length} more event(s) in the log`);
  if (data.exports.length > 0) {
    out.push("", "## Log files", "");
    out.push(...data.exports.map((e) => `- ${e.format} \`runs/${e.file}\`: ${e.state === "error" ? `failed: ${e.error ?? "unknown error"}` : e.state === "working" ? `the working log, kept as it is (${e.records} records)` : `written (${e.records} records)`}`));
  }
  out.push("", "## Notifications", "", `Discord: ${discord.state}${discord.detail === "" ? "" : ` (${discord.detail})`}.`, "");
  return out.join("\n");
}
