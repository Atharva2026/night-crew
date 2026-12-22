import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { LogRecord } from "../log/run-logger.js";
import type { GroupRecord } from "../state/ledger.js";

export const SHIFT_AGENT = "shift";

/** The date after `date` (YYYY-MM-DD), in UTC like the log file names. */
export function nextDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

function isRecord(value: unknown): value is LogRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return typeof r.time === "string" && typeof r.agent === "string" && typeof r.step === "string" && typeof r.outcome === "string" && Array.isArray(r.issueKeys);
}

/** Reads one JSONL log. Lines that are not log records (a torn last line after a kill) are counted, not fatal. */
export function readLog(path: string): { records: LogRecord[]; unreadable: number } {
  if (!existsSync(path)) return { records: [], unreadable: 0 };
  const records: LogRecord[] = [];
  let unreadable = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isRecord(value)) records.push({ ...value, cost: typeof value.cost === "number" ? value.cost : 0, durationMs: typeof value.durationMs === "number" ? value.durationMs : 0 });
      else unreadable++;
    } catch {
      unreadable++;
    }
  }
  return { records, unreadable };
}

/** The `date=` a `shift_start` line names. */
export function startDate(record: LogRecord): string | undefined {
  if (record.agent !== SHIFT_AGENT || record.step !== "shift_start") return undefined;
  return /date=(\d{4}-\d{2}-\d{2})/.exec(record.detail ?? "")?.[1];
}

function takeWhile(records: readonly LogRecord[], keep: (r: LogRecord) => boolean): LogRecord[] {
  const end = records.findIndex((r) => !keep(r));
  return records.slice(0, end === -1 ? records.length : end);
}

/**
 * The part of the next day's file that can still belong to the night of `date`. Older logs were named by the clock,
 * so a night that ran past midnight UTC continued in the next day's file. Today a night writes only to its own file,
 * so that file can also hold a night dated the next day that started the evening before; it is not this night's.
 * What continues this night: the next file up to another night's start (`selectNight` cuts there) and, once this
 * night has ended, only its trailing report lines and a restart of the same night (a `shift_start` of `date`).
 */
function continuation(night: readonly LogRecord[], tomorrow: readonly LogRecord[], date: string): readonly LogRecord[] {
  const lead = tomorrow;
  const marks = night.filter((r) => r.agent === SHIFT_AGENT && (r.step === "shift_start" || r.step === "shift_end"));
  if (marks.length === 0 || marks[marks.length - 1]!.step !== "shift_end") return lead;
  const reports = takeWhile(lead, (r) => r.agent === "reporter");
  const next = lead[reports.length];
  return next !== undefined && startDate(next) === date ? lead : reports;
}

/**
 * The records of the night of `date`: from its first `shift_start` in `runs/<date>.jsonl` (and the next day's file,
 * when an older log split the night at midnight) up to the start of another night. A log without start markers
 * (older runs) is read whole.
 */
export function selectNight(today: readonly LogRecord[], tomorrow: readonly LogRecord[], date: string): LogRecord[] {
  const first = today.findIndex((r) => startDate(r) === date);
  if (first === -1) return [...today];
  const mine = today.slice(first);
  const rest = [...mine, ...continuation(mine, tomorrow, date)];
  const night: LogRecord[] = [];
  for (const [index, record] of rest.entries()) {
    const started = startDate(record);
    if (index > 0 && started !== undefined && started !== date) break;
    night.push(record);
  }
  return night;
}

export function loadNight(runsDir: string, date: string): { records: LogRecord[]; unreadable: number } {
  const today = readLog(join(runsDir, `${date}.jsonl`));
  const tomorrow = readLog(join(runsDir, `${nextDay(date)}.jsonl`));
  const records = selectNight(today.records, tomorrow.records, date);
  // The next day's torn lines count only when that file continues this night.
  const usesTomorrow = records.some((r) => tomorrow.records.includes(r));
  return { records, unreadable: today.unreadable + (usesTomorrow ? tomorrow.unreadable : 0) };
}

/** The ledger's groups, read without touching the file (a corrupt or missing ledger is an empty one). */
export function loadGroups(stateDir: string): GroupRecord[] {
  const path = join(stateDir, "groups.json");
  if (!existsSync(path)) return [];
  try {
    const doc = JSON.parse(readFileSync(path, "utf8")) as { groups?: Record<string, GroupRecord> };
    return Object.values(doc.groups ?? {});
  } catch {
    return [];
  }
}
