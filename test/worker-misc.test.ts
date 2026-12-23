import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { QUOTA_GRACE_MS, QUOTA_MAX_WAIT_MS, classifyFailure, classifyOutcome, failureSummary, parseResult, parseTirionUsage, quotaWaitMs } from "../src/worker/answer.js";
import { ollamaReachable } from "../src/worker/ollama.js";
import { WorkerStateStore } from "../src/worker/state.js";
import { GUIDELINE_MAX_CHARS, buildTask, readGuidelines } from "../src/worker/task.js";

describe("parseResult", () => {
  it.each([
    ["RESULT: fixed — used Number.parseInt", "fixed", "used Number.parseInt"],
    ["Done.\n\nRESULT: could_not_fix — needs an API change\n", "could_not_fix", "needs an API change"],
    ["**RESULT: fixed** - hyphen style", "fixed", "hyphen style"],
    ["result: fixed – en dash", "fixed", "en dash"],
    ["RESULT: fixed", "fixed", ""],
    ["RESULT: could_not_fix: colon", "could_not_fix", "colon"],
    ["RESULT: could_not_fix — no\nRESULT: fixed — yes after all", "fixed", "yes after all"],
  ])("reads %j", (answer, result, explanation) => {
    expect(parseResult(answer)).toEqual({ result, explanation });
  });

  it.each([
    ["> *RESULT: fixed* — bold and quoted *", "fixed", "bold and quoted"],
    ["  - `RESULT: could_not_fix` : `code` style  ", "could_not_fix", "`code` style"],
    ["RESULT: fixed — \u2014 double dash", "fixed", "— double dash"],
    ["RESULT: fixed \t * _ \n\nthanks", "fixed", ""],
    ["RESULT: fixed\n- reason on the next line", "fixed", "reason on the next line"],
    ["RESULT: fixed —\n   split reason", "fixed", "split reason"],
    ["RESULT: fixed — a\r\nnext line", "fixed", "a"],
    ["RESULT:\n fixed", "fixed", ""],
  ])("reads the decorated or split form %j", (answer, result, explanation) => {
    expect(parseResult(answer)).toEqual({ result, explanation });
  });

  it.each([
    "RESULT: fixed because it works",
    "RESULT: fixedly done",
    "RESULT: unfixed",
    "see RESULT: fixed — mid line",
    "RESULT: fixed also\nmore",
  ])("rejects %j", (answer) => {
    expect(parseResult(answer).result).toBe("unknown");
  });

  it("skips a RESULT line that is the reason of an earlier one", () => {
    expect(parseResult("RESULT: fixed —\nRESULT: could_not_fix — nested")).toEqual({ result: "fixed", explanation: "RESULT: could_not_fix — nested" });
  });

  it("stays fast on long runs of whitespace and decoration", () => {
    const started = performance.now();
    for (const filler of [" ", "*", " *", "\n"]) {
      parseResult(`RESULT: fixed${filler.repeat(50_000)}x`);
      parseResult(`${filler.repeat(50_000)}RESULT: fixed — ${filler.repeat(50_000)}`);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("does not take the template line for an answer, and keeps the start of an answer without a RESULT", () => {
    const parsed = parseResult("I think so.\nRESULT: fixed | could_not_fix — <reason>");
    expect(parsed.result).toBe("unknown");
    expect(parsed.explanation).toBe("I think so. RESULT: fixed | could_not_fix — <reason>");
    expect(parseResult("x".repeat(1000)).explanation).toHaveLength(300);
  });
});

describe("parseTirionUsage", () => {
  it("reads tokens and cost from the last tirion: completed line", () => {
    const stderr = "noise\ntirion: completed in 1s · 5 input / 2 output tokens · $0.0001\ntirion: completed in 3.2s · 1,200 input / 340 output tokens · $0.0123\n";
    expect(parseTirionUsage(stderr)).toEqual({ tokensIn: 1200, tokensOut: 340, cost: 0.0123 });
  });

  it("reads key=value styles and tolerates missing pieces", () => {
    expect(parseTirionUsage("tirion: completed input=10 output=20 cost=0.5")).toEqual({ tokensIn: 10, tokensOut: 20, cost: 0.5 });
    expect(parseTirionUsage("tirion: completed in 3s")).toEqual({});
    expect(parseTirionUsage("tirion: completed 7 in")).toEqual({ tokensIn: 7 });
  });

  it("reads dollar amounts, cost keys and long digit runs", () => {
    expect(parseTirionUsage("tirion: completed cost: $ 0.25")).toEqual({ cost: 0.25 });
    expect(parseTirionUsage("tirion: completed cost $0.75")).toEqual({ cost: 0.75 });
    expect(parseTirionUsage("tirion: completed cost=3")).toEqual({ cost: 3 });
    expect(parseTirionUsage("tirion: completed 1,234,567  output")).toEqual({ tokensOut: 1234567 });
    expect(parseTirionUsage(`tirion: completed ${"9".repeat(30_000)}x`)).toEqual({});
    expect(parseTirionUsage(`tirion: completed cost${" ".repeat(30_000)}x`)).toEqual({});
  });

  it("is empty without the line", () => {
    expect(parseTirionUsage("")).toEqual({});
    expect(parseTirionUsage("some other: completed")).toEqual({});
  });
});

describe("classifyFailure", () => {
  it.each([
    "provider stream failed",
    "error: This Claude plan is unavailable. Check the session's provider and try again.",
    "quota exhausted; resets in 2h 25m (2026-12-21 12:50)",
    "usage limit",
    "rate limit",
    "overloaded",
    "Claude Code stopped before it answered",
    "Claude AI usage limit reached|1766300000",
    "rate_limit_error",
    "You have hit your 5-hour limit",
    "HTTP 503 Service Unavailable",
    "API Error: 529 overloaded_error",
    "Too Many Requests",
    "read ECONNRESET",
    "socket hang up",
  ])("%s is transient", (text) => {
    expect(classifyFailure("", text)).toBe("transient");
  });

  it.each(["unknown flag --wat", "", "permission denied", "no such file: src/a.ts"])("%j is permanent", (text) => {
    expect(classifyFailure(text, "")).toBe("permanent");
  });

  it("summarises with the line that explains the failure", () => {
    expect(failureSummary("starting\n  provider stream failed: 503  \nbye")).toBe("provider stream failed: 503");
    expect(failureSummary("one\nlast line")).toBe("last line");
    expect(failureSummary("")).toBe("no output");
    expect(failureSummary("x".repeat(50), 10)).toHaveLength(10);
  });
});

describe("quotaWaitMs", () => {
  const at = (y: number, mo: number, d: number, h: number, mi: number) => new Date(y, mo - 1, d, h, mi).getTime();

  it("waits until the announced reset plus two minutes", () => {
    const now = at(2026, 12, 21, 10, 25);
    expect(quotaWaitMs("quota exhausted; resets in 2h 25m (2026-12-21 12:50)", now)).toBe(2 * 3_600_000 + 25 * 60_000 + QUOTA_GRACE_MS);
  });

  it("caps the wait at six hours and never goes negative", () => {
    const now = at(2026, 12, 21, 0, 0);
    expect(quotaWaitMs("quota exhausted; resets in 20h (2026-12-21 20:00)", now)).toBe(QUOTA_MAX_WAIT_MS);
    expect(quotaWaitMs("quota exhausted; resets at 2026-12-20 10:00", now)).toBe(0);
  });

  it("counts a relative reset from now when there is no clock time", () => {
    expect(quotaWaitMs("quota exhausted; resets in 1h 30m", 1_000)).toBe(90 * 60_000 + QUOTA_GRACE_MS);
    expect(quotaWaitMs("usage limit; resets in 45m", 0)).toBe(45 * 60_000 + QUOTA_GRACE_MS);
    expect(quotaWaitMs("quota exhausted; resets in 3h", 0)).toBe(3 * 3_600_000 + QUOTA_GRACE_MS);
  });

  it("is undefined when the text names no reset", () => {
    expect(quotaWaitMs("rate limit", 0)).toBeUndefined();
    expect(quotaWaitMs("quota exhausted; resets in soon", 0)).toBeUndefined();
    expect(quotaWaitMs("quota exhausted; resets at 2026-13-45 99:99", 0)).toBeUndefined();
  });
});

describe("ollamaReachable", () => {
  it("is true when /api/tags answers OK, false on an error status or a thrown error", async () => {
    const urls: string[] = [];
    const ok = async (url: string) => {
      urls.push(url);
      return { ok: true, status: 200, json: async () => ({}) };
    };
    expect(await ollamaReachable(ok, "http://127.0.0.1:11434")).toBe(true);
    expect(urls).toEqual(["http://127.0.0.1:11434/api/tags"]);
    expect(await ollamaReachable(async () => ({ ok: false, status: 500, json: async () => ({}) }), "http://x")).toBe(false);
    expect(
      await ollamaReachable(async () => {
        throw new Error("ECONNREFUSED");
      }, "http://x"),
    ).toBe(false);
  });
});

describe("WorkerStateStore", () => {
  const path = () => join(mkdtempSync(join(tmpdir(), "nc-ws-")), "state", "worker.json");

  it("starts fresh, saves every update and reloads it", () => {
    const p = path();
    const a = new WorkerStateStore(p);
    expect(a.get()).toEqual({ active: "primary", consecutiveTransient: 0, backoffIndex: 0 });
    a.update({ active: "fallback", consecutiveTransient: 2, backoffIndex: 1, nextAttemptAt: 5, lastProbeAt: 6, switchedAt: 7, switchReason: "why" });
    expect(new WorkerStateStore(p).get()).toEqual({ active: "fallback", consecutiveTransient: 2, backoffIndex: 1, nextAttemptAt: 5, lastProbeAt: 6, switchedAt: 7, switchReason: "why" });
    a.update({ nextAttemptAt: undefined, switchReason: undefined });
    expect(new WorkerStateStore(p).get()).toEqual({ active: "fallback", consecutiveTransient: 2, backoffIndex: 1, lastProbeAt: 6, switchedAt: 7 });
  });

  it("ignores fields of the wrong type in a damaged file", () => {
    const p = path();
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, JSON.stringify({ active: "elsewhere", consecutiveTransient: "x", nextAttemptAt: "soon", switchReason: 3 }));
    expect(new WorkerStateStore(p).get()).toEqual({ active: "primary", consecutiveTransient: 0, backoffIndex: 0 });
  });
});

describe("readGuidelines and buildTask", () => {
  const tree = () => mkdtempSync(join(tmpdir(), "nc-task-"));
  const base = { rules: { maxLinesPerGroup: 40, maxFilesPerGroup: 3 }, repo: "a/b", branch: "main" };
  const group = {
    rule: "typescript:S7773",
    files: ["src/a.ts"],
    issueKeys: ["i1", "i2"],
    issues: [
      { key: "i1", startLine: 4, endLine: 4, message: "first" },
      { key: "i2", startLine: 9, endLine: 12, message: "second" },
    ],
  };

  it("reads AGENTS.md and CONTRIBUTING.md, trimmed, and skips missing, empty or unreadable ones", () => {
    const dir = tree();
    writeFileSync(join(dir, "AGENTS.md"), "x".repeat(GUIDELINE_MAX_CHARS + 50));
    mkdirSync(join(dir, ".github"));
    writeFileSync(join(dir, ".github", "CONTRIBUTING.md"), "  be nice  ");
    writeFileSync(join(dir, "CONTRIBUTING.md"), "   ");
    mkdirSync(join(dir, "docs", "CONTRIBUTING.md"), { recursive: true }); // a directory, not a file: unreadable
    const found = readGuidelines(dir);
    expect(found.map((g) => g.name)).toEqual(["AGENTS.md", ".github/CONTRIBUTING.md"]);
    expect(found[0]).toMatchObject({ truncated: true });
    expect(found[0]!.text).toHaveLength(GUIDELINE_MAX_CHARS);
    expect(found[1]).toEqual({ name: ".github/CONTRIBUTING.md", text: "be nice", truncated: false });
    expect(readGuidelines(tree())).toEqual([]);
  });

  it("asks for the smallest correct change, names every issue and ends with the RESULT instruction", () => {
    const task = buildTask({ ...base, group, ruleName: "Prefer X", guidelines: [{ name: "AGENTS.md", text: "use tabs", truncated: true }] });
    expect(task).toContain("a/b (branch main)");
    expect(task).toContain("Rule: typescript:S7773 — Prefer X");
    expect(task).toContain("1. src/a.ts:4 — first (issue i1)");
    expect(task).toContain("2. src/a.ts:9-12 — second (issue i2)");
    expect(task).toContain("smallest correct change that resolves exactly these issues");
    expect(task).toContain("Do not change public APIs");
    expect(task).toContain("lockfiles, configuration files, anything under .github/ or scripts/");
    expect(task).toContain("Do not run installs");
    expect(task).toContain("--- AGENTS.md (trimmed) ---\nuse tabs\n--- end AGENTS.md ---");
    expect(task.trimEnd().split("\n").slice(-4)).toEqual([
      "End your answer with exactly one line, and nothing after it:",
      "RESULT: fixed — <one-sentence reason>",
      "or, when you could not fix them safely within these rules:",
      "RESULT: could_not_fix — <one-sentence reason>",
    ]);
  });

  it("says so when there are no guidelines, and omits an unknown rule name", () => {
    const task = buildTask({ ...base, group, guidelines: [] });
    expect(task).toContain("The repository has no AGENTS.md or CONTRIBUTING.md.");
    expect(task).toContain("Rule: typescript:S7773\n");
  });
});

describe("classifyOutcome", () => {
  const mocha = "`npx mocha test/unit-tests/expression/transform` exits 1 with `ENOTFOUND registry.npmjs.org`; the sandbox cannot reach the registry.";

  it("ignores network errors an answer quotes from a command it ran", () => {
    expect(classifyOutcome({ stderr: "", answer: mocha }).failure).toBe("permanent");
    expect(classifyOutcome({ stderr: "tirion: completed in 3s", answer: "connection reset by peer while fetching" }).failure).toBe("permanent");
    expect(classifyOutcome({ stderr: "", answer: `${"The code rate limit handler was changed. ".repeat(20)}` }).failure).toBe("permanent");
  });

  it.each([
    "provider stream failed",
    "quota exhausted; resets in 2h 25m (2026-12-21 12:50)",
    "read ECONNRESET",
    "Error: connection reset by the provider",
    "getaddrinfo ENOTFOUND api.anthropic.com",
  ])("recognises %j in stderr, whatever the answer says", (text) => {
    expect(classifyOutcome({ stderr: text, answer: "RESULT: fixed — done" })).toEqual({ failure: "transient", text });
  });

  it("recognises a clean exit whose whole answer is a provider error, but not a network code there", () => {
    expect(classifyOutcome({ stderr: "", answer: "Claude Code stopped before it answered" }).failure).toBe("transient");
    expect(classifyOutcome({ stderr: "", answer: "read ECONNRESET" }).failure).toBe("permanent");
    expect(classifyOutcome({ stderr: "", answer: "" })).toEqual({ failure: "permanent", text: "" });
  });
});
