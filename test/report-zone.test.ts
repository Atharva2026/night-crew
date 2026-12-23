import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { exportRecord, renderCsv, renderJson, renderJsonl, renderText } from "../src/log/formats.js";
import type { LogRecord } from "../src/log/run-logger.js";
import { computeReport } from "../src/report/compute.js";
import { dateOnChange } from "../src/report/escape.js";
import { FORMAT_SCRIPT, PAGE_SCRIPT } from "../src/report/render-log.js";
import { renderHtml } from "../src/report/render-html.js";
import { renderMarkdown } from "../src/report/render-md.js";
import { isTimeZone, makeZone, resolveTimeZone, UTC_ZONE } from "../src/report/zone.js";
import { DATE, line } from "./report-fixtures.js";

const SKIPPED = { state: "skipped", detail: "--no-discord" } as const;

function rec(time: string, step: string, agent = "fixer", extra: Partial<LogRecord> = {}): LogRecord {
  return { time, agent, target: "o/r", issueKeys: [], step, outcome: "ok", durationMs: 0, cost: 0, ...extra };
}

const night = (times: string[]): LogRecord[] => [
  rec(times[0]!, "shift_start", "shift", { target: "-", detail: `date=${DATE} run=${DATE}` }),
  ...times.slice(1, -1).map((t) => rec(t, "committed")),
  rec(times.at(-1)!, "shift_end", "shift", { target: "-" }),
];

const report = (records: LogRecord[], zone: string) => computeReport({ date: DATE, records, ledger: [], zone: makeZone(zone) });

describe("REPORT_TIME_ZONE", () => {
  it("defaults to the machine's zone and accepts an IANA name", () => {
    expect(loadConfig({}, "/tmp").reportTimeZone).toBe(resolveTimeZone(undefined));
    expect(isTimeZone(loadConfig({}, "/tmp").reportTimeZone)).toBe(true);
    expect(loadConfig({ REPORT_TIME_ZONE: " Asia/Kolkata " }, "/tmp").reportTimeZone).toBe("Asia/Kolkata");
    expect(loadConfig({ REPORT_TIME_ZONE: "UTC" }, "/tmp").reportTimeZone).toBe("UTC");
  });

  it("fails at start for a name that is not a zone, and names it", () => {
    for (const bad of ["Mars/Olympus", "not a zone", "+05:30", "Asia/Nowhere"]) {
      expect(() => loadConfig({ REPORT_TIME_ZONE: bad }, "/tmp")).toThrow(`REPORT_TIME_ZONE must be an IANA time zone name such as Asia/Kolkata or UTC (got "${bad}")`);
    }
  });
});

describe("a zone with a half-hour offset", () => {
  const ist = makeZone("Asia/Kolkata");
  it("says IST (UTC+5:30) and shifts every time by 5:30", () => {
    expect(ist.offsetMinutes(Date.parse("2026-12-23T00:00:00Z"))).toBe(330);
    expect(ist.note("2026-12-23T10:00:00Z", "2026-12-23T20:00:00Z")).toBe("Times are IST (UTC+5:30)");
    expect(ist.clock("2026-12-23T10:35:09Z", true)).toBe("16:05:09");
    expect(ist.clock("2026-12-23T10:35:09Z")).toBe("16:05");
    expect(ist.utc("2026-12-23T10:35:09.456Z")).toBe("2026-12-23 10:35:09 UTC");
    expect(makeZone("Asia/Kathmandu").note("2026-12-23T10:00:00Z", undefined)).toContain("UTC+5:45");
    expect(makeZone("America/New_York").note("2026-12-23T10:00:00Z", undefined)).toBe("Times are EST (UTC-5)");
    expect(UTC_ZONE.note(undefined, undefined)).toBe("Times are UTC");
  });

  it("puts the zone at the top of the HTML and the Markdown, by the timeline and in the log, with UTC on hover", () => {
    const data = report(night(["2026-12-23T10:00:00Z", "2026-12-23T10:35:09Z", "2026-12-23T11:00:00Z"]), "Asia/Kolkata");
    const html = renderHtml(data, SKIPPED);
    expect(html.indexOf("Times are IST (UTC+5:30)")).toBeLessThan(html.indexOf('<h2 id="wrong">'));
    expect(html.match(/Times are IST \(UTC\+5:30\)/g)!.length).toBeGreaterThanOrEqual(3); // header, timeline, log
    expect(html).toContain("2026-12-23 15:30:00 to 2026-12-23 16:30:00");
    expect(html).toContain('title="2026-12-23 10:35:09 UTC">16:05:09</span>');
    expect(html).toContain("stay in UTC");
    expect(html).not.toContain("All times in this report are UTC");
    const md = renderMarkdown(data, SKIPPED);
    expect(md).toContain("**Times are IST (UTC+5:30).**");
    expect(md).toContain("stay in UTC");
    expect(md).toContain("- 16:05:09 fix committed o/r");
    expect(md).not.toContain("- 10:35:09");
  });
});

describe("a night across local midnight", () => {
  // 18:30Z is midnight in IST.
  const records = night(["2026-12-23T17:00:00Z", "2026-12-23T18:29:59Z", "2026-12-23T18:30:00Z", "2026-12-23T20:00:00Z", "2026-12-23T23:00:00Z"]);
  const data = report(records, "Asia/Kolkata");

  it("shows the date where the day changes, and only there", () => {
    const html = renderHtml(data, SKIPPED);
    const dates = [...html.matchAll(/<span class="dt">([\d-]+)<\/span> /g)].map((m) => m[1]);
    expect(dates.length).toBeGreaterThan(0);
    expect(new Set(dates)).toEqual(new Set(["2026-12-24"]));
    expect(html).toContain('title="2026-12-23 18:30:00 UTC"><span class="dt">2026-12-24</span> 00:00:00</span>');
    expect(html).toContain('title="2026-12-23 18:29:59 UTC">23:59:59</span>');
    const md = renderMarkdown(data, SKIPPED);
    expect(md).toContain("- 22:30:00 shift started");
    expect(md).toContain("- 2026-12-24 00:00:00 fix committed");
    expect(md).toContain("- 01:30:00 fix committed"); // same day as the line before: no date
    expect(md).toContain("From 2026-12-23 22:30:00 to 2026-12-24 04:30:00");
  });

  it("writes the times of the wrong-list with their date when they are not on the first day", () => {
    const stop = [...records.slice(0, 3), rec("2026-12-23T19:00:00Z", "wall_clock_stop", "guard", { outcome: "stopped", detail: "limit" }), rec("2026-12-23T19:30:00Z", "shift_end", "shift", { target: "-" })];
    const text = report(stop, "Asia/Kolkata").wrong.flatMap((s) => s.items).join("\n");
    expect(text).toContain("2026-12-24 00:30 ");
    expect(report(stop, "UTC").wrong.flatMap((s) => s.items).join("\n")).toContain("19:00 ");
  });

  it("dateOnChange is silent for the first time and for the same day", () => {
    const of = dateOnChange(makeZone("Asia/Kolkata"));
    expect([of("2026-12-23T10:00:00Z"), of("2026-12-23T11:00:00Z"), of("2026-12-23T18:30:00Z"), of("2026-12-23T19:00:00Z")]).toEqual(["", "", "2026-12-24", ""]);
  });
});

describe("a daylight-saving change during the night", () => {
  const berlin = makeZone("Europe/Berlin");
  it("names both offsets and the time the clocks changed (spring forward)", () => {
    expect(berlin.note("2026-03-28T23:00:00Z", "2026-03-29T03:00:00Z")).toBe("Times are CET (UTC+1) until the clocks change at 03:00 on 2026-03-29, then CEST (UTC+2)");
    expect(berlin.clock("2026-03-29T00:59:00Z")).toBe("01:59");
    expect(berlin.clock("2026-03-29T01:00:00Z")).toBe("03:00"); // 02:00-03:00 does not exist
  });

  it("names both offsets and the time the clocks changed (fall back), and shows the repeated hour with its UTC hover", () => {
    expect(berlin.note("2026-10-24T23:00:00Z", "2026-10-25T03:00:00Z")).toBe("Times are CEST (UTC+2) until the clocks change at 02:00 on 2026-10-25, then CET (UTC+1)");
    const records = night(["2026-10-24T23:30:00Z", "2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z", "2026-10-25T02:30:00Z"]);
    const html = renderHtml(report(records, "Europe/Berlin"), SKIPPED);
    expect(html).toContain("until the clocks change at 02:00 on 2026-10-25");
    expect(html).toContain('title="2026-10-25 00:30:00 UTC">02:30:00</span>');
    expect(html).toContain('title="2026-10-25 01:30:00 UTC">02:30:00</span>'); // the same wall time twice: the hover tells them apart
  });

  it("says nothing about a change when the night has none", () => {
    expect(berlin.note("2026-07-01T10:00:00Z", "2026-07-01T20:00:00Z")).toBe("Times are CEST (UTC+2)");
    expect(berlin.note(undefined, undefined)).toMatch(/^Times are CES?T \(UTC\+[12]\)$/);
  });
});

describe("an invalid zone name", () => {
  it("never reaches the report: the Reporter falls back to UTC if it is handed one anyway", async () => {
    const { writeReport } = await import("../src/report/reporter.js");
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "nc-zone-"));
    mkdirSync(join(dir, "runs"));
    const records = night(["2026-12-23T10:00:00Z", "2026-12-23T11:00:00Z"]);
    writeFileSync(join(dir, "runs", `${DATE}.jsonl`), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const result = await writeReport({ date: DATE, runsDir: join(dir, "runs"), stateDir: join(dir, "state"), discord: false, timeZone: "Nowhere/Land" });
    expect(result.html).toContain("Times are UTC");
    expect(readFileSync(join(dir, "runs", `${DATE}-report.md`), "utf8")).toContain("**Times are UTC.**");
    expect(isTimeZone("Nowhere/Land")).toBe(false);
  });

  it("computeReport without a zone is UTC, as before", () => {
    const data = computeReport({ date: DATE, records: [line(0, "shift", "shift_start", "start", [], { detail: `date=${DATE}` })], ledger: [] });
    expect(data.zone.name).toBe("UTC");
    expect(renderMarkdown(data, SKIPPED)).toContain("From 2026-12-21 01:00:00 to 2026-12-21 01:00:00");
  });
});

describe("the download chooser", () => {
  const records = night(["2026-12-23T10:00:00Z", "2026-12-23T10:05:00Z", "2026-12-23T11:00:00Z"]).map((r, i) => (i === 1 ? { ...r, issueKeys: ["A", 'B"'], detail: '=1+1, "q"\r\nz', cost: 0.5, tokensIn: 3, worker: "primary", model: "m", durationMs: 7 } : r));
  const data = report(records, "UTC");

  it("has the format list, all or filtered, a Download button, and no external asset", () => {
    const html = renderHtml(data, SKIPPED);
    for (const needle of ['id="xfmt"', '<option value="text">', '<option value="json">', '<option value="jsonl">', '<option value="csv">', '<option value="parquet">', 'id="xsel"', "all (3)", "filtered", 'id="xdl">Download</button>', "<form id=\"xf\""]) expect(html).toContain(needle);
    expect(html).toContain("npm run logs -- --date 2026-12-21 --format parquet");
    expect(html).not.toContain('href="2026-12-21.parquet"');
    expect(renderHtml(data, SKIPPED, undefined, true)).toContain('<a id="xpl" href="2026-12-21.parquet" download>');
    for (const external of ["<link", " src=", "@import", "url(", "<iframe", "http://"]) expect(html).not.toContain(external);
    expect(html).toContain("default-src 'none'");
  });

  it("the data block holds the records and cannot be closed by log text", () => {
    const hostile = [{ ...records[1]!, detail: "</script><script>alert(1)</script>" }];
    const html = renderHtml(computeReport({ date: DATE, records: hostile, ledger: [] }), SKIPPED);
    const block = /<script type="application\/json" id="logdata">([^<]*)<\/script>/.exec(html);
    expect(block).not.toBeNull();
    const parsed = JSON.parse(block![1]!) as LogRecord[];
    expect(parsed[0]!.detail).toBe("</script><script>alert(1)</script>");
  });

  // The browser makes these files from FORMAT_SCRIPT; run that very text and compare it with the server's writers.
  const browser = new Function(`${FORMAT_SCRIPT}return {text:nlText,json:nlJson,jsonl:nlJsonl,csv:nlCsv};`)() as Record<"text" | "json" | "jsonl" | "csv", (r: LogRecord[]) => string>;
  const plain = (r: LogRecord[]): LogRecord[] => JSON.parse(JSON.stringify(r.map((x) => exportRecord(x, (t) => t)))) as LogRecord[];

  it("makes Text, JSON, JSONL and CSV in the browser byte for byte as the server does", () => {
    const sample = plain(records);
    const server = records.map((r) => exportRecord(r, (t) => t)); // what the server's exports hold: fields in the export order
    expect(browser.text(sample)).toBe(renderText(server));
    expect(browser.json(sample)).toBe(renderJson(server));
    expect(browser.jsonl(sample)).toBe(renderJsonl(server));
    expect(browser.csv(sample)).toBe(renderCsv(server));
    expect(browser.csv([])).toBe(renderCsv([]));
    expect(browser.json([])).toBe(renderJson([]));
  });

  it("neutralises formulas the same way in the browser", () => {
    const hostile = ["=1", "+1", "-1", "@x", "\t=1", "  =1", "plain"].map((d) => rec("2026-12-23T10:00:00Z", "s", "a", { detail: d }));
    expect(browser.csv(plain(hostile))).toBe(renderCsv(hostile.map((r) => exportRecord(r, (t) => t))));
  });

  it("the page script wires the chooser, the filter choice and the parquet link", () => {
    expect(PAGE_SCRIPT).toContain('xsel.value==="filtered"');
    expect(PAGE_SCRIPT).toContain("URL.createObjectURL");
    expect(PAGE_SCRIPT).toContain("xpl.click()");
    expect(PAGE_SCRIPT).not.toContain("http");
    expect(PAGE_SCRIPT).not.toContain("${");
  });
});
