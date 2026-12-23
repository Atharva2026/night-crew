import { describe, expect, it } from "vitest";
import type { LogRecord } from "../src/log/run-logger.js";
import { computeReport } from "../src/report/compute.js";
import { renderHtml } from "../src/report/render-html.js";
import { PAGE_SCRIPT, contentSecurityPolicy } from "../src/report/render-log.js";
import { renderMarkdown } from "../src/report/render-md.js";
import { DATE, TARGET, cleanNight, failureNight, line } from "./report-fixtures.js";

const SKIPPED = { state: "skipped" as const, detail: "--no-discord" };
const html = (records: LogRecord[]) => renderHtml(computeReport({ date: DATE, records, ledger: [] }), SKIPPED);

describe("the HTML report: graph and actual logs", () => {
  const night = failureNight();
  const data = computeReport({ date: DATE, ...night });
  const page = renderHtml(data, SKIPPED);

  it("keeps What went wrong first, with jump links at the top and the time zone named at the top, by the timeline and in the log", () => {
    expect(page.indexOf('<nav aria-label="Jump to">')).toBeLessThan(page.indexOf('<h2 id="wrong">'));
    for (const id of ["wrong", "prs", "timeline", "logs"]) expect(page).toContain(`<a href="#${id}">`);
    expect(page.indexOf('<h2 id="wrong">')).toBeLessThan(page.indexOf("<h2>Counts</h2>"));
    expect(page.indexOf("Times are UTC")).toBeLessThan(page.indexOf('<h2 id="wrong">'));
    expect(page.match(/Times are UTC/g)).toHaveLength(3);
    expect(page.indexOf('id="timeline"')).toBeLessThan(page.indexOf('id="logs"'));
  });

  it("has every record of the night in order, each with a stable id", () => {
    const ids = [...page.matchAll(/<li class="rec" id="r(\d+)"/g)].map((m) => Number(m[1]));
    expect(ids).toEqual(night.records.map((_, i) => i + 1));
    expect(page).toContain(`showing ${night.records.length} of ${night.records.length} records`);
    expect(page).toContain("the PR quality gate is ERROR\n\n(after 2 Fixer retries)");
    expect(page).toContain(`<a href="${DATE}.jsonl">`);
  });

  it("has the log closed at first and the filter controls hidden until the script runs", () => {
    expect(page).toMatch(/<details id="logbox">/);
    expect(page).not.toMatch(/<details id="logbox" open/);
    expect(page).toMatch(/<form id="lf" class="filters" hidden>/);
    for (const id of ["lq", "la", "lt", "lo", "lp"]) expect(page).toContain(`id="${id}"`);
  });

  it("gives each row the data attributes the filters read", () => {
    const failed = page.match(/<li class="rec" id="r\d+" data-agent="verifier" data-target="Atharva2026\/fabric\.js" data-outcome="failed" data-problem[^>]*>/);
    expect(failed).not.toBeNull();
    expect(page).toMatch(/<li class="rec" id="r\d+" data-agent="fixer" data-target="Atharva2026\/fabric\.js" data-outcome="ok" data-node="n\d+"(?: data-turn="a\d+")?>/);
    expect(page).toContain('<option value="guard">guard</option>');
    expect(page).toContain('<option value="waiting_for_model">waiting_for_model</option>');
    const problems = night.records.filter((r) => r.outcome === "failed").length;
    expect(problems).toBeGreaterThan(0);
    expect(page.match(/ data-problem/g)!.length).toBeGreaterThanOrEqual(problems);
  });

  it("links every node to its first record and carries the node id on its records", () => {
    const links = [...page.matchAll(/<a class="gn" href="#r(\d+)" data-node="(n\d+)"/g)];
    expect(links.length).toBeGreaterThan(10);
    for (const [, record, node] of links) {
      expect(page).toContain(`id="r${record}"`);
      expect(page).toContain(`data-node="${node}"`);
    }
    expect(page).toContain('<ul class="legend" aria-label="Legend">');
    expect(page).toContain("shift not running");
    expect(page).toMatch(/not running \d+m \d\ds/);
  });

  it("is one self-contained file with a single constant script (plus one JSON data block) and a CSP that allows only it", () => {
    expect(page.match(/<script>/g)).toHaveLength(1);
    expect(page.match(/<script type="application\/json" id="logdata">/g)).toHaveLength(1);
    expect(page.match(/<script/g)).toHaveLength(2);
    expect(page).toContain(`<script>${PAGE_SCRIPT}</script>`);
    expect(page).toContain(contentSecurityPolicy());
    expect(contentSecurityPolicy()).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    for (const external of ["<link", " src=", "@import", "url(", "<iframe", "http://"]) expect(page).not.toContain(external);
    expect(page).toContain("prefers-color-scheme:dark");
    expect(page).toContain('name="viewport"');
  });

  it("never puts log text into the script", () => {
    expect(PAGE_SCRIPT).not.toContain("${");
    const secret = "UNIQUE-DETAIL-MARKER-123";
    const withMarker = html([line(0, "shift", "shift_start", "start", [], { detail: secret }), line(1, "verifier", "tests", "failed", ["a"], { detail: secret })]);
    const script = withMarker.slice(withMarker.indexOf("<script>"), withMarker.lastIndexOf("</script>"));
    expect(script).not.toContain(secret);
    expect(PAGE_SCRIPT).not.toContain(secret);
  });
});

describe("hostile log text", () => {
  const hostile = '</script><img src=x onerror=alert(1)><script>alert(2)</script>"\'&';
  const records = [
    line(0, "shift", "shift_start", "start", [], { detail: hostile }),
    line(1, hostile, hostile, hostile, [hostile], { detail: hostile, worker: hostile, model: hostile }, hostile),
    line(2, "verifier", "tests", "failed", ["a"], { detail: hostile }),
    line(3, "guard", "circuit_breaker", "stopped", [], { detail: hostile }, "-"),
    line(4, "shift", "target_end", "pass_failed", [], { detail: hostile }, hostile),
  ];
  const page = html(records);

  it("escapes it everywhere: graph, log, filters and attributes", () => {
    expect(page).not.toContain("<img");
    expect(page.match(/<script/g)).toHaveLength(2);
    expect(page.match(/<\/script>/g)).toHaveLength(2);
    expect(page).not.toContain("onerror=alert(1)>");
    expect(page).toContain("&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;");
    expect(page).toContain('data-agent="&lt;/script&gt;');
  });
});

describe("the HTML report for small and empty nights", () => {
  it("an empty night has no graph and no log rows, and says so", () => {
    const page = html([]);
    expect(page).toContain("The log has no records for this night.");
    expect(page).toContain("No records, so no graph.");
    expect(page).toContain("showing 0 of 0 records");
    expect(page).not.toContain('<li class="rec"');
  });

  it("a night of one record has one node and one row", () => {
    const page = html([line(0, "fixer", "checkout_fetch", "ok", ["a"], { detail: "fetched" })]);
    expect(page.match(/<li class="rec"/g)).toHaveLength(1);
    expect(page.match(/<a class="gn"/g)).toHaveLength(1);
    expect(page).toContain('href="#r1"');
    expect(page).toContain("showing 1 of 1 records");
  });

  it("a clean night is readable and the reporter's own lines stay out", () => {
    const records = [...cleanNight().records, line(10, "reporter", "report_written", "ok", [], { detail: "x" }, "-")];
    const page = html(records);
    expect(page.match(/<li class="rec"/g)).toHaveLength(records.length - 1);
    expect(page).not.toContain("report_written");
  });

  it("shows long details whole, and cost, duration and tokens of a record", () => {
    const long = "word ".repeat(3000);
    const page = html([line(0, "fixer", "tirion_run", "ok", ["a"], { detail: long, cost: 0.4, durationMs: 90_000, worker: "primary", model: "m", tokensIn: 10, tokensOut: 2 })]);
    expect(page).toContain(long);
    expect(page).toContain("$0.4000");
    expect(page).toContain("1m 30s");
    expect(page).toContain("worker primary/m · tokens 10/2");
  });
});

describe("size", () => {
  it("stays reasonable for 1200 records", () => {
    const records: LogRecord[] = [line(0, "shift", "shift_start", "start", [], { detail: `date=${DATE}` })];
    for (let i = 0; i < 1198; i++) records.push(line(1 + Math.floor(i / 4), i % 4 === 0 ? "verifier" : "fixer", ["checkout_fetch", "tests", "committed", "install"][i % 4]!, "ok", [`k${i}`], { detail: `detail of the step number ${i}, with some text to wrap around the page`, durationMs: 1200 }, TARGET));
    records.push(line(400, "shift", "shift_end", "ok"));
    const page = html(records);
    expect(page.match(/<li class="rec"/g)).toHaveLength(1200);
    // Each record is on the page twice: as a row, and in the JSON the download buttons read.
    expect(page.length).toBeLessThan(1_000_000);
    expect(page.match(/<a class="gn"/g)!.length).toBeLessThanOrEqual(60);
  });
});

describe("the Markdown report", () => {
  it("keeps its content and points to the graph and the full log in the HTML", () => {
    const md = renderMarkdown(computeReport({ date: DATE, ...failureNight() }), SKIPPED);
    expect(md).toContain("## Timeline");
    expect(md).toContain("the timeline as a graph of connected nodes and the full log of every record");
    expect(md).toContain("- 01:00:00 shift started");
  });
});
