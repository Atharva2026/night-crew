import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { PlaybookSnapshot } from "../playbook/playbook.js";
import type { ReportData } from "./compute.js";

/** What a night leaves behind for the next one to compare with: the report's counts and the playbook as it stood. */
export type NightSnapshot = {
  date: string;
  counts: Record<string, number>;
  cost: number;
  playbook: PlaybookSnapshot;
};

export type ComparisonRow = { label: string; tonight: string; last: string };

/** The "Tonight vs last night" block. `previous` is undefined on the first night. */
export type Comparison = { previous: string | undefined; rows: ComparisonRow[]; rules: ComparisonRow[]; fragile: { tonight: number; last: number } };

export const snapshotPath = (runsDir: string, date: string): string => join(runsDir, `${date}-snapshot.json`);

export const FIRST_NIGHT = "first night, nothing to compare";

const MEASURES: [string, (d: ReportData) => number][] = [
  ["Fixed", (d) => d.counts.fixed],
  ["PRs ready for approval", (d) => d.counts.prsReady],
  ["Rejected", (d) => d.counts.rejected],
  ["Skipped", (d) => d.counts.skipped],
  ["Gave up", (d) => d.counts.gaveUp],
  ["Regressions", (d) => d.counts.regressions],
  ["Retries used", (d) => d.counts.retriesUsed],
];

export function snapshotOf(data: ReportData, playbook: PlaybookSnapshot): NightSnapshot {
  return { date: data.date, counts: Object.fromEntries(MEASURES.map(([label, pick]) => [label, pick(data)])), cost: data.totals.cost, playbook };
}

function isSnapshot(value: unknown): value is NightSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<NightSnapshot>;
  return typeof v.date === "string" && typeof v.counts === "object" && v.counts !== null && typeof v.cost === "number" && typeof v.playbook === "object" && v.playbook !== null && Array.isArray(v.playbook.rules) && Array.isArray(v.playbook.files);
}

/** The snapshot saved for exactly `date`, or undefined when there is none or it is torn or unreadable. */
export function loadSnapshot(runsDir: string, date: string): NightSnapshot | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(snapshotPath(runsDir, date), "utf8"));
    return isSnapshot(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The newest snapshot of a night before `date`, or undefined (first night, or none readable). */
export function loadPrevious(runsDir: string, date: string): NightSnapshot | undefined {
  if (!existsSync(runsDir)) return undefined;
  const dates = readdirSync(runsDir)
    .map((name) => /^(\d{4}-\d{2}-\d{2})-snapshot\.json$/.exec(name)?.[1])
    .filter((d): d is string => d !== undefined && d < date)
    .sort((a, b) => b.localeCompare(a));
  for (const d of dates) {
    const snapshot = loadSnapshot(runsDir, d); // a torn or unreadable snapshot: try the night before
    if (snapshot !== undefined) return snapshot;
  }
  return undefined;
}

const percent = (rate: number | undefined): string => (rate === undefined ? "n/a" : `${Math.round(rate * 100)}%`);

const ruleCell = (row: PlaybookSnapshot["rules"][number] | undefined): string =>
  row === undefined ? "no data" : `${row.successes}/${row.attempts} fixed (${percent(row.successRate)})${row.deprioritized ? ", put last" : ""}`;

/** Tonight's numbers beside the previous night's, and the playbook's per-rule movement. */
export function compare(tonight: NightSnapshot, previous: NightSnapshot | undefined): Comparison {
  const rows: ComparisonRow[] = [
    ...Object.keys(tonight.counts).map((label) => ({ label, tonight: String(tonight.counts[label] ?? 0), last: previous === undefined ? "n/a" : String(previous.counts[label] ?? 0) })),
    { label: "Cost (notional)", tonight: `$${tonight.cost.toFixed(2)}`, last: previous === undefined ? "n/a" : `$${previous.cost.toFixed(2)}` },
  ];
  const ruleNames = [...new Set([...tonight.playbook.rules.map((r) => r.rule), ...(previous?.playbook.rules.map((r) => r.rule) ?? [])])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const rules = ruleNames.map((rule) => ({
    label: rule,
    tonight: ruleCell(tonight.playbook.rules.find((r) => r.rule === rule)),
    last: previous === undefined ? "n/a" : ruleCell(previous.playbook.rules.find((r) => r.rule === rule)),
  }));
  const fragile = (s: NightSnapshot | undefined): number => s?.playbook.files.filter((f) => f.fragile).length ?? 0;
  return { previous: previous?.date, rows, rules, fragile: { tonight: fragile(tonight), last: fragile(previous) } };
}

/** The block as plain lines (the Markdown renderer prints them as a list, the HTML one as a table). */
export function comparisonSummary(c: Comparison): string {
  return c.previous === undefined ? `This is the ${FIRST_NIGHT}.` : `Compared with the night of ${c.previous}.`;
}
