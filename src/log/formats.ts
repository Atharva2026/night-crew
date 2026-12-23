import { formatLine, type LogRecord } from "./run-logger.js";

export const LOG_FORMATS = ["text", "jsonl", "json", "csv", "parquet"] as const;
export type LogFormat = (typeof LOG_FORMATS)[number];

/** What `LOG_FORMAT` is when unset: the two files a night has always written. */
export const DEFAULT_LOG_FORMATS: readonly LogFormat[] = ["text", "jsonl"];

/** The file extension of each format: `runs/<date>.<ext>`. */
export const FORMAT_EXTENSION: Record<LogFormat, string> = { text: "log", jsonl: "jsonl", json: "json", csv: "csv", parquet: "parquet" };

/** The fields of a record, in the order every format writes them. */
export const LOG_FIELDS = ["time", "agent", "target", "issueKeys", "step", "outcome", "durationMs", "cost", "detail", "worker", "model", "tokensIn", "tokensOut", "openIssues"] as const;
type LogField = (typeof LOG_FIELDS)[number];

const isLogFormat = (name: string): name is LogFormat => (LOG_FORMATS as readonly string[]).includes(name);

/**
 * Parses a comma list of format names ("text, jsonl"), dropping repeats. An empty list, an empty name or an unknown
 * name throws an error that lists the valid names. `origin` names where the list came from (`LOG_FORMAT`, `--log-format`).
 */
export function parseLogFormats(value: string | undefined, origin: string): LogFormat[] {
  if (value === undefined || value.trim() === "") return [...DEFAULT_LOG_FORMATS];
  const found: LogFormat[] = [];
  for (const raw of value.split(",")) {
    const name = raw.trim().toLowerCase();
    if (!isLogFormat(name)) throw new Error(`${origin} has an unknown log format "${raw.trim()}"; valid formats: ${LOG_FORMATS.join(", ")} (comma separated)`);
    if (!found.includes(name)) found.push(name);
  }
  return found;
}

/** The record with every string passed through `redact`, and its fields in the export order. Optional fields stay absent. */
export function exportRecord(r: LogRecord, redact: (text: string) => string): LogRecord {
  return {
    time: redact(r.time),
    agent: redact(r.agent),
    target: redact(r.target),
    issueKeys: r.issueKeys.map((k) => redact(String(k))),
    step: redact(r.step),
    outcome: redact(r.outcome),
    durationMs: r.durationMs,
    cost: r.cost,
    ...(r.detail === undefined ? {} : { detail: redact(r.detail) }),
    ...(r.worker === undefined ? {} : { worker: redact(r.worker) }),
    ...(r.model === undefined ? {} : { model: redact(r.model) }),
    ...(r.tokensIn === undefined ? {} : { tokensIn: r.tokensIn }),
    ...(r.tokensOut === undefined ? {} : { tokensOut: r.tokensOut }),
    ...(r.openIssues === undefined ? {} : { openIssues: r.openIssues }),
  };
}

export const renderText = (records: readonly LogRecord[]): string => records.map((r) => `${formatLine(r)}\n`).join("");

export const renderJsonl = (records: readonly LogRecord[]): string => records.map((r) => `${JSON.stringify(r)}\n`).join("");

export const renderJson = (records: readonly LogRecord[]): string => `${JSON.stringify(records, null, 2)}\n`;

/** First characters a spreadsheet would read as the start of a formula (OWASP "CSV injection"). */
const FORMULA_STARTS = new Set(["=", "+", "-", "@", "\t", "\r"]);

/** Prefixes a text cell that a spreadsheet would run as a formula (also after leading blanks) with an apostrophe. */
export function neutraliseFormula(text: string): string {
  let i = 0;
  while (i < text.length && text[i] === " ") i++;
  const first = text[i];
  return first !== undefined && FORMULA_STARTS.has(first) ? `'${text}` : text;
}

/** One RFC 4180 field: quoted when it holds a comma, a quote or a line break, with quotes doubled. */
export function csvField(text: string): string {
  const safe = neutraliseFormula(text);
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function csvCell(r: LogRecord, field: LogField): string {
  if (field === "issueKeys") return csvField(JSON.stringify(r.issueKeys));
  const value = r[field];
  if (value === undefined) return "";
  return typeof value === "number" ? String(value) : csvField(value);
}

/** RFC 4180: a header row, then one row per record, CRLF after every row. `issueKeys` is a JSON array text. */
export function renderCsv(records: readonly LogRecord[]): string {
  const rows = [LOG_FIELDS.join(","), ...records.map((r) => LOG_FIELDS.map((f) => csvCell(r, f)).join(","))];
  return rows.map((row) => `${row}\r\n`).join("");
}
