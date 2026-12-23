/**
 * The one time zone the HTML and Markdown reports show times in (`REPORT_TIME_ZONE`, an IANA name; default the
 * machine's zone). The log files and the exports stay in UTC. All the work is `Intl.DateTimeFormat`, so daylight
 * saving and half-hour offsets come from the platform's tz database.
 */

export type ReportZone = {
  /** The IANA name (`Asia/Kolkata`) or `UTC`. */
  readonly name: string;
  /** Offset from UTC in minutes at an instant (330 for IST). */
  offsetMinutes(at: number): number;
  /** `2026-12-23` in the zone. */
  day(iso: string): string;
  /** `HH:MM` or, with `seconds`, `HH:MM:SS` in the zone. */
  clock(iso: string, seconds?: boolean): string;
  /** `2026-12-23 16:05:09` in the zone. */
  stamp(iso: string): string;
  /** `HH:MM` when the time is on `day`, else `YYYY-MM-DD HH:MM`: a time that is not on the night's first day carries its date. */
  short(iso: string, day: string): string;
  /** The same instant in UTC, for a hover title: `2026-12-23 10:35:09 UTC`. */
  utc(iso: string): string;
  /** The abbreviation and offset at an instant: `IST (UTC+5:30)`. */
  label(at: number): string;
  /** "Times are IST (UTC+5:30)", naming the clock change when the offset changes between `from` and `to`. */
  note(from: string | undefined, to: string | undefined): string;
};

const pad = (n: number): string => String(n).padStart(2, "0");

/** Whether `name` is a time zone the platform knows. An offset such as `+05:30` is not an IANA name and is refused. */
export function isTimeZone(name: string): boolean {
  if (name.startsWith("+") || name.startsWith("-")) return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The machine's zone, `UTC` when the platform does not say. */
export function machineTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** Validates a `REPORT_TIME_ZONE` value; unset or empty is the machine's zone. Throws with the name when it is not a zone. */
export function resolveTimeZone(value: string | undefined): string {
  const name = value?.trim();
  if (name === undefined || name === "") return machineTimeZone();
  if (!isTimeZone(name)) throw new Error(`REPORT_TIME_ZONE must be an IANA time zone name such as Asia/Kolkata or UTC (got "${name}")`);
  return name;
}

type Parts = { year: string; month: string; day: string; hour: string; minute: string; second: string };

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function partsOf(formatter: Intl.DateTimeFormat, at: number): Parts {
  const out: Record<string, string> = {};
  for (const p of formatter.formatToParts(at)) out[p.type] = p.value;
  return out as Parts;
}

/** Locales tried for a zone's short name: `en-US` says "PST", `en-IN` says "IST", and a zone with no name in any of them shows its IANA name. */
const NAME_LOCALES = ["en-US", "en-GB", "en-IN", "en-AU", "en-CA", "en-ZA", "en-NZ"];

function shortName(timeZone: string, at: number): string {
  for (const locale of NAME_LOCALES) {
    const part = new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: "short" }).formatToParts(at).find((p) => p.type === "timeZoneName");
    if (part !== undefined && !/\d/.test(part.value)) return part.value; // "GMT+5:30" is no name; "GMT" and "IST" are
  }
  return timeZone;
}

function offsetText(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const rest = abs % 60;
  return `UTC${sign}${Math.trunc(abs / 60)}${rest === 0 ? "" : `:${pad(rest)}`}`;
}

/** The first instant in (from, to] where the offset differs from the offset at `from`, to the minute. */
function changeBetween(offsetAt: (at: number) => number, from: number, to: number): number | undefined {
  const base = offsetAt(from);
  if (offsetAt(to) === base) return undefined;
  let lo = from;
  let hi = to;
  while (hi - lo > 60_000) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsetAt(mid) === base) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** Builds the zone helpers for a validated IANA name. */
export function makeZone(name: string): ReportZone {
  const formatter = partsFormatter(name);
  const offsetMinutes = (at: number): number => {
    const p = partsOf(formatter, Math.floor(at / 1000) * 1000);
    const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
    return Math.round((local - Math.floor(at / 1000) * 1000) / 60_000);
  };
  const parts = (iso: string): Parts | undefined => {
    const at = Date.parse(iso);
    return Number.isNaN(at) ? undefined : partsOf(formatter, at);
  };
  const day = (iso: string): string => {
    const p = parts(iso);
    return p === undefined ? iso.slice(0, 10) : `${p.year}-${p.month}-${p.day}`;
  };
  const clock = (iso: string, seconds = false): string => {
    const p = parts(iso);
    if (p === undefined) return iso.slice(11, seconds ? 19 : 16);
    return seconds ? `${p.hour}:${p.minute}:${p.second}` : `${p.hour}:${p.minute}`;
  };
  const label = (at: number): string => (name === "UTC" ? "UTC" : `${shortName(name, at)} (${offsetText(offsetMinutes(at))})`);
  return {
    name,
    offsetMinutes,
    day,
    clock,
    stamp: (iso) => `${day(iso)} ${clock(iso, true)}`,
    short: (iso, on) => (day(iso) === on ? clock(iso) : `${day(iso)} ${clock(iso)}`),
    utc: (iso) => {
      const at = Date.parse(iso);
      if (Number.isNaN(at)) return iso;
      const d = new Date(at);
      return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 19)} UTC`;
    },
    label,
    note: (from, to) => {
      const start = from === undefined ? Date.now() : Date.parse(from);
      const end = to === undefined ? start : Date.parse(to);
      const change = Number.isNaN(start) || Number.isNaN(end) ? undefined : changeBetween(offsetMinutes, start, end);
      if (Number.isNaN(start) || change === undefined) return `Times are ${label(start)}`;
      const at = new Date(change).toISOString();
      return `Times are ${label(start)} until the clocks change at ${clock(at)} on ${day(at)}, then ${label(end)}`;
    },
  };
}

/** UTC as a zone, the default of the report functions that are not given one. */
export const UTC_ZONE: ReportZone = makeZone("UTC");
