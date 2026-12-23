import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { logSkipped } from "../src/workflow/night-shift.js";
import { parseArgs, runCli } from "../src/cli.js";
import { RunLogger, type LogRecord } from "../src/log/run-logger.js";
import { computeReport, fixSummary, formatDuration, groupId } from "../src/report/compute.js";
import { buildMessage, postToDiscord, redact } from "../src/report/discord.js";
import { loadGroups, loadNight, nextDay, readLog, selectNight } from "../src/report/load.js";
import { escapeHtml, renderHtml } from "../src/report/render-html.js";
import { renderMarkdown } from "../src/report/render-md.js";
import { reportLink, reportPaths, writeReport } from "../src/report/reporter.js";
import { installSignalReporter, type SignalProcess } from "../src/report/signals.js";
import { runShift } from "../src/shift.js";
import type { FetchLike } from "../src/sonar/client.js";
import { DATE, EXPECTED, PR_A, PR_C, TARGET, cleanNight, failureNight, line, writeNight } from "./report-fixtures.js";
import { done } from "./fixer-helpers.js";
import { fakeGit } from "./git-helpers.js";
import { fakeWeb, rules, sonarIssue, targets, tmpConfig } from "./helpers.js";

const SKIPPED = { state: "skipped", detail: "DISCORD_WEBHOOK_URL is not set" } as const;

/**
 * The counts again, from the raw JSONL text and nothing else, written differently from `computeReport`: a
 * scan per question over the parsed lines, keyed by the issue keys on each line.
 */
function recount(raw: string) {
  const rows = raw.trim().split("\n").map((l) => JSON.parse(l) as LogRecord);
  const groupRows = rows.filter((r) => (r.agent === "fixer" || r.agent === "verifier") && r.issueKeys.length > 0);
  const keysOf = (pred: (r: LogRecord) => boolean) => new Set(groupRows.filter(pred).map((r) => [...r.issueKeys].sort().join("+")));
  const lastOf = (step: string) => {
    const last = new Map<string, string>();
    for (const r of groupRows) if (r.step === step) last.set([...r.issueKeys].sort().join("+"), r.outcome);
    return [...last.values()];
  };
  const finalOf = (outcome: string) => {
    const last = new Map<string, string>();
    for (const r of groupRows) if (r.step === "group_final") last.set([...r.issueKeys].sort().join("+"), r.outcome);
    return [...last.values()].filter((o) => o === outcome).length;
  };
  const triage = rows.filter((r) => r.step === "triage_skipped");
  return {
    fixed: keysOf((r) => r.step === "committed" && r.outcome === "ok" && !r.detail?.startsWith("retry")).size,
    testsGreen: { ok: lastOf("tests").filter((o) => o === "ok").length, total: lastOf("tests").length },
    gatePassed: { ok: lastOf("sonar_verdict").filter((o) => o === "ok").length, total: lastOf("sonar_verdict").length },
    regressions: keysOf((r) => (r.step === "tests" && r.outcome === "failed") || (r.step === "lint" && r.outcome === "failed") || r.step === "sonar_new_issues").size,
    rejected: finalOf("rejected"),
    skipped: finalOf("skipped"),
    gaveUp: finalOf("gave_up"),
    prsOpened: keysOf((r) => r.step === "pr_open").size,
    prsReady: finalOf("pr_open"),
    retriesUsed: groupRows.filter((r) => r.step === "retry" && r.outcome === "requested").length,
    notQueued: new Set(triage.flatMap((r) => r.issueKeys)).size,
    needsYou: new Set(triage.filter((r) => r.outcome === "needs_you").flatMap((r) => r.issueKeys)).size,
  };
}

describe("computeReport with a group verified again after a Sonar timeout", () => {
  it("shows the new final state, counts the group once, and keeps the earlier skip in the timeline only", () => {
    const keys = ["i1"];
    const records = [
      line(0, "shift", "shift_start", "started"),
      line(1, "fixer", "committed", "ok", keys, { worker: "primary", model: "claude-sonnet" }),
      line(2, "verifier", "pr_open", "created", keys, { detail: PR_A }),
      line(3, "verifier", "group_final", "skipped", keys, { detail: "sonar_analysis_timeout: no analysis of pull request #11" }),
      line(4, "shift", "shift_end", "ok"),
      line(10, "shift", "shift_start", "started"),
      line(11, "shift", "retry_sonar_timeouts", "requeued", [], { detail: "1 group(s) skipped on a SonarQube analysis timeout are verified again" }),
      line(12, "verifier", "sonar_verdict", "ok", keys),
      line(13, "verifier", "group_final", "pr_open", keys, { detail: PR_A }),
      line(14, "shift", "shift_end", "ok"),
    ];
    const ledger = [{ key: "g", target: TARGET, rule: "typescript:S7773", files: ["src/a.ts"], issueKeys: keys, lines: 2, state: "pr_open" as const, pr: { number: 11, url: PR_A }, createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z" }];
    const data = computeReport({ date: DATE, records, ledger });
    expect(data.counts).toMatchObject({ skipped: 0, prsReady: 1, fixed: 1 });
    expect(data.prs).toMatchObject([{ url: PR_A }]);
    expect(data.wrong.flatMap((s) => s.items).join("\n")).not.toContain("skipped by the Verifier");
    const labels = data.timeline.map((e) => e.label);
    expect(labels).toEqual(expect.arrayContaining([`skipped ${TARGET}`, `PR ready ${TARGET}`]));
    expect(labels.indexOf(`skipped ${TARGET}`)).toBeLessThan(labels.indexOf(`PR ready ${TARGET}`));
  });
});

describe("computeReport counts", () => {
  it("finds the counts the scenario declares, and the same ones a second scan of the raw log finds", () => {
    const n = writeNight(failureNight());
    const { records } = loadNight(n.runsDir, DATE);
    const data = computeReport({ date: DATE, records, ledger: loadGroups(n.stateDir) });
    expect(data.counts).toEqual(EXPECTED);
    expect(data.counts).toEqual(recount(readFileSync(join(n.runsDir, `${DATE}.jsonl`), "utf8")));
  });

  it("counts a clean night", () => {
    const data = computeReport({ date: DATE, ...cleanNight() });
    expect(data.counts).toMatchObject({ fixed: 1, testsGreen: { ok: 1, total: 1 }, gatePassed: { ok: 1, total: 1 }, regressions: 0, rejected: 0, skipped: 0, gaveUp: 0, prsOpened: 1, prsReady: 1, retriesUsed: 0 });
    expect(data.wrong).toEqual([]);
    expect(data.sonar).toEqual([{ target: TARGET, before: 10, after: 10, inPrs: 1 }]);
  });

  it("an empty night is empty, not invented", () => {
    const data = computeReport({ date: DATE, records: [], ledger: [] });
    expect(data.firstTime).toBeUndefined();
    expect(data.counts.fixed).toBe(0);
    expect(data.usage).toEqual([]);
    expect(renderMarkdown(data, SKIPPED)).toContain("no records for this night");
    expect(renderHtml(data, SKIPPED)).toContain("no records for this night");
    expect(renderHtml(data, SKIPPED)).toContain("No records, so no graph.");
  });

  it("sums cost from tirion_run lines only, and splits fixes by worker and model", () => {
    const { records, ledger } = failureNight();
    const data = computeReport({ date: DATE, records, ledger });
    // 0.4 + 0 + 0.5 + 0.2 + 0.3 + 0.1 + 0.1 on the primary (tirion_done and committed repeat nothing)
    expect(data.totals.cost).toBeCloseTo(1.6);
    expect(data.totals.tokensIn).toBe(1000 + 1000 + 1000 + 500 + 800 + 1000 + 1000);
    const primary = data.usage.find((u) => u.worker === "primary");
    const fallback = data.usage.find((u) => u.worker === "fallback");
    expect(primary).toMatchObject({ model: "claude-sonnet", fixes: 3 });
    expect(fallback).toMatchObject({ model: "gemma4:12b", fixes: 1, cost: 0 });
    expect(fixSummary(data.usage)).toBe("3 fixes by claude-sonnet, 1 by local gemma4:12b while the primary was unavailable");
    expect(fixSummary([])).toBe("no fixes");
    expect(fixSummary([{ worker: "primary", model: "m", runs: 1, fixes: 1, cost: 0, tokensIn: 0, tokensOut: 0 }])).toBe("1 fix by m");
  });

  it("lists the PRs waiting for approval with their links, from the ledger", () => {
    const data = computeReport({ date: DATE, ...failureNight() });
    expect(data.prs.map((p) => p.url).sort()).toEqual([PR_A, PR_C]);
    expect(data.prs.find((p) => p.url === PR_C)).toMatchObject({ files: ["src/c.ts", "src/d.ts"], issues: 2, rule: "typescript:S7773" });
  });

  it("reports SonarQube open issues before and after per target", () => {
    const data = computeReport({ date: DATE, ...failureNight() });
    expect(data.sonar).toEqual([{ target: TARGET, before: 127, after: 120, inPrs: 3 }]);
  });

  it("measures the waits and the fallback period from the log", () => {
    const data = computeReport({ date: DATE, ...failureNight() });
    expect(data.waiting).toMatchObject({ modelMs: 120_000, networkMs: 60_000, sonarMs: 300_000, usageLimitWaits: 1, networkWaits: 1 });
    expect(data.fallbacks).toHaveLength(1);
    expect(data.fallbacks[0]).toMatchObject({ model: "gemma4:12b", open: false });
    expect(Date.parse(data.fallbacks[0]!.to!) - Date.parse(data.fallbacks[0]!.from)).toBe(8 * 60_000);
    expect(data.waits.map((w) => w.kind).sort()).toEqual(["model", "network", "sonar"]);
  });

  it("keeps a fallback period open when the night ends on the fallback", () => {
    const records = [line(0, "shift", "shift_start", "start", [], { detail: `date=${DATE}` }), line(1, "fixer", "worker_switch", "switched_to_fallback", [], { model: "gemma4:12b", detail: "limit" }, "-"), line(5, "shift", "shift_end", "ok")];
    const data = computeReport({ date: DATE, records, ledger: [] });
    expect(data.fallbacks[0]).toMatchObject({ open: true });
    expect(data.wrong[0]!.items[0]).toContain("still on it at the end");
  });

  it("reads run errors, preflight failures and unfinished groups", () => {
    const records = [
      line(0, "shift", "shift_start", "start", [], { detail: `date=${DATE}` }),
      line(1, "fixer", "preflight", "preflight_failed", [], { worker: "primary", detail: "no worker answered" }, "-"),
      line(2, "shift", "pass_1", "failed", [], { detail: "scout: SonarQube returned HTTP 500" }, TARGET),
      line(3, "fixer", "identity_missing", "error", [], { detail: "identity_missing: git user.name not configured" }, TARGET),
      line(4, "fixer", "tirion_run", "ok", ["u1"]),
      line(5, "shift", "shift_end", "error", [], { detail: "boom" }),
    ];
    const ledger = [{ key: "u1", target: TARGET, rule: "typescript:S1", files: ["src/u.ts"], issueKeys: ["u1"], lines: 1, state: "fixing" as const, createdAt: "", updatedAt: "" }];
    const data = computeReport({ date: DATE, records, ledger, unreadable: 2 });
    const titles = data.wrong.map((s) => s.title);
    expect(titles).toEqual(["Run errors", "Left unfinished (they resume on the next start)", "The log itself"]);
    expect(data.wrong[0]!.items).toHaveLength(4);
  });

  it("lists new lint warnings that did not block", () => {
    const records = [line(0, "verifier", "lint_warnings", "not_blocking", ["u1"], { detail: "1 new lint warning(s) (not blocking): <root>/src/a.ts # warning Fresh new-rule" }, TARGET)];
    const data = computeReport({ date: DATE, records, ledger: [] });
    expect(data.wrong.map((s) => s.title)).toEqual(["New lint warnings (not blocking)"]);
    expect(data.wrong[0]!.items[0]).toContain("Fresh new-rule");
    expect(data.counts.regressions).toBe(0);
  });

  it("formats durations", () => {
    expect(formatDuration(5_000)).toBe("5s");
    expect(formatDuration(125_000)).toBe("2m 05s");
    expect(formatDuration(3_900_000)).toBe("1h 05m");
    expect(nextDay("2026-12-31")).toBe("2027-01-01");
    expect(groupId(["b", "a"])).toBe("a,b");
  });
});

describe("the report leads with what went wrong", () => {
  const n = writeNight(failureNight());
  const { records } = loadNight(n.runsDir, DATE);
  const data = computeReport({ date: DATE, records, ledger: loadGroups(n.stateDir) });
  const md = renderMarkdown(data, SKIPPED);

  it("puts the circuit breaker first, before everything else", () => {
    expect(data.wrong[0]!.title).toBe("The run stopped early");
    expect(data.wrong[0]!.items[0]).toContain("circuit breaker tripped");
    expect(md.indexOf("## What went wrong")).toBeLessThan(md.indexOf("## Counts"));
    expect(md.indexOf("### The run stopped early")).toBe(md.indexOf("## What went wrong") + "## What went wrong\n\n".length);
    expect(md.indexOf("circuit breaker")).toBeLessThan(md.indexOf("### Crashes and resumes"));
    const headings = [...md.matchAll(/^#{2,3} (.*)$/gm)].map((m) => m[1]);
    expect(headings.slice(0, 2)).toEqual(["What went wrong", "The run stopped early"]);
    expect(headings.indexOf("Counts")).toBeGreaterThan(headings.indexOf("Waiting on models, networks and analyses"));
  });

  it("names crashes and resumes, rejections with their reasons, skips, needs-you, give-ups and waits", () => {
    const titles = data.wrong.map((s) => s.title);
    expect(titles).toEqual([
      "The run stopped early",
      "Crashes and resumes",
      "Rejected by SonarQube or the tests",
      "Skipped",
      "Needs you (issues under .github/ or scripts/, which only a human may change)",
      "Gave up",
      "Waiting on models, networks and analyses",
    ]);
    expect(md).toContain("the process died; resumed at 01:20");
    expect(md).toContain("rejected by the tests");
    expect(md).toContain("failing: test/a.test.ts > keeps the angle");
    expect(md).toContain("rejected by SonarQube");
    expect(md).toContain("the PR quality gate is ERROR");
    expect(md).toContain("changed 3 files, over the cap of 1");
    expect(md).toContain("5 issue(s) were not queued: rule not on the allowlist");
    expect(md).toContain("1 issue(s) were skipped by the Verifier: sonar_analysis_timeout");
    expect(md).toContain("2 issue(s): path is off limits; files: .github/workflows/ci.yml, scripts/release.sh");
    expect(md).toContain("could not fix: needs a larger refactor");
    expect(md).toContain("1 usage-limit or model-unavailable wait(s)");
    expect(md).toContain("fallback period 01:23–01:31 on gemma4:12b");
    expect(md).toContain("time spent waiting: 8m 00s (model 2m 00s, network 1m 00s over 1 wait(s), SonarQube analysis 5m 00s)");
  });

  it("then gives the numbers, the PR links, the Sonar counts and the cost by worker and model", () => {
    expect(md).toContain("| Fixed (committed fixes) | 4 |");
    expect(md).toContain("| Tests green | 3/3 |");
    expect(md).toContain("| SonarQube gate passed | 2/3 |");
    expect(md).toContain(`[${PR_A}](${PR_A})`);
    expect(md).toContain("| Atharva2026/fabric.js | 127 | 120 | 3 |");
    expect(md).toContain("3 fixes by claude-sonnet, 1 by local gemma4:12b while the primary was unavailable");
    expect(md).toContain("| primary | claude-sonnet | 6 | 3 |");
    expect(md).toContain("Discord: skipped (DISCORD_WEBHOOK_URL is not set).");
  });

  it("the HTML dashboard has the same order and is self-contained", () => {
    const html = renderHtml(data, SKIPPED);
    expect(html.indexOf("What went wrong")).toBeLessThan(html.indexOf("<h2>Counts</h2>"));
    expect(html.indexOf("The run stopped early")).toBeLessThan(html.indexOf("Crashes and resumes"));
    expect(html).toContain("<svg");
    expect(html).toContain(`<a href="${PR_A}">`);
    for (const external of ["<link", " src=", "@import", "url(", "<iframe", "http://"]) expect(html).not.toContain(external);
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(html.match(/<script/g)).toHaveLength(2); // the constant script and the JSON data block of the downloads
    expect(html.match(/https?:\/\/[^"<\s)]*/g)?.every((u) => u.startsWith("https://github.com/") || u.startsWith("https://"))).toBe(true);
  });

  it("escapes what the log says", () => {
    expect(escapeHtml(`<b onclick="x">'&`)).toBe("&lt;b onclick=&quot;x&quot;&gt;&#39;&amp;");
    const bad = computeReport({ date: DATE, records: [line(0, "shift", "shift_start", "start", [], { detail: `date=${DATE}` }), line(1, "guard", "budget_stop", "stopped", [], { detail: "<script>alert(1)</script>" }, "-")], ledger: [] });
    expect(renderHtml(bad, SKIPPED)).not.toContain("<script>alert");
    expect(renderMarkdown(computeReport({ date: DATE, records: [line(1, "verifier", "tests", "failed", ["x"], { detail: "a | b\nc" })], ledger: [] }), SKIPPED)).toContain("a | b c");
  });
});

describe("selecting the night", () => {
  const start = (minute: number, date: string) => line(minute, "shift", "shift_start", "start", [], { detail: `date=${date}` });
  it("takes the next day's file while the same shift goes on, and stops at another night's start", () => {
    const today = [line(0, "shift", "target_start", "start"), start(10, DATE), line(20, "fixer", "x", "ok")];
    const tomorrow = [line(30, "fixer", "y", "ok"), start(40, "2026-12-22"), line(50, "fixer", "z", "ok")];
    expect(selectNight(today, tomorrow, DATE).map((r) => r.step)).toEqual(["shift_start", "x", "y"]);
  });

  it("reads a log without start markers whole", () => {
    const today = [line(0, "fixer", "a", "ok"), line(1, "fixer", "b", "ok")];
    expect(selectNight(today, [line(2, "fixer", "c", "ok")], DATE)).toHaveLength(2);
  });

  it("skips torn lines and missing files", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-torn-"));
    writeFileSync(join(dir, `${DATE}.jsonl`), `${JSON.stringify(line(0, "fixer", "a", "ok"))}\n{"time":"2026-12\n[1]\n\n`);
    expect(readLog(join(dir, `${DATE}.jsonl`))).toMatchObject({ unreadable: 2, records: [{ step: "a" }] });
    expect(readLog(join(dir, "none.jsonl"))).toEqual({ records: [], unreadable: 0 });
    expect(loadNight(dir, DATE).unreadable).toBe(2);
    expect(loadGroups(dir)).toEqual([]);
    writeFileSync(join(dir, "groups.json"), "{not json");
    expect(loadGroups(dir)).toEqual([]);
  });
});

describe("the Discord message", () => {
  const webhook = "https://discord.com/api/webhooks/123/SECRET-TOKEN";
  const data = computeReport({ date: DATE, ...failureNight() });

  it("is short, has the headline numbers and the link, and says what stopped the night", () => {
    const message = buildMessage(data, "https://reports.example/2026-12-21-report.html");
    expect(message).toContain("Clocking out early. Night shift 2026-12-21: circuit breaker tripped.");
    expect(message).toContain("Fixed 4 (tests green 3/3, gate passed 2/3), 2 PRs ready for you to approve.");
    expect(message).toContain("1 rejected, 1 skipped, 2 gave up, 1 regression");
    expect(message).toContain("2 issues under .github/ or scripts/ need a human.");
    expect(message).toContain("Report: https://reports.example/2026-12-21-report.html");
    expect(message.length).toBeLessThan(600);
    expect(buildMessage(computeReport({ date: DATE, ...cleanNight() }), "x")).toMatch(/^Clocking out\. Night shift 2026-12-21 is done\./);
  });

  it("posts it, never puts the webhook in the report, and reports a failure without the secret", async () => {
    const sent: { url: string; body: string }[] = [];
    const ok: FetchLike = async (url, init) => {
      sent.push({ url, body: init?.body ?? "" });
      return { ok: true, status: 204, json: async () => ({}) };
    };
    const n = writeNight(failureNight());
    const result = await writeReport({ date: DATE, runsDir: n.runsDir, stateDir: n.stateDir, webhookUrl: webhook, baseUrl: "https://reports.example", fetch: ok });
    expect(result.discord).toEqual({ state: "sent", detail: "" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(webhook);
    expect((JSON.parse(sent[0]!.body) as { content: string }).content).toContain("https://reports.example/2026-12-21-report.html");
    expect(sent[0]!.body).not.toContain("SECRET-TOKEN");
    for (const text of [result.markdown, result.html, readFileSync(reportPaths(n.runsDir, DATE).markdown, "utf8")]) expect(text).not.toContain("SECRET-TOKEN");
    expect(result.markdown).toContain("Discord: sent.");

    const broken: FetchLike = async () => {
      throw new Error(`connect failed for ${webhook}`);
    };
    const failed = await postToDiscord({ webhookUrl: webhook, message: "m", fetch: broken });
    expect(failed.state).toBe("failed");
    expect(failed.detail).not.toContain("SECRET-TOKEN");
    const http: FetchLike = async () => ({ ok: false, status: 500, json: async () => ({}) });
    expect(await postToDiscord({ webhookUrl: webhook, message: "m", fetch: http })).toEqual({ state: "failed", detail: "the webhook answered HTTP 500" });
  });

  it("skips quietly when unset, when not https, and with --no-discord, and the report says so", async () => {
    expect(await postToDiscord({ webhookUrl: undefined, message: "m" })).toEqual(SKIPPED);
    expect(await postToDiscord({ webhookUrl: "http://x", message: "m" })).toMatchObject({ state: "skipped" });
    const n = writeNight(cleanNight());
    const a = await writeReport({ date: DATE, runsDir: n.runsDir, stateDir: n.stateDir });
    expect(a.markdown).toContain("Discord: skipped (DISCORD_WEBHOOK_URL is not set).");
    const b = await writeReport({ date: DATE, runsDir: n.runsDir, stateDir: n.stateDir, webhookUrl: webhook, discord: false, fetch: async () => Promise.reject(new Error("must not be called")) });
    expect(b.markdown).toContain("Discord: skipped (--no-discord).");
    expect(redact(`a ${webhook} b`, [webhook, undefined, ""])).toBe("a [redacted] b");
  });

  it("links the local file when no base URL is set", () => {
    expect(reportLink({ runsDir: "/tmp/runs", date: DATE })).toBe("file:///tmp/runs/2026-12-21-report.html");
    expect(reportLink({ runsDir: "/tmp/runs", date: DATE, baseUrl: "https://r.example" })).toBe("https://r.example/2026-12-21-report.html");
  });
});

describe("Triage skips reach the report", () => {
  it("logSkipped writes a needs_you line for .github/ and scripts/ with the files, and the Reporter reads it", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-skip-"));
    const logger = new RunLogger(join(dir, "runs"), () => new Date(`${DATE}T02:00:00Z`));
    logger.log({ agent: "shift", target: "-", step: "shift_start", outcome: "start", detail: `date=${DATE}` });
    const rejected = [
      { issueKeys: ["w1"], reason: "path is off limits", file: ".github/workflows/ci.yml", needsYou: true },
      { issueKeys: ["w2"], reason: "path is off limits", file: "scripts/release.sh", needsYou: true },
      { issueKeys: ["r1"], reason: "rule not on the allowlist", file: "src/x.ts" },
      { issueKeys: ["h1"], reason: "group already handled" },
    ];
    logSkipped(logger, TARGET, rejected);
    logSkipped(logger, TARGET, rejected.slice(0, 1)); // a second pass reports again; the report counts once
    const { records } = loadNight(join(dir, "runs"), DATE);
    expect(records.filter((r) => r.step === "triage_skipped").map((r) => r.outcome)).toEqual(["needs_you", "skipped", "needs_you"]);
    const data = computeReport({ date: DATE, records, ledger: [] });
    expect(data.counts).toMatchObject({ notQueued: 3, needsYou: 2 });
    const needs = data.wrong.find((s) => s.title.startsWith("Needs you"))!;
    expect(needs.items).toEqual([`${TARGET}: 2 issue(s): path is off limits; files: .github/workflows/ci.yml, scripts/release.sh`]);
  });
});

describe("the report command", () => {
  it("parses --no-discord and writes both files from the log", async () => {
    expect(parseArgs(["report", "--date", DATE, "--no-discord"])).toMatchObject({ command: "report", date: DATE, noDiscord: true });
    const n = writeNight(failureNight());
    const out: string[] = [];
    const code = await runCli(["report", "--date", DATE, "--no-discord"], {
      cwd: n.dir,
      env: { DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/TOKEN" },
      io: { out: (l) => out.push(l), err: (l) => out.push(`err ${l}`) },
      fetch: async () => Promise.reject(new Error("no network in this test")),
    });
    expect(code).toBe(0);
    expect(out[0]).toContain(`${DATE}-report.md`);
    expect(out[0]).toContain("discord: skipped, --no-discord");
    expect(existsSync(join(n.runsDir, `${DATE}-report.md`))).toBe(true);
    expect(readFileSync(join(n.runsDir, `${DATE}-report.html`), "utf8")).toContain("<svg");
    expect(readFileSync(join(n.runsDir, `${DATE}-report.md`), "utf8")).toContain("### The run stopped early");
  });

  it("defaults to today and rejects flags that do not belong", async () => {
    const n = writeNight(cleanNight());
    const out: string[] = [];
    expect(await runCli(["report"], { cwd: n.dir, env: {}, now: () => new Date(`${DATE}T12:00:00Z`), io: { out: (l) => out.push(l), err: (l) => out.push(l) } })).toBe(0);
    expect(out[0]).toContain(`${DATE}-report.md`);
    out.length = 0;
    expect(await runCli(["report", "--target", "a/b"], { cwd: n.dir, env: {}, io: { out: (l) => out.push(l), err: (l) => out.push(l) } })).toBe(1);
    expect(out[0]).toMatch(/only takes/);
  });
});

describe("signals", () => {
  function fakeProcess() {
    const handlers = new Map<string, () => void>();
    const exits: number[] = [];
    const proc: SignalProcess = {
      once: (s, h) => void handlers.set(s, h),
      off: (s, h) => void (handlers.get(s) === h && handlers.delete(s)),
      exit: (c) => void exits.push(c),
    };
    return { proc, handlers, exits };
  }

  it("on SIGTERM the Reporter writes what it knows and the process exits 143", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-signal-"));
    const logger = new RunLogger(join(dir, "runs"), () => new Date(`${DATE}T02:00:00Z`));
    logger.log({ agent: "shift", target: "-", step: "shift_start", outcome: "start", detail: `date=${DATE}` });
    logger.log({ agent: "fixer", target: TARGET, issueKeys: ["a1"], step: "committed", outcome: "ok", detail: "abc: fix", worker: "primary", model: "m" });
    const f = fakeProcess();
    const off = installSignalReporter({ proc: f.proc, logger, control: {}, report: () => writeReport({ date: DATE, runsDir: join(dir, "runs"), stateDir: join(dir, "state"), logger }) });
    expect([...f.handlers.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
    f.handlers.get("SIGTERM")!();
    f.handlers.get("SIGINT")!(); // a second signal while reporting is ignored
    await vi_waitFor(() => f.exits.length > 0);
    expect(f.exits).toEqual([143]);
    const md = readFileSync(join(dir, "runs", `${DATE}-report.md`), "utf8");
    expect(md).toContain("### The run stopped early");
    expect(md).toContain("interrupted by a signal: received SIGTERM");
    expect(md).toContain("| Fixed (committed fixes) | 1 |");
    off();
    expect(f.handlers.size).toBe(0);
  });

  it("a guard that exists is told to stop, and a failing report does not stop the exit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-signal2-"));
    const logger = new RunLogger(join(dir, "runs"), () => new Date(`${DATE}T02:00:00Z`));
    const requested: string[] = [];
    const guard = { requestStop: (d: string) => requested.push(d) } as unknown as NonNullable<Parameters<typeof installSignalReporter>[0]["control"]["guard"]>;
    const f = fakeProcess();
    installSignalReporter({ proc: f.proc, logger, control: { guard }, report: () => Promise.reject(new Error("disk full")) });
    f.handlers.get("SIGINT")!();
    await vi_waitFor(() => f.exits.length > 0);
    expect(f.exits).toEqual([130]);
    expect(requested).toEqual(["received SIGINT"]);
    expect(readFileSync(join(dir, "runs", `${DATE}.jsonl`), "utf8")).toContain("disk full");
  });
});

async function vi_waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
}

describe("a shift ends with its report", () => {
  it("writes the report when the circuit breaker stopped the night, led by the breaker, and marks start and end", async () => {
    const issues = [1, 2, 3, 4].map((n) => sonarIssue("Atharva2026_fabric.js", n, { component: `Atharva2026_fabric.js:src/f${n}.ts` }));
    const web = fakeWeb({ issues: { "Atharva2026_fabric.js": issues } });
    const { config } = tmpConfig();
    const logger = new RunLogger(config.runsDir, () => new Date(`${DATE}T22:00:00Z`));
    await runShift({
      noVerify: true,
      config: { ...config, circuitBreakerFailures: 2 },
      targets: [targets[0]!],
      rules,
      logger,
      date: DATE,
      fetch: web.fetch,
      git: fakeGit({ "-c": () => "1\t1\tsrc/f1.ts\n" }).git,
      worker: async (input) => (input.key === "preflight" ? done("OK") : done("RESULT: could_not_fix — too hard")),
    });
    const md = readFileSync(join(config.runsDir, `${DATE}-report.md`), "utf8");
    expect(md.indexOf("### The run stopped early")).toBeGreaterThan(0);
    expect(md.indexOf("### The run stopped early")).toBeLessThan(md.indexOf("## Counts"));
    expect(md).toContain("circuit breaker tripped: 2 failures in a row (limit 2)");
    expect(md).toContain("| Gave up | 2 |");
    expect(md).toContain("| Atharva2026/fabric.js | 4 | 4 | 0 |");
    expect(existsSync(join(config.runsDir, `${DATE}-report.html`))).toBe(true);
    const steps = readFileSync(join(config.runsDir, `${DATE}.jsonl`), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as LogRecord).step);
    expect(steps.filter((s) => s === "shift_start" || s === "shift_end")).toEqual(["shift_start", "shift_end"]);
  });

  it("a dry run writes no report", async () => {
    const web = fakeWeb({ issues: {} });
    const { config } = tmpConfig();
    await runShift({ config, targets: [targets[0]!], rules, logger: new RunLogger(config.runsDir, () => new Date(`${DATE}T22:00:00Z`)), date: DATE, fetch: web.fetch, dryRun: true });
    expect(existsSync(join(config.runsDir, `${DATE}-report.md`))).toBe(false);
  });
});
