import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { triage } from "../src/agents/triage.js";
import { loadConfig } from "../src/config/env.js";
import { parseRules } from "../src/config/rules.js";
import { RunLogger, formatLine } from "../src/log/run-logger.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import { rules } from "./helpers.js";

const tmp = () => mkdtempSync(join(tmpdir(), "nc-p1-"));

describe("worker config", () => {
  it("has the phase 1 defaults", () => {
    const c = loadConfig({}, "/repo");
    expect(c).toMatchObject({
      workersFile: "/repo/workers.json",
      workerTimeoutMs: 15 * 60_000,
      backoffMinutes: [1, 5, 15, 30],
      fallbackAfterFailures: 2,
      fallbackProbeMinutes: 30,
      ollamaBaseUrl: "http://127.0.0.1:11434",
    });
  });

  it("reads overrides, and drops trailing slashes from the Ollama URL", () => {
    const c = loadConfig(
      { WORKERS_FILE: "w.json", WORKER_TIMEOUT_MINUTES: "0.5", WORKER_BACKOFF_MINUTES: "2, 4,8", FALLBACK_AFTER_FAILURES: "3", FALLBACK_PROBE_MINUTES: "10", OLLAMA_BASE_URL: "http://o:1///" },
      "/repo",
    );
    expect(c).toMatchObject({ workersFile: "/repo/w.json", workerTimeoutMs: 30_000, backoffMinutes: [2, 4, 8], fallbackAfterFailures: 3, fallbackProbeMinutes: 10, ollamaBaseUrl: "http://o:1" });
  });

  it.each([
    [{ WORKER_TIMEOUT_MINUTES: "0" }, /WORKER_TIMEOUT_MINUTES must be a positive number/],
    [{ WORKER_BACKOFF_MINUTES: "1,x" }, /WORKER_BACKOFF_MINUTES must be a positive number/],
    [{ FALLBACK_PROBE_MINUTES: "-1" }, /FALLBACK_PROBE_MINUTES/],
  ])("rejects %j", (env, message) => {
    expect(() => loadConfig(env, "/repo")).toThrow(message);
  });
});

describe("rules.ruleNames", () => {
  const base = { allowlist: [], denyRules: [], denyPathPrefixes: [], denyFileNames: [], maxLinesPerGroup: 1, maxFilesPerGroup: 1 };

  it("is optional and, when present, a map of strings", () => {
    expect(parseRules(JSON.stringify(base)).ruleNames).toBeUndefined();
    expect(parseRules(JSON.stringify({ ...base, ruleNames: { "a:S1": "Name" } })).ruleNames).toEqual({ "a:S1": "Name" });
    expect(() => parseRules(JSON.stringify({ ...base, ruleNames: { "a:S1": 3 } }))).toThrow(/ruleNames must be an object of strings/);
    expect(() => parseRules(JSON.stringify({ ...base, ruleNames: [] }))).toThrow(/ruleNames/);
  });

  it("names every rule the shipped allowlist can queue, where the name is known", () => {
    expect(rules.ruleNames?.["typescript:S7773"]).toMatch(/Number/);
  });
});

describe("ledger checkpoints", () => {
  const base = { key: "k", target: "a/b", rule: "typescript:S1", files: ["x.ts"], issueKeys: ["i1"], lines: 2 };

  it("update saves progress fields, clears undefined ones and survives a reload; state moves only through transition", () => {
    const path = join(tmp(), "groups.json");
    const ledger = new FileGroupLedger(path, () => new Date("2026-12-21T00:00:00Z"));
    ledger.enqueue({ ...base, issues: [{ key: "i1", startLine: 1, endLine: 2, message: "m" }] });
    ledger.transition("k", "fixing");
    ledger.update("k", { step: "worktree_ready", branch: "night-crew/s1/x-ts-k" });
    ledger.update("k", { step: "tirion_done", answer: { result: "fixed", explanation: "e" }, worker: { id: "fallback", model: "gemma4:12b" }, usage: { cost: 0.1 } });
    expect(ledger.update("k", { answer: undefined }).answer).toBeUndefined();

    const again = new FileGroupLedger(path).get("k")!;
    expect(again).toMatchObject({
      state: "fixing",
      step: "tirion_done",
      branch: "night-crew/s1/x-ts-k",
      worker: { id: "fallback", model: "gemma4:12b" },
      usage: { cost: 0.1 },
      issues: [{ key: "i1", startLine: 1, endLine: 2, message: "m" }],
    });
    expect(again.answer).toBeUndefined();
    expect(() => ledger.update("nope", { step: "committed" })).toThrow(/unknown group/);
  });

  it("triage stores each group's issue details so a resumed group can rebuild its task", () => {
    const issue = { key: "i1", rule: "typescript:S7773", file: "src/a.ts", startLine: 3, endLine: 4, lines: 2, message: "use X" };
    const { groups } = triage([issue], rules, { projectKey: "p" });
    expect(groups[0]!.issues).toEqual([issue]);
  });
});

describe("log fields for worker steps", () => {
  it("writes worker, model and tokens to both the JSONL and the human line, and only when set", () => {
    const dir = join(tmp(), "runs");
    const logger = new RunLogger(dir, () => new Date("2026-12-21T01:00:00Z"));
    const rec = logger.log({ agent: "fixer", target: "a/b", step: "tirion_run", outcome: "ok", worker: "fallback", model: "gemma4:12b", tokensIn: 5, tokensOut: 6, cost: 0.25 });
    expect(rec).toMatchObject({ worker: "fallback", model: "gemma4:12b", tokensIn: 5, tokensOut: 6, cost: 0.25 });
    expect(formatLine(rec)).toBe("2026-12-21T01:00:00.000Z [fixer] target=a/b issues=- step=tirion_run outcome=ok duration=0ms cost=$0.2500 worker=fallback/gemma4:12b tokens=5/6");
    expect(formatLine(logger.log({ agent: "fixer", target: "a/b", step: "s", outcome: "ok", worker: "primary", tokensOut: 2 }))).toContain("worker=primary tokens=0/2");
    expect(Object.keys(logger.log({ agent: "x", target: "-", step: "s", outcome: "ok" }))).not.toContain("worker");
  });
});
