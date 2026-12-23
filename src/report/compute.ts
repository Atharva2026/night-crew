import { basename } from "node:path";
import type { ExportFile } from "../log/export.js";
import type { LogRecord } from "../log/run-logger.js";
import type { GroupRecord } from "../state/ledger.js";
import { isHistoricNotChecked } from "../verify/test-output.js";
import { SHIFT_AGENT } from "./load.js";
import { UTC_ZONE, type ReportZone } from "./zone.js";

export type StopKind = "circuit_breaker" | "budget" | "wall_clock" | "signal" | "disk_low";

/** Order the early stops are reported in: the breaker is always first. */
const STOP_ORDER: StopKind[] = ["circuit_breaker", "budget", "wall_clock", "signal", "disk_low"];

export const STOP_STEPS: Record<string, StopKind> = { circuit_breaker: "circuit_breaker", budget_stop: "budget", wall_clock_stop: "wall_clock", signal: "signal", disk_stop: "disk_low" };

/** The log line of a breaker trip that only pauses the night (the guard cools down, then goes on). */
export const isBreakerPause = (r: LogRecord): boolean => r.agent === "guard" && r.step === "circuit_breaker" && r.outcome === "cooling_down";

export const STOP_LABEL: Record<StopKind, string> = {
  circuit_breaker: "circuit breaker tripped",
  budget: "cost budget reached",
  wall_clock: "wall-clock limit reached",
  signal: "interrupted by a signal",
  disk_low: "disk nearly full",
};

export type Ratio = { ok: number; total: number };

export type Counts = {
  fixed: number;
  testsGreen: Ratio;
  gatePassed: Ratio;
  regressions: number;
  rejected: number;
  skipped: number;
  gaveUp: number;
  prsOpened: number;
  prsReady: number;
  retriesUsed: number;
  /** Issues Triage never queued (not on the allowlist, off limits, over the caps). */
  notQueued: number;
  /** Of those, issues under `.github/` or `scripts/` that only a human may change. */
  needsYou: number;
};

export type UsageRow = { worker: string; model: string; runs: number; fixes: number; cost: number; tokensIn: number; tokensOut: number };

export type SonarRow = { target: string; before?: number; after?: number; inPrs: number };

export type PrRow = { target: string; url: string; rule?: string; files: string[]; issues: number };

export type TimelineKind = "start" | "end" | "fix" | "pr" | "bad" | "wait" | "switch" | "stop" | "target";

export type TimelineEvent = { time: string; kind: TimelineKind; label: string };

export type WaitSpan = { from: string; to: string; kind: "model" | "network" | "sonar" };

export type FallbackPeriod = { from: string; to?: string; model: string; reason: string; open: boolean };

/** One log file of the export, as the report lists it. */
export type ExportedFile = { format: string; file: string; state: "written" | "working" | "error"; records: number; error?: string };

/** A titled list of lines, in the order the report prints them. */
export type Section = { title: string; items: string[] };

export type ReportData = {
  date: string;
  /** First and last record of the night, ISO, or undefined for an empty night. */
  firstTime?: string;
  lastTime?: string;
  durationMs: number;
  records: number;
  unreadable: number;
  /** True for an interim report: the shift is alive and its log has a start without an end. */
  interim: boolean;
  stops: { kind: StopKind; time: string; detail: string }[];
  /** What went wrong, in print order: stops (breaker first), crashes, rejections, skips, needs you, gave up, waits. */
  wrong: Section[];
  counts: Counts;
  sonar: SonarRow[];
  prs: PrRow[];
  usage: UsageRow[];
  totals: { cost: number; tokensIn: number; tokensOut: number };
  waiting: { modelMs: number; networkMs: number; sonarMs: number; usageLimitWaits: number; networkWaits: number };
  fallbacks: FallbackPeriod[];
  waits: WaitSpan[];
  timeline: TimelineEvent[];
  /** The zone the report shows times in. The log files and exports stay UTC. */
  zone: ReportZone;
  /** The log files the export wrote (or failed to write) at the end of the night. Empty when no formats were exported. */
  exports: ExportedFile[];
  /** Every record of the night in order (the reporter's own lines excluded): the "Actual logs" section and the graph read these. */
  log: LogRecord[];
};

type Group = {
  id: string;
  target: string;
  issueKeys: string[];
  committed: boolean;
  worker?: string;
  model?: string;
  testsLast?: string;
  gateLast?: string;
  regression: boolean;
  retries: number;
  prOpened: boolean;
  prUrl?: string;
  final?: { outcome: string; detail: string };
};

const GROUP_AGENTS = new Set(["fixer", "verifier"]);

export const groupId = (keys: readonly string[]): string => [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(",");

const short = (text: string | undefined, max = 400): string => {
  const flat = (text ?? "").replaceAll(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

function groupOf(groups: Map<string, Group>, r: LogRecord): Group {
  const id = groupId(r.issueKeys);
  let g = groups.get(id);
  if (g === undefined) {
    g = { id, target: r.target, issueKeys: [...r.issueKeys], committed: false, regression: false, retries: 0, prOpened: false };
    groups.set(id, g);
  }
  return g;
}

/** Folds the log lines of one group into its facts. */
function applyToGroup(g: Group, r: LogRecord): void {
  const { step, outcome } = r;
  if (step === "committed" && (outcome === "ok" || outcome === "resumed") && !(r.detail ?? "").startsWith("retry")) {
    if (!g.committed && r.worker !== undefined) {
      g.worker = r.worker;
      if (r.model !== undefined) g.model = r.model;
    }
    g.committed = true;
  } else if (step === "tests") {
    g.testsLast = outcome;
    if (outcome === "failed") g.regression = true;
  } else if (step === "lint" && outcome === "failed") {
    g.regression = true;
  } else if (step === "sonar_verdict") {
    g.gateLast = outcome;
  } else if (step === "sonar_new_issues") {
    g.regression = true;
  } else if (step === "retry" && outcome === "requested") {
    g.retries++;
  } else if (step === "pr_open") {
    g.prOpened = true;
    if (r.detail !== undefined) g.prUrl = r.detail;
  } else if (step === "group_final") {
    g.final = { outcome, detail: r.detail ?? "" };
    if (outcome === "pr_open" && r.detail !== undefined) g.prUrl = r.detail;
  }
}

/**
 * Why a lint step checked nothing, or undefined when it did. New logs say `not_checked`. A log written before that existed
 * recorded the same run as `ok` with `exit N, 0 new problem(s)` for N of 2 or more; it is read the same way, and left unchanged.
 */
function lintNotCheckedReason(r: LogRecord): string | undefined {
  if (r.agent !== "verifier" || r.step !== "lint") return undefined;
  if (r.outcome === "not_checked") return short(r.detail, 300);
  if (isHistoricNotChecked(r.step, r.outcome, r.detail)) return `${short(r.detail, 200)} (the lint exited with 2 or more and listed no problem, so it did not run)`;
  return undefined;
}

type Rejection = { time: string; target: string; by: string; reason: string; keys: number };

const REJECTION_BY: Record<string, string> = { tests: "the tests", lint: "lint", sonar_verdict: "SonarQube", diff_check: "the diff check" };

type Crash = { time: string; resumedAt?: string; detail: string };

/**
 * Starts that never logged an end. One followed by another start is a crash that was resumed. The trailing one is a
 * stop without an end, unless the shift is `running` (checked by the caller): then it is a live run, `interim`.
 */
function crashes(records: readonly LogRecord[], running: boolean): { found: Crash[]; interim: boolean } {
  const found: Crash[] = [];
  let open = false;
  let last = "";
  for (const r of records) {
    if (r.agent === SHIFT_AGENT && r.step === "shift_start") {
      if (open) found.push({ time: last, resumedAt: r.time, detail: "the process died without logging an end (killed, power loss or a crash); the next start resumed from the saved steps" });
      open = true;
    } else if (r.agent === SHIFT_AGENT && r.step === "shift_end") {
      open = false;
    }
    last = r.time;
  }
  if (open && !running) found.push({ time: last, detail: "the log has a start without an end: the shift is still running, or it was killed and not restarted" });
  return { found, interim: open && running };
}

function fallbackPeriods(records: readonly LogRecord[], lastTime: string): FallbackPeriod[] {
  const periods: FallbackPeriod[] = [];
  let open: FallbackPeriod | undefined;
  for (const r of records) {
    if (r.step !== "worker_switch") continue;
    if (r.outcome === "switched_to_fallback" && open === undefined) {
      open = { from: r.time, model: r.model ?? "the fallback", reason: short(r.detail, 300), open: true };
      periods.push(open);
    } else if (r.outcome === "switched_to_primary" && open !== undefined) {
      open.to = r.time;
      open.open = false;
      open = undefined;
    }
  }
  for (const p of periods) p.to ??= lastTime;
  return periods;
}

const targetsOf = (records: readonly LogRecord[]): string[] => [...new Set(records.filter((r) => r.target !== "-" && r.agent !== "reporter").map((r) => r.target))];

function sonarRows(records: readonly LogRecord[], groups: readonly Group[]): SonarRow[] {
  return targetsOf(records).flatMap((target) => {
    const own = records.filter((r) => r.target === target && r.openIssues !== undefined);
    const before = own.find((r) => r.step === "scout_fetch_issues" || (r.step === "sonar_open_issues" && r.outcome === "before"));
    const after = own.findLast((r) => r.step === "sonar_open_issues" && r.outcome === "after");
    const inPrs = groups.filter((g) => g.target === target && g.final?.outcome === "pr_open").reduce((sum, g) => sum + g.issueKeys.length, 0);
    if (before === undefined && after === undefined && inPrs === 0) return [];
    return [{ target, ...(before?.openIssues === undefined ? {} : { before: before.openIssues }), ...(after?.openIssues === undefined ? {} : { after: after.openIssues }), inPrs }];
  });
}

function usageRows(records: readonly LogRecord[], groups: readonly Group[]): UsageRow[] {
  const rows = new Map<string, UsageRow>();
  const row = (worker: string, model: string): UsageRow => {
    const key = `${worker}/${model}`;
    let r = rows.get(key);
    if (r === undefined) {
      r = { worker, model, runs: 0, fixes: 0, cost: 0, tokensIn: 0, tokensOut: 0 };
      rows.set(key, r);
    }
    return r;
  };
  // Only `tirion_run` lines carry spend: `tirion_done` and `retry_run` repeat the same usage.
  for (const r of records) {
    if (r.step !== "tirion_run" || r.worker === undefined || r.outcome.startsWith("waiting_for")) continue;
    const u = row(r.worker, r.model ?? "unknown");
    u.runs++;
    u.cost += r.cost;
    u.tokensIn += r.tokensIn ?? 0;
    u.tokensOut += r.tokensOut ?? 0;
  }
  for (const g of groups) if (g.committed) row(g.worker ?? "unknown", g.model ?? "unknown").fixes++;
  return [...rows.values()].sort((a, b) => b.cost - a.cost || a.worker.localeCompare(b.worker));
}

/** Skips Triage reported, one entry per target and reason (the same issues are reported again by every pass). */
function triageSkips(records: readonly LogRecord[]): { target: string; reason: string; keys: Set<string>; needsYou: boolean; detail: string }[] {
  const map = new Map<string, { target: string; reason: string; keys: Set<string>; needsYou: boolean; detail: string }>();
  for (const r of records) {
    if (r.agent !== "triage" || r.step !== "triage_skipped") continue;
    const reason = /^\d+ issue\(s\): ([^;]*)/.exec(r.detail ?? "")?.[1] ?? short(r.detail, 120);
    const id = `${r.target}|${reason}`;
    const entry = map.get(id) ?? { target: r.target, reason, keys: new Set<string>(), needsYou: false, detail: "" };
    for (const key of r.issueKeys) entry.keys.add(key);
    if (r.outcome === "needs_you") entry.needsYou = true;
    const files = /; files: (.*)$/.exec(r.detail ?? "")?.[1];
    if (files !== undefined && files.length > entry.detail.length) entry.detail = files;
    map.set(id, entry);
  }
  return [...map.values()];
}

function timelineOf(records: readonly LogRecord[], crashList: readonly Crash[], interimAt?: string): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  const add = (time: string, kind: TimelineKind, label: string) => events.push({ time, kind, label });
  for (const r of records) {
    const where = r.target === "-" ? "" : ` ${r.target}`;
    if (r.agent === SHIFT_AGENT && r.step === "shift_start") add(r.time, "start", `shift started (${short(r.detail, 80)})`);
    else if (r.agent === SHIFT_AGENT && r.step === "shift_end") add(r.time, "end", `shift ended: ${r.outcome}`);
    else if (r.agent === SHIFT_AGENT && r.step === "target_start" && r.outcome !== "skipped_unhealthy") add(r.time, "target", `started${where}`);
    else if (r.agent === SHIFT_AGENT && r.step === "target_end") add(r.time, "target", `finished${where}: ${r.outcome}`);
    else if (r.step === "committed" && r.outcome === "ok" && !(r.detail ?? "").startsWith("retry")) add(r.time, "fix", `fix committed${where}`);
    else if (r.agent === "verifier" && r.step === "group_final") add(r.time, r.outcome === "pr_open" ? "pr" : "bad", r.outcome === "pr_open" ? `PR ready${where}` : `${r.outcome}${where}`);
    else if (r.agent === "fixer" && r.step === "group_final") add(r.time, "bad", `${r.outcome}${where}`);
    else if (r.step === "tirion_run" && r.outcome === "waiting_for_model") add(r.time, "wait", `waiting for the model${where}`);
    else if (r.step === "network_wait") add(r.time, "wait", `waiting for the network${where}`);
    else if (r.step === "worker_switch") add(r.time, "switch", `${r.outcome.replaceAll("_", " ")}${r.model === undefined ? "" : ` (${r.model})`}`);
    else if (isBreakerPause(r)) add(r.time, "wait", "circuit breaker paused the shift");
    else if (r.step in STOP_STEPS && ((r.agent === "guard" && r.outcome === "stopped") || r.step === "disk_stop")) add(r.time, "stop", STOP_LABEL[STOP_STEPS[r.step] as StopKind]);
  }
  for (const c of crashList) add(c.time, "bad", "process died");
  if (interimAt !== undefined) add(interimAt, "target", "still running (interim report)");
  return events.sort((a, b) => a.time.localeCompare(b.time));
}

function waitSpans(records: readonly LogRecord[]): WaitSpan[] {
  const kinds: Record<string, WaitSpan["kind"]> = { model_wait: "model", network_wait: "network", sonar_wait: "sonar" };
  const spans: WaitSpan[] = [];
  for (const r of records) {
    const kind = kinds[r.step];
    if (kind === undefined || r.durationMs <= 0) continue;
    // model_wait and sonar_wait are logged when the wait ends; network_wait before it starts.
    const end = r.step === "network_wait" ? Date.parse(r.time) + r.durationMs : Date.parse(r.time);
    spans.push({ from: new Date(end - r.durationMs).toISOString(), to: new Date(end).toISOString(), kind });
  }
  return spans;
}

function wrongSections(args: {
  /** Formats a time in the report's zone, with the date when it is not on the night's first day. */
  clock: (iso: string) => string;
  exportFailures: string[];
  stops: ReportData["stops"];
  crashList: readonly Crash[];
  rejections: Rejection[];
  skipped: { target: string; reason: string; keys: number; where: string }[];
  needsYou: { target: string; reason: string; keys: number; files: string }[];
  gaveUp: { target: string; keys: number; reason: string }[];
  /** Circuit breaker trips that only paused the night. */
  pauses: string[];
  errors: string[];
  unfinished: string[];
  lintWarnings: string[];
  /** Lint steps that checked nothing, one line per target and reason. */
  lintNotChecked: string[];
  waits: { usage: string[]; fallbacks: FallbackPeriod[]; modelMs: number; networkMs: number; sonarMs: number; networkWaits: number };
  unreadable: number;
}): Section[] {
  const { clock } = args;
  const out: Section[] = [];
  const push = (title: string, items: string[]) => {
    if (items.length > 0) out.push({ title, items });
  };
  push(
    "The run stopped early",
    args.stops.map((s) => `${clock(s.time)} ${STOP_LABEL[s.kind]}: ${short(s.detail, 900)}`),
  );
  push("The circuit breaker paused the run", args.pauses);
  push("Run errors", args.errors);
  push(
    "Crashes and resumes",
    args.crashList.map((c) => (c.resumedAt === undefined ? `${clock(c.time)} ${c.detail}` : `${clock(c.time)} the process died; resumed at ${clock(c.resumedAt)}: ${c.detail}`)),
  );
  push(
    "Rejected by SonarQube or the tests",
    args.rejections.map((r) => `${clock(r.time)} ${r.target}: rejected by ${r.by} (${r.keys} issue(s)): ${r.reason}`),
  );
  push("Lint was not checked", args.lintNotChecked);
  push(
    "Skipped",
    args.skipped.map((s) => `${s.target}: ${s.keys} issue(s) ${s.where}: ${s.reason}`),
  );
  push(
    "Needs you (issues under .github/ or scripts/, which only a human may change)",
    args.needsYou.map((s) => `${s.target}: ${s.keys} issue(s): ${s.reason}${s.files === "" ? "" : `; files: ${s.files}`}`),
  );
  push(
    "Gave up",
    args.gaveUp.map((g) => `${g.target}: ${g.keys} issue(s): ${short(g.reason, 700)}`),
  );
  push("New lint warnings (not blocking)", args.lintWarnings);
  push("Left unfinished (they resume on the next start)", args.unfinished);
  const w = args.waits;
  const waitItems = [
    ...(w.usage.length === 0 ? [] : [`${w.usage.length} usage-limit or model-unavailable wait(s): ${w.usage.slice(0, 8).join(" | ")}${w.usage.length > 8 ? ` | and ${w.usage.length - 8} more` : ""}`]),
    ...w.fallbacks.map((f) => `fallback period ${clock(f.from)}–${clock(f.to ?? f.from)}${f.open ? " (still on it at the end)" : ""} on ${f.model} (${formatDuration(Date.parse(f.to ?? f.from) - Date.parse(f.from))}): ${f.reason}`),
    ...(w.modelMs + w.networkMs + w.sonarMs > 0
      ? [`time spent waiting: ${formatDuration(w.modelMs + w.networkMs + w.sonarMs)} (model ${formatDuration(w.modelMs)}, network ${formatDuration(w.networkMs)} over ${w.networkWaits} wait(s), SonarQube analysis ${formatDuration(w.sonarMs)})`]
      : []),
  ];
  push("Waiting on models, networks and analyses", waitItems);
  push("Log export failed (the working log runs/<date>.jsonl is intact)", args.exportFailures);
  push("The log itself", args.unreadable === 0 ? [] : [`${args.unreadable} log line(s) could not be read and are not counted (a torn line after a kill, or a corrupt file)`]);
  return out;
}

/**
 * Everything the report says, computed from the night's log records and the ledger. Nothing is estimated: a
 * number the log does not hold is left out ("n/a"), never guessed.
 */
export function computeReport(input: { date: string; records: readonly LogRecord[]; ledger: readonly GroupRecord[]; unreadable?: number; running?: boolean; zone?: ReportZone; exports?: readonly ExportFile[] }): ReportData {
  const records = input.records.filter((r) => r.agent !== "reporter");
  const zone = input.zone ?? UTC_ZONE;
  const firstDay = records[0] === undefined ? "" : zone.day(records[0].time);
  const clock = (iso: string): string => zone.short(iso, firstDay);
  const exportList = input.exports ?? [];
  const groups = new Map<string, Group>();
  for (const r of records) if (GROUP_AGENTS.has(r.agent) && r.issueKeys.length > 0) applyToGroup(groupOf(groups, r), r);
  const list = [...groups.values()];
  const finals = (outcome: string) => list.filter((g) => g.final?.outcome === outcome);

  const rejections: Rejection[] = [];
  const errors: string[] = [];
  const usage: string[] = [];
  const lintWarnings: string[] = [];
  const lintUnchecked = new Map<string, { target: string; reason: string; keys: Set<string> }>();
  let modelMs = 0;
  let networkMs = 0;
  let sonarMs = 0;
  let networkWaits = 0;
  for (const r of records) {
    const by = REJECTION_BY[r.step];
    if (by !== undefined && GROUP_AGENTS.has(r.agent) && (r.outcome === "failed" || (r.step === "diff_check" && r.outcome === "rejected"))) {
      rejections.push({ time: r.time, target: r.target, by, reason: short(r.detail, 700), keys: r.issueKeys.length });
    }
    const lintReason = lintNotCheckedReason(r);
    if (lintReason !== undefined) {
      const id = `${r.target}\u0000${lintReason}`;
      const entry = lintUnchecked.get(id) ?? { target: r.target, reason: lintReason, keys: new Set<string>() };
      for (const key of r.issueKeys) entry.keys.add(key);
      lintUnchecked.set(id, entry);
    }
    if (r.step === "lint_warnings" && r.agent === "verifier") lintWarnings.push(`${clock(r.time)} ${r.target}: ${short(r.detail, 700)}`);
    if (r.step === "tirion_run" && r.outcome === "waiting_for_model") usage.push(`${clock(r.time)} ${short(r.detail, 160)}`);
    if (r.step === "model_wait") modelMs += r.durationMs;
    if (r.step === "network_wait") {
      networkMs += r.durationMs;
      networkWaits++;
    }
    if (r.step === "sonar_wait") sonarMs += r.durationMs;
    if (r.agent === SHIFT_AGENT && r.step.startsWith("pass_") && r.outcome === "failed") errors.push(`${clock(r.time)} ${r.target}: ${r.step.replace("_", " ")} failed: ${short(r.detail, 400)}`);
    if (r.agent === SHIFT_AGENT && r.step === "shift_end" && r.outcome === "error") errors.push(`${clock(r.time)} the shift ended with an error: ${short(r.detail, 600)}`);
    if (r.step === "identity_missing") errors.push(`${clock(r.time)} ${short(r.detail, 400)}`);
    if (r.step === "preflight" && r.outcome === "preflight_failed") errors.push(`${clock(r.time)} preflight of ${r.worker ?? "a worker"} failed: ${short(r.detail, 400)}`);
  }

  const stops = records
    .filter((r) => r.step in STOP_STEPS && ((r.agent === "guard" && r.outcome === "stopped") || r.step === "disk_stop"))
    .map((r) => ({ kind: STOP_STEPS[r.step] as StopKind, time: r.time, detail: r.detail ?? "" }))
    .sort((a, b) => STOP_ORDER.indexOf(a.kind) - STOP_ORDER.indexOf(b.kind) || a.time.localeCompare(b.time));

  const skippedGroups = finals("skipped").map((g) => ({ target: g.target, reason: short(g.final?.detail, 500), keys: g.issueKeys.length, where: "were skipped by the Verifier" }));
  const triage = triageSkips(records);
  const skipped = [...triage.filter((t) => !t.needsYou).map((t) => ({ target: t.target, reason: t.reason, keys: t.keys.size, where: "were not queued" })), ...skippedGroups];
  const needsYou = triage.filter((t) => t.needsYou).map((t) => ({ target: t.target, reason: t.reason, keys: t.keys.size, files: t.detail }));
  const gaveUp = finals("gave_up").map((g) => ({ target: g.target, keys: g.issueKeys.length, reason: g.final?.detail ?? "" }));

  const lastTime = records.at(-1)?.time ?? "";
  const firstTime = records[0]?.time;
  const fallbacks = fallbackPeriods(records, lastTime);
  const { found: crashList, interim } = crashes(records, input.running === true);
  const known = new Set(groups.keys());
  const unfinished = input.ledger
    .filter((g) => (g.state === "fixing" || g.state === "verifying") && known.has(groupId(g.issueKeys)))
    .map((g) => `${g.target}: ${g.rule} in ${g.files.join(", ")} is ${g.state}`);

  const prs: PrRow[] = finals("pr_open").map((g) => {
    const row = input.ledger.find((l) => groupId(l.issueKeys) === g.id);
    const url = row?.pr?.url ?? g.prUrl ?? "";
    return { target: g.target, url, ...(row === undefined ? {} : { rule: row.rule }), files: row?.files ?? [], issues: g.issueKeys.length };
  });

  const counts: Counts = {
    fixed: list.filter((g) => g.committed).length,
    testsGreen: { ok: list.filter((g) => g.testsLast === "ok").length, total: list.filter((g) => g.testsLast !== undefined).length },
    gatePassed: { ok: list.filter((g) => g.gateLast === "ok").length, total: list.filter((g) => g.gateLast !== undefined).length },
    regressions: list.filter((g) => g.regression).length,
    rejected: finals("rejected").length,
    skipped: skippedGroups.length,
    gaveUp: gaveUp.length,
    prsOpened: list.filter((g) => g.prOpened).length,
    prsReady: prs.length,
    retriesUsed: list.reduce((sum, g) => sum + g.retries, 0),
    notQueued: triage.reduce((sum, t) => sum + t.keys.size, 0),
    needsYou: triage.filter((t) => t.needsYou).reduce((sum, t) => sum + t.keys.size, 0),
  };

  const usageList = usageRows(records, list);
  const waiting = { modelMs, networkMs, sonarMs, usageLimitWaits: usage.length, networkWaits };
  const waits = waitSpans(records);
  return {
    date: input.date,
    ...(firstTime === undefined ? {} : { firstTime }),
    ...(firstTime === undefined ? {} : { lastTime }),
    durationMs: firstTime === undefined ? 0 : Date.parse(lastTime) - Date.parse(firstTime),
    records: records.length,
    unreadable: input.unreadable ?? 0,
    stops,
    zone,
    exports: exportList.map((e) => ({ format: e.format, file: basename(e.path), state: e.state, records: e.records, ...(e.error === undefined ? {} : { error: e.error }) })),
    wrong: wrongSections({ clock, exportFailures: exportList.filter((e) => e.state === "error").map((e) => `${e.format}: ${basename(e.path)} was not written: ${short(e.error, 400)}`), stops, pauses: records.filter(isBreakerPause).map((r) => `${clock(r.time)} ${short(r.detail, 900)}`), crashList, rejections, skipped, needsYou, gaveUp, errors, unfinished, lintWarnings, lintNotChecked: [...lintUnchecked.values()].map((e) => `${e.target}: lint was not checked for ${e.keys.size} issue(s): ${e.reason}`), waits: { usage, fallbacks, modelMs, networkMs, sonarMs, networkWaits }, unreadable: input.unreadable ?? 0 }),
    counts,
    sonar: sonarRows(records, list),
    prs,
    usage: usageList,
    totals: { cost: usageList.reduce((s, u) => s + u.cost, 0), tokensIn: usageList.reduce((s, u) => s + u.tokensIn, 0), tokensOut: usageList.reduce((s, u) => s + u.tokensOut, 0) },
    waiting,
    fallbacks,
    waits,
    interim,
    timeline: timelineOf(records, crashList, interim ? lastTime : undefined),
    log: records,
  };
}

/** "12 fixes by claude-sonnet, 3 by local gemma4:12b while the primary was unavailable", from the usage rows. */
export function fixSummary(usage: readonly UsageRow[]): string {
  const parts = usage
    .filter((u) => u.fixes > 0)
    .map((u, i) => `${u.fixes}${i === 0 ? (u.fixes === 1 ? " fix" : " fixes") : ""} by ${u.worker === "fallback" ? `local ${u.model} while the primary was unavailable` : u.model}`);
  return parts.length === 0 ? "no fixes" : parts.join(", ");
}
