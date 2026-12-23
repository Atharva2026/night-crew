import parquet from "@dsnp/parquetjs";
import { parquetReadObjects } from "hyparquet";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseArgs, runCli } from "../src/cli.js";
import { loadConfig } from "../src/config/env.js";
import { exportLogs, exportPath } from "../src/log/export.js";
import { DEFAULT_LOG_FORMATS, LOG_FIELDS, LOG_FORMATS, csvField, neutraliseFormula, parseLogFormats, renderCsv, renderJson, renderJsonl, renderText, type LogFormat } from "../src/log/formats.js";
import { RunLogger, formatLine, type LogEntry, type LogRecord } from "../src/log/run-logger.js";
import { installSignalReporter, type SignalProcess } from "../src/report/signals.js";
import { reportNight } from "../src/shift.js";
import { ROOT } from "./helpers.js";

const DATE = "2026-12-23";
const SECRET = "tok_SECRET_0123456789";
const ALL: LogFormat[] = ["text", "jsonl", "json", "csv", "parquet"];

const HOSTILE: LogEntry[] = [
  { agent: "shift", target: "-", step: "shift_start", outcome: "start", detail: `date=${DATE} run=${DATE}` },
  { agent: "fixer", target: "o/r", issueKeys: ["K-1", "K,2", 'K"3'], step: "tirion_run", outcome: "ok", durationMs: 1234, cost: 0.12345, worker: "primary", model: "claude-sonnet", tokensIn: 10, tokensOut: 2, detail: 'say "hi", then\nnew line\r\nand ünï 😀 and <b>&amp;</b> | pipes' },
  { agent: "verifier", target: "o/r", issueKeys: ["K-1"], step: "tests", outcome: "failed", detail: '=HYPERLINK("http://evil","x")' },
  { agent: "verifier", target: "o/r", step: "a", outcome: "ok", detail: "+1+1" },
  { agent: "verifier", target: "o/r", step: "b", outcome: "ok", detail: "-2+3" },
  { agent: "verifier", target: "o/r", step: "c", outcome: "ok", detail: "@SUM(A1)" },
  { agent: "verifier", target: "o/r", step: "d", outcome: "ok", detail: "\t=1+1" },
  { agent: "verifier", target: "o/r", step: "e", outcome: "ok", detail: "  =1+1" },
  { agent: "verifier", target: "o/r", step: "f", outcome: "ok", detail: "'already quoted, with comma" },
  { agent: "verifier", target: "o/r", step: "g", outcome: "ok", detail: "" },
  { agent: "fixer", target: "o/r", step: "h", outcome: "ok", detail: `leaks ${SECRET} twice ${SECRET}` },
  { agent: "scout", target: "o/r", step: "sonar_open_issues", outcome: "ok", openIssues: 7, tokensIn: 0 },
  { agent: "shift", target: "-", step: "shift_end", outcome: "ok" },
];

function night(entries: readonly LogEntry[] = HOSTILE) {
  const dir = mkdtempSync(join(tmpdir(), "nc-export-"));
  const runs = join(dir, "runs");
  let tick = 0;
  const logger = new RunLogger(runs, () => new Date(Date.parse(`${DATE}T01:00:00.000Z`) + 1500 * tick++), DATE);
  for (const entry of entries) logger.log(entry);
  return { dir, runs, logger, jsonl: join(runs, `${DATE}.jsonl`) };
}

/** What the exports must hold: the JSONL lines parsed by the test itself, with the secret blanked. */
function truth(jsonl: string): Record<string, unknown>[] {
  const lines = readFileSync(jsonl, "utf8").split("\n").filter((l) => l.trim() !== "");
  const parsed: Record<string, unknown>[] = [];
  for (const l of lines) {
    try {
      parsed.push(JSON.parse(l.replaceAll(SECRET, "[redacted]")) as Record<string, unknown>);
    } catch {
      // a torn line is not a record
    }
  }
  return parsed;
}

/** An RFC 4180 reader, written separately from the writer: CRLF rows, quoted fields, doubled quotes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += c;
  }
  expect(quoted).toBe(false);
  expect(cell === "" && row.length === 0).toBe(true); // the last row ended with CRLF
  return rows;
}

const FORMULA = /^ *[=+\-@\t\r]/;

function expectCsvEquals(csv: string, expected: Record<string, unknown>[]): void {
  const [header, ...rows] = parseCsv(csv);
  expect(header).toEqual([...LOG_FIELDS]);
  expect(rows).toHaveLength(expected.length);
  rows.forEach((cells, i) => {
    const want = expected[i]!;
    expect(cells).toHaveLength(LOG_FIELDS.length);
    LOG_FIELDS.forEach((field, c) => {
      const cell = cells[c]!;
      const value = want[field];
      if (field === "issueKeys") expect(JSON.parse(cell)).toEqual(value);
      else if (value === undefined) expect(cell).toBe("");
      else if (typeof value === "number") expect(Number(cell)).toBe(value);
      else expect(cell).toBe(FORMULA.test(value as string) ? `'${value as string}` : value);
    });
  });
}

function expectParquetEquals(rows: Record<string, unknown>[], expected: Record<string, unknown>[]): void {
  expect(rows).toHaveLength(expected.length);
  rows.forEach((row, i) => {
    const want = expected[i]!;
    expect(Object.keys(row)).toEqual([...LOG_FIELDS]);
    expect((row.time as Date).toISOString()).toBe(want.time);
    expect(JSON.parse(row.issueKeys as string)).toEqual(want.issueKeys);
    for (const field of LOG_FIELDS) {
      if (field === "time" || field === "issueKeys") continue;
      const got = row[field];
      const value = want[field];
      if (value === undefined) expect(got ?? undefined).toBeUndefined();
      else if (typeof value === "number") expect(Number(got)).toBe(value);
      else expect(got).toBe(value);
    }
  });
}

async function readParquetWithDsnp(path: string): Promise<Record<string, unknown>[]> {
  const reader = await parquet.ParquetReader.openFile(path);
  try {
    const cursor = reader.getCursor();
    const rows: Record<string, unknown>[] = [];
    for (let row = await cursor.next(); row; row = await cursor.next()) rows.push(row as Record<string, unknown>);
    return rows;
  } finally {
    await reader.close();
  }
}

async function readParquetWithHyparquet(path: string): Promise<Record<string, unknown>[]> {
  const bytes = readFileSync(path);
  const file = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return (await parquetReadObjects({ file })) as Record<string, unknown>[];
}

describe("the log format setting", () => {
  it("defaults to text and jsonl, the files a night has always written", () => {
    expect(parseLogFormats(undefined, "LOG_FORMAT")).toEqual(["text", "jsonl"]);
    expect(parseLogFormats("  ", "LOG_FORMAT")).toEqual([...DEFAULT_LOG_FORMATS]);
    expect(loadConfig({}, "/tmp").logFormats).toEqual(["text", "jsonl"]);
  });

  it("takes one or more names, in any case, once each", () => {
    expect(parseLogFormats("parquet", "LOG_FORMAT")).toEqual(["parquet"]);
    expect(parseLogFormats(" CSV , json,csv ,Parquet", "LOG_FORMAT")).toEqual(["csv", "json", "parquet"]);
    expect(loadConfig({ LOG_FORMAT: "text,json" }, "/tmp").logFormats).toEqual(["text", "json"]);
  });

  it("refuses an unknown or empty name and lists the valid ones", () => {
    for (const bad of ["xml", "text,yaml", "text,,json", "text,"]) {
      expect(() => parseLogFormats(bad, "LOG_FORMAT")).toThrow(/valid formats: text, jsonl, json, csv, parquet/);
    }
    expect(() => loadConfig({ LOG_FORMAT: "xml" }, "/tmp")).toThrow(/LOG_FORMAT has an unknown log format "xml"/);
    expect(() => parseArgs(["shift", "--log-format", "csv,nope"])).toThrow(/--log-format has an unknown log format "nope"; valid formats: text, jsonl, json, csv, parquet/);
    expect(parseArgs(["shift", "--log-format", "csv,parquet"]).logFormats).toEqual(["csv", "parquet"]);
  });

  it("fails the start of a shift or a report, before any work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-export-cli-"));
    const err: string[] = [];
    const io = { out: () => undefined, err: (l: string) => err.push(l) };
    const env = { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json") };
    expect(await runCli(["shift", "--log-format", "xml"], { cwd: dir, env, io, dryRun: true })).toBe(1);
    expect(await runCli(["shift"], { cwd: dir, env: { ...env, LOG_FORMAT: "docx" }, io, dryRun: true })).toBe(1);
    expect(await runCli(["report", "--date", DATE, "--log-format", "xml"], { cwd: dir, env, io })).toBe(1);
    expect(err).toHaveLength(3);
    for (const line of err) expect(line).toContain("valid formats: text, jsonl, json, csv, parquet");
    expect(readdirSync(dir)).toEqual([]); // nothing was written
  });
});

describe("every format holds the JSONL's records, fields and order", () => {
  const { runs, jsonl } = night();
  const before = readFileSync(jsonl, "utf8");
  const result = exportLogs({ runsDir: runs, date: DATE, formats: ALL, secrets: [SECRET, undefined, ""] });
  const expected = truth(jsonl);

  it("writes each format next to the working log and leaves the working log byte for byte as it was", () => {
    expect(result.files.map((f) => [f.format, f.state, f.records])).toEqual([
      ["text", "written", HOSTILE.length],
      ["jsonl", "working", HOSTILE.length],
      ["json", "written", HOSTILE.length],
      ["csv", "written", HOSTILE.length],
      ["parquet", "written", HOSTILE.length],
    ]);
    expect(result.unreadable).toBe(0);
    expect(readFileSync(jsonl, "utf8")).toBe(before);
    expect(readdirSync(runs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([`${DATE}.csv`, `${DATE}.json`, `${DATE}.jsonl`, `${DATE}.log`, `${DATE}.parquet`]);
    for (const format of ALL) expect(exportPath(runs, DATE, format).endsWith(format === "text" ? ".log" : `.${format}`)).toBe(true);
  });

  it("redacts secrets in every export, and only there", () => {
    expect(before).toContain(SECRET);
    for (const file of result.files) {
      if (file.state === "working") continue;
      const bytes = readFileSync(file.path).toString("latin1");
      expect(bytes).not.toContain(SECRET);
    }
    expect(readFileSync(exportPath(runs, DATE, "json"), "utf8")).toContain("leaks [redacted] twice [redacted]");
  });

  it("text: one human line per record, the lines the live log has", () => {
    const text = readFileSync(exportPath(runs, DATE, "text"), "utf8");
    const lines = text.split("\n");
    expect(lines.pop()).toBe("");
    // the live .log holds the unredacted lines; the export is those lines with the secret blanked
    const live = readFileSync(exportPath(runs, DATE, "text"), "utf8");
    expect(live).toBe(text);
    const records = readFileSync(jsonl, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogRecord);
    expect(text).toBe(records.map((r) => `${formatLine(r)}\n`).join("").replaceAll(SECRET, "[redacted]"));
    expect(renderText(records)).toContain(" step=tirion_run outcome=ok duration=1234ms cost=$0.1235 worker=primary/claude-sonnet tokens=10/2 | say");
  });

  it("jsonl: the working log is the jsonl file", () => {
    expect(result.files[1]!.path).toBe(jsonl);
    expect(renderJsonl(expected as unknown as LogRecord[]).split("\n").filter(Boolean)).toHaveLength(HOSTILE.length);
  });

  it("json: one array, the records and their fields in order", () => {
    const text = readFileSync(exportPath(runs, DATE, "json"), "utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toEqual(expected);
    parsed.forEach((record, i) => {
      const order = LOG_FIELDS.filter((f) => f in record);
      expect(Object.keys(record)).toEqual(order);
      expect(Object.keys(record)).toEqual(Object.keys(expected[i]!).filter((k) => (LOG_FIELDS as readonly string[]).includes(k)).sort((a, b) => LOG_FIELDS.indexOf(a as never) - LOG_FIELDS.indexOf(b as never)));
    });
  });

  it("csv: RFC 4180 with CRLF, quoting and neutralised formulas", () => {
    const csv = readFileSync(exportPath(runs, DATE, "csv"), "utf8");
    expect(csv.endsWith("\r\n")).toBe(true);
    expect(parseCsv(csv)).toHaveLength(HOSTILE.length + 1); // header and one row per record; a CRLF inside a quoted cell is not a row end
    expect(csv.replaceAll("\r\n", "").includes("\r")).toBe(false);
    expectCsvEquals(csv, expected);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"",""x"")"`);
    expect(csv.startsWith(`${LOG_FIELDS.join(",")}\r\n`)).toBe(true);
  });

  it("parquet: typed columns, read back with two readers that are not the writer", async () => {
    const path = exportPath(runs, DATE, "parquet");
    expect(readFileSync(path).subarray(0, 4).toString("latin1")).toBe("PAR1");
    const viaDsnp = await readParquetWithDsnp(path);
    expectParquetEquals(viaDsnp, expected);
    const viaHyparquet = await readParquetWithHyparquet(path);
    expectParquetEquals(viaHyparquet, expected);
    // the time column is a timestamp, the numbers are numbers, not text
    expect(viaDsnp[1]!.time).toBeInstanceOf(Date);
    expect(typeof viaDsnp[1]!.cost).toBe("number");
    expect(["bigint", "number"]).toContain(typeof viaDsnp[1]!.durationMs);
    expect(["bigint", "number"]).toContain(typeof viaDsnp[1]!.tokensIn);
    expect(typeof viaDsnp[1]!.issueKeys).toBe("string");
    expect(viaDsnp[0]!.worker ?? null).toBeNull();
  });
});

describe("csv cells", () => {
  it("neutralises what a spreadsheet would run, after blanks too, and leaves the rest", () => {
    for (const bad of ["=1+1", "+1", "-1", "@A1", "\t=1", "\r=1", "  =1"]) expect(neutraliseFormula(bad)).toBe(`'${bad}`);
    for (const fine of ["", "a=1", "1+1", "'=1", " ok", "x\n=1"]) expect(neutraliseFormula(fine)).toBe(fine);
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField('say "x"')).toBe('"say ""x"""');
    expect(csvField("l1\r\nl2")).toBe('"l1\r\nl2"');
    expect(csvField("=2+2")).toBe("'=2+2");
    expect(csvField("=2,2")).toBe(`"'=2,2"`);
  });

  it("writes an empty cell for a field the record lacks, and the keys as JSON text", () => {
    const csv = renderCsv([{ time: "2026-12-23T00:00:00.000Z", agent: "a", target: "t", issueKeys: ["x", "y"], step: "s", outcome: "o", durationMs: 0, cost: 0 }]);
    expect(csv).toBe(`${LOG_FIELDS.join(",")}\r\n2026-12-23T00:00:00.000Z,a,t,"[""x"",""y""]",s,o,0,0,,,,,,\r\n`);
  });
});

describe("an empty night", () => {
  it("makes every format, each with no records, from a log with no lines or no file at all", async () => {
    for (const variant of ["empty file", "no file"]) {
      const { runs, jsonl } = night([]);
      if (variant === "empty file") writeFileSync(jsonl, "");
      const result = exportLogs({ runsDir: runs, date: DATE, formats: ALL });
      expect(result.records).toBe(0);
      expect(result.files.every((f) => f.state !== "error")).toBe(true);
      expect(readFileSync(exportPath(runs, DATE, "text"), "utf8")).toBe("");
      expect(JSON.parse(readFileSync(exportPath(runs, DATE, "json"), "utf8"))).toEqual([]);
      expect(readFileSync(exportPath(runs, DATE, "csv"), "utf8")).toBe(`${LOG_FIELDS.join(",")}\r\n`);
      expect(await readParquetWithDsnp(exportPath(runs, DATE, "parquet"))).toEqual([]);
      expect(await readParquetWithHyparquet(exportPath(runs, DATE, "parquet"))).toEqual([]);
    }
  });
});

describe("a torn last line", () => {
  it("is skipped and counted; every export holds the records before it; the working log keeps its bytes", async () => {
    const { runs, jsonl } = night();
    appendFileSync(jsonl, '{"time":"2026-12-23T03:00:00.000Z","agent":"fixer","target":"o/r","issueKe');
    const before = readFileSync(jsonl, "utf8");
    const result = exportLogs({ runsDir: runs, date: DATE, formats: ALL, secrets: [SECRET] });
    expect(result.unreadable).toBe(1);
    expect(result.records).toBe(HOSTILE.length);
    expect(readFileSync(jsonl, "utf8")).toBe(before);
    const expected = truth(jsonl);
    expect(expected).toHaveLength(HOSTILE.length);
    expectCsvEquals(readFileSync(exportPath(runs, DATE, "csv"), "utf8"), expected);
    expect(JSON.parse(readFileSync(exportPath(runs, DATE, "json"), "utf8"))).toEqual(expected);
    expectParquetEquals(await readParquetWithDsnp(exportPath(runs, DATE, "parquet")), expected);
  });
});

describe("several formats at once, and one that fails", () => {
  it("writes the others when one cannot be written, and leaves no temp file or half file", () => {
    const { runs, jsonl } = night();
    mkdirSync(exportPath(runs, DATE, "csv")); // a directory where the file should go: the rename fails
    const before = readFileSync(jsonl, "utf8");
    const result = exportLogs({ runsDir: runs, date: DATE, formats: ["csv", "json", "parquet", "text"] });
    expect(result.files.map((f) => [f.format, f.state])).toEqual([
      ["csv", "error"],
      ["json", "written"],
      ["parquet", "written"],
      ["text", "written"],
    ]);
    expect(result.files[0]!.error).toBeTruthy();
    expect(readFileSync(jsonl, "utf8")).toBe(before);
    expect(readdirSync(runs).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("reports an output directory it cannot create as an error of each format, and never throws", () => {
    const { runs, dir } = night();
    writeFileSync(join(dir, "blocker"), "a file, not a directory");
    const result = exportLogs({ runsDir: runs, date: DATE, formats: ["json", "csv"], outDir: join(dir, "blocker", "sub") });
    expect(result.files.map((f) => f.state)).toEqual(["error", "error"]);
  });
});

describe("the end of the night writes the exports on every exit path", () => {
  const configFor = (dir: string, extra: Record<string, string> = {}) => loadConfig({ RUNS_DIR: "runs", STATE_DIR: "state", LOG_FORMAT: ALL.join(","), REPORT_TIME_ZONE: "UTC", SONAR_TOKEN: SECRET, ...extra }, dir);

  it("reportNight writes all the files, shows them in the report, and they equal the final JSONL (the reporter's own lines too)", async () => {
    const { dir, logger, runs, jsonl } = night();
    await reportNight({ config: configFor(dir), logger }, DATE);
    const expected = truth(jsonl);
    expect(expected.length).toBeGreaterThan(HOSTILE.length); // log_export and report_written lines were added
    expect(expected.some((r) => r.step === "log_export")).toBe(true);
    expect(JSON.parse(readFileSync(exportPath(runs, DATE, "json"), "utf8"))).toEqual(expected);
    expectCsvEquals(readFileSync(exportPath(runs, DATE, "csv"), "utf8"), expected);
    expectParquetEquals(await readParquetWithDsnp(exportPath(runs, DATE, "parquet")), expected);
    const md = readFileSync(join(runs, `${DATE}-report.md`), "utf8");
    expect(md).toContain("## Log files");
    expect(md).toContain(`csv \`runs/${DATE}.csv\`: written`);
    const html = readFileSync(join(runs, `${DATE}-report.html`), "utf8");
    expect(html).toContain(`href="${DATE}.parquet"`);
    expect(html).not.toContain("does not exist yet");
    expect(html).not.toContain(SECRET);
  });

  it("an export failure is logged and shown in the report, and the night is not failed", async () => {
    const { dir, logger, runs, jsonl } = night();
    mkdirSync(exportPath(runs, DATE, "csv"));
    await expect(reportNight({ config: configFor(dir), logger }, DATE)).resolves.toBeUndefined();
    const records = readFileSync(jsonl, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LogRecord);
    const failed = records.filter((r) => r.step === "log_export" && r.outcome === "error");
    expect(failed.length).toBeGreaterThanOrEqual(1);
    expect(failed[0]!.detail).toContain("csv");
    expect(records.some((r) => r.step === "report_written" && r.outcome === "ok")).toBe(true);
    const md = readFileSync(join(runs, `${DATE}-report.md`), "utf8");
    expect(md).toContain("Log export failed");
    expect(md).toContain(`csv: ${DATE}.csv was not written`);
    const html = readFileSync(join(runs, `${DATE}-report.html`), "utf8");
    expect(html).toContain("Log export failed");
    expect(html).toContain(`csv runs/${DATE}.csv: failed:`);
    expect(existsSync(exportPath(runs, DATE, "json"))).toBe(true);
  });

  it("the default writes text and jsonl only; the parquet link is replaced by the command that makes it", async () => {
    const { dir, logger, runs } = night();
    await reportNight({ config: loadConfig({ RUNS_DIR: "runs", STATE_DIR: "state", REPORT_TIME_ZONE: "UTC" }, dir), logger }, DATE);
    expect(readdirSync(runs).filter((n) => n.startsWith(DATE) && !n.includes("report") && !n.includes("snapshot")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual([`${DATE}.jsonl`, `${DATE}.log`]);
    const html = readFileSync(join(runs, `${DATE}-report.html`), "utf8");
    expect(html).toContain(`npm run logs -- --date ${DATE} --format parquet`);
    expect(html).not.toContain(`href="${DATE}.parquet"`);
  });

  it("the signal handler's report writes them too", async () => {
    const { dir, logger, runs } = night();
    const handlers = new Map<string, () => void>();
    const proc: SignalProcess = { once: (s, h) => handlers.set(s, h), off: () => undefined, exit: vi.fn() };
    const config = configFor(dir);
    installSignalReporter({ proc, logger, control: {}, report: () => reportNight({ config, logger }, DATE) });
    handlers.get("SIGTERM")!();
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(143));
    for (const format of ALL) expect(existsSync(exportPath(runs, DATE, format))).toBe(true);
  });

  it("`night-crew report` writes them, with --log-format overriding LOG_FORMAT", async () => {
    const { dir, runs } = night();
    const out: string[] = [];
    const env = { RUNS_DIR: "runs", STATE_DIR: "state", LOG_FORMAT: "text", REPORT_TIME_ZONE: "UTC" };
    const code = await runCli(["report", "--date", DATE, "--no-discord", "--log-format", "csv,parquet"], { cwd: dir, env, io: { out: (l) => out.push(l), err: (l) => out.push(l) }, now: () => new Date(`${DATE}T05:00:00Z`) });
    expect(code).toBe(0);
    expect(existsSync(exportPath(runs, DATE, "csv"))).toBe(true);
    expect(existsSync(exportPath(runs, DATE, "parquet"))).toBe(true);
    expect(existsSync(exportPath(runs, DATE, "json"))).toBe(false);
  });
});

describe("npm run logs", () => {
  const run = async (argv: string[], cwd: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { cwd, env: { RUNS_DIR: "runs", STATE_DIR: "state", SONAR_TOKEN: SECRET }, io: { out: (l) => out.push(l), err: (l) => err.push(l) } });
    return { code, out, err };
  };

  it("converts a past night into the chosen formats without changing its log", async () => {
    const { dir, runs, jsonl } = night();
    const before = readFileSync(jsonl, "utf8");
    const result = await run(["logs", "--date", DATE, "--format", "parquet,csv"], dir);
    expect(result.code).toBe(0);
    expect(result.out.join("\n")).toContain(`${DATE}.parquet (${HOSTILE.length} records)`);
    expect(result.out.join("\n")).toContain("UTC");
    expect(readFileSync(jsonl, "utf8")).toBe(before);
    expectCsvEquals(readFileSync(exportPath(runs, DATE, "csv"), "utf8"), truth(jsonl));
    expectParquetEquals(await readParquetWithDsnp(exportPath(runs, DATE, "parquet")), truth(jsonl));
  });

  it("writes into --out, including a redacted jsonl copy, and says the working log is unchanged when it is the source", async () => {
    const { dir, runs, jsonl } = night();
    const before = readFileSync(jsonl, "utf8");
    const out = join(dir, "exports");
    expect((await run(["logs", "--date", DATE, "--format", "jsonl,json", "--out", "exports"], dir)).code).toBe(0);
    expect(readFileSync(join(out, `${DATE}.jsonl`), "utf8")).not.toContain(SECRET);
    expect(readFileSync(join(out, `${DATE}.jsonl`), "utf8").split("\n").filter(Boolean)).toHaveLength(HOSTILE.length);
    expect(existsSync(join(out, `${DATE}.json`))).toBe(true);
    const same = await run(["logs", "--date", DATE, "--format", "jsonl"], dir);
    expect(same.out.join("\n")).toContain("the working log, unchanged");
    expect(readFileSync(jsonl, "utf8")).toBe(before);
    expect(existsSync(exportPath(runs, DATE, "json"))).toBe(false);
  });

  it("refuses a missing date, format, night or unknown format, and reports a file it could not write", async () => {
    const { dir, runs } = night();
    expect((await run(["logs", "--format", "csv"], dir)).err.join()).toContain("logs needs --date");
    expect((await run(["logs", "--date", DATE], dir)).err.join()).toContain("logs needs --format");
    expect((await run(["logs", "--date", "2020-01-01", "--format", "csv"], dir)).err.join()).toContain("no log for 2020-01-01");
    expect((await run(["logs", "--date", DATE, "--format", "xlsx"], dir)).err.join()).toContain("valid formats: text, jsonl, json, csv, parquet");
    expect((await run(["logs", "--date", DATE, "--format", "csv", "--limit", "3"], dir)).err.join()).toContain("logs only takes --date, --format and --out");
    expect((await run(["shift", "--format", "csv"], dir)).err.join()).toContain("only apply to logs");
    expect((await run(["report", "--date", DATE, "--out", "x"], dir)).err.join()).toContain("report only takes");
    mkdirSync(exportPath(runs, DATE, "csv"));
    const failed = await run(["logs", "--date", DATE, "--format", "csv,json"], dir);
    expect(failed.code).toBe(1);
    expect(failed.err.join()).toContain("was not written");
    expect(existsSync(exportPath(runs, DATE, "json"))).toBe(true);
  });

  it("mentions the unreadable lines it skipped", async () => {
    const { dir, jsonl } = night();
    appendFileSync(jsonl, "{torn");
    const result = await run(["logs", "--date", DATE, "--format", "json"], dir);
    expect(result.out.join("\n")).toContain("1 unreadable line(s)");
  });
});

describe("the in-memory renderers", () => {
  const records = (HOSTILE.length > 0 ? ["a", "b"] : []).map(
    (agent, i): LogRecord => ({ time: `2026-12-23T00:00:0${i}.000Z`, agent, target: "t", issueKeys: [], step: "s", outcome: "ok", durationMs: i, cost: i / 3 }),
  );
  it("render json as an indented array that ends in a newline, and jsonl one object per line", () => {
    expect(renderJson(records)).toBe(`${JSON.stringify(records, null, 2)}\n`);
    expect(renderJson([])).toBe("[]\n");
    expect(renderJsonl(records)).toBe(`${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
    expect(renderJsonl([])).toBe("");
    expect([...LOG_FORMATS]).toEqual(ALL);
  });
});
