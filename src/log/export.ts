import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readLog } from "../report/load.js";
import { FORMAT_EXTENSION, exportRecord, renderCsv, renderJson, renderJsonl, renderText, type LogFormat } from "./formats.js";
import { renderParquet } from "./parquet.js";
import type { LogRecord } from "./run-logger.js";

export type ExportFile = {
  format: LogFormat;
  path: string;
  /** `written`: the file was made; `working`: it is the night's working JSONL, kept as it is; `error`: it was not made. */
  state: "written" | "working" | "error";
  records: number;
  /** Why it was not made. Only with `state: "error"`. */
  error?: string;
};

export type ExportResult = { files: ExportFile[]; records: number; unreadable: number };

export type ExportOptions = {
  runsDir: string;
  /** The night's date (YYYY-MM-DD). */
  date: string;
  formats: readonly LogFormat[];
  /** Where the files go. Default: `runsDir`. */
  outDir?: string;
  /** Strings that must never reach an export (tokens, the webhook URL). */
  secrets?: readonly (string | undefined)[];
};

/** The path of one format's file for a night. */
export const exportPath = (dir: string, date: string, format: LogFormat): string => join(dir, `${date}.${FORMAT_EXTENSION[format]}`);

function redactor(secrets: readonly (string | undefined)[]): (text: string) => string {
  const list = secrets.filter((s): s is string => s !== undefined && s !== "");
  return (text) => list.reduce((out, secret) => out.replaceAll(secret, "[redacted]"), text);
}

function render(format: LogFormat, records: readonly LogRecord[]): string | Uint8Array {
  switch (format) {
    case "text":
      return renderText(records);
    case "jsonl":
      return renderJsonl(records);
    case "json":
      return renderJson(records);
    case "csv":
      return renderCsv(records);
    case "parquet":
      return renderParquet(records);
  }
}

/** Writes through a temp name and a rename, so a reader (or a crash) never sees half a file. */
function writeAtomic(path: string, data: string | Uint8Array): void {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, data);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Writes the night's final log in each chosen format: `<outDir>/<date>.<ext>`. The records are every readable line of
 * `<runsDir>/<date>.jsonl`, in order, with the Reporter's redaction; a torn line is skipped and counted. The working
 * JSONL itself is never rewritten: a `jsonl` export into the runs directory is that file. Each format stands alone: a
 * failure is returned in its entry and the other formats are still written. This never throws.
 */
export function exportLogs(options: ExportOptions): ExportResult {
  const outDir = options.outDir ?? options.runsDir;
  const redact = redactor(options.secrets ?? []);
  const { records: raw, unreadable } = readLog(join(options.runsDir, `${options.date}.jsonl`));
  const records = raw.map((r) => exportRecord(r, redact));
  const files: ExportFile[] = [];
  for (const format of options.formats) {
    const path = exportPath(outDir, options.date, format);
    if (format === "jsonl" && resolve(path) === resolve(options.runsDir, `${options.date}.jsonl`)) {
      files.push({ format, path, state: "working", records: records.length });
      continue;
    }
    try {
      mkdirSync(outDir, { recursive: true });
      writeAtomic(path, render(format, records));
      files.push({ format, path, state: "written", records: records.length });
    } catch (error) {
      files.push({ format, path, state: "error", records: 0, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { files, records: records.length, unreadable };
}
