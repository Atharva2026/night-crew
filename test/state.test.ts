import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunLogger, formatLine } from "../src/log/run-logger.js";
import { HealthTracker } from "../src/state/health.js";
import { readJsonOr, writeJsonAtomic } from "../src/state/json-file.js";
import { FileGroupLedger } from "../src/state/ledger.js";

const tmp = () => mkdtempSync(join(tmpdir(), "nc-state-"));
const group = (key: string) => ({ key, target: "a/b", rule: "typescript:S1", files: ["x.ts"], issueKeys: ["i1"], lines: 2 });

describe("json-file", () => {
  it("round-trips, and moves a corrupt file aside", () => {
    const dir = tmp();
    const file = join(dir, "sub", "a.json");
    expect(readJsonOr(file, () => ({ n: 0 }))).toEqual({ value: { n: 0 }, recovered: false });
    writeJsonAtomic(file, { n: 1 });
    expect(readJsonOr(file, () => ({ n: 0 })).value).toEqual({ n: 1 });
    writeFileSync(file, "{nope");
    expect(readJsonOr(file, () => ({ n: 0 }), () => 7)).toEqual({ value: { n: 0 }, recovered: true });
    expect(existsSync(`${file}.corrupt-7`)).toBe(true);
    expect(readJsonOr(file, () => ({ n: 9 })).value).toEqual({ n: 9 });
  });
});

describe("RunLogger", () => {
  it("writes matching .log and .jsonl lines per date", () => {
    const dir = join(tmp(), "runs");
    let t = Date.parse("2026-12-21T23:59:59.000Z");
    const logger = new RunLogger(dir, () => new Date(t));
    logger.log({ agent: "scout", target: "a/b", issueKeys: ["k1", "k2"], step: "fetch", outcome: "ok", durationMs: 12, cost: 0.5, detail: "2 issues" });
    t = Date.parse("2026-12-22T00:00:01.000Z");
    logger.log({ agent: "triage", target: "a/b", step: "pick", outcome: "ok" });
    expect(readdirSync(dir).sort()).toEqual(["2026-12-21.jsonl", "2026-12-21.log", "2026-12-22.jsonl", "2026-12-22.log"]);
    const rec = JSON.parse(readFileSync(join(dir, "2026-12-21.jsonl"), "utf8").trim());
    expect(rec).toEqual({ time: "2026-12-21T23:59:59.000Z", agent: "scout", target: "a/b", issueKeys: ["k1", "k2"], step: "fetch", outcome: "ok", durationMs: 12, cost: 0.5, detail: "2 issues" });
    expect(readFileSync(join(dir, "2026-12-21.log"), "utf8")).toBe(
      "2026-12-21T23:59:59.000Z [scout] target=a/b issues=k1,k2 step=fetch outcome=ok duration=12ms cost=$0.5000 | 2 issues\n",
    );
    expect(readFileSync(join(dir, "2026-12-22.log"), "utf8")).toContain("issues=- step=pick outcome=ok duration=0ms cost=$0.0000\n");
  });

  it("times successes and failures", async () => {
    const dir = join(tmp(), "runs");
    let t = 1_000;
    const logger = new RunLogger(dir, () => new Date((t += 5)));
    await expect(logger.timed({ agent: "a", target: "t", step: "s" }, () => 3, (v) => `v=${v}`)).resolves.toBe(3);
    await expect(logger.timed({ agent: "a", target: "t", step: "s" }, () => 3)).resolves.toBe(3);
    await expect(logger.timed({ agent: "a", target: "t", step: "s" }, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(logger.timed({ agent: "a", target: "t", step: "s" }, () => Promise.reject("str"))).rejects.toBe("str");
    const lines = readFileSync(join(dir, "1970-01-01.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.outcome, l.durationMs, l.detail])).toEqual([
      ["ok", 5, "v=3"],
      ["ok", 5, undefined],
      ["error", 5, "boom"],
      ["error", 5, "str"],
    ]);
  });

  it("formats a record without detail", () => {
    expect(formatLine({ time: "T", agent: "a", target: "t", issueKeys: [], step: "s", outcome: "ok", durationMs: 1, cost: 0 })).toBe(
      "T [a] target=t issues=- step=s outcome=ok duration=1ms cost=$0.0000",
    );
  });
});

describe("FileGroupLedger", () => {
  it("enqueues once per key and persists across instances", () => {
    const file = join(tmp(), "groups.json");
    const ledger = new FileGroupLedger(file, () => new Date("2026-01-01T00:00:00Z"));
    expect(ledger.enqueue(group("k1"))).toBe(true);
    expect(ledger.enqueue(group("k1"))).toBe(false);
    ledger.transition("k1", "fixing");
    expect(ledger.enqueue(group("k1"))).toBe(false);
    ledger.enqueue({ ...group("k2"), target: "c/d" });

    const reopened = new FileGroupLedger(file);
    expect(reopened.recovered).toBe(false);
    expect(reopened.get("k1")?.state).toBe("fixing");
    expect(reopened.list({ target: "a/b" }).map((g) => g.key)).toEqual(["k1"]);
    expect(reopened.list({ state: "queued" }).map((g) => g.key)).toEqual(["k2"]);
    expect(reopened.list()).toHaveLength(2);
    expect(reopened.get("nope")).toBeUndefined();
  });

  it("walks the happy path and records reasons", () => {
    const ledger = new FileGroupLedger(join(tmp(), "g.json"));
    ledger.enqueue(group("k"));
    ledger.transition("k", "fixing");
    ledger.transition("k", "verifying", "tests running");
    expect(ledger.get("k")?.reason).toBe("tests running");
    ledger.transition("k", "pr_open");
    expect(ledger.get("k")?.reason).toBeUndefined();
  });

  it("rejects illegal and unknown transitions, and final states are final", () => {
    const ledger = new FileGroupLedger(join(tmp(), "g.json"));
    ledger.enqueue(group("k"));
    expect(() => ledger.transition("k", "pr_open")).toThrow(/illegal transition queued -> pr_open/);
    expect(() => ledger.transition("zz", "fixing")).toThrow(/unknown group/);
    ledger.transition("k", "skipped", "too big");
    expect(() => ledger.transition("k", "queued")).toThrow(/illegal/);
    expect(() => ledger.transition("k", "pr_open")).toThrow(/illegal/);
  });

  it("requeues only groups that gave up on a worker failure, and clears their progress", () => {
    const ledger = new FileGroupLedger(join(tmp(), "g.json"));
    for (const k of ["w", "c", "o"]) ledger.enqueue(k === "o" ? { ...group(k), target: "x/y" } : group(k));
    for (const k of ["w", "c", "o"]) ledger.transition(k, "fixing");
    ledger.update("w", { step: "worktree_ready", branch: "b", attempts: 3, lastError: "boom" });
    ledger.transition("w", "gave_up", "worker failed: boom after 3 attempts");
    ledger.transition("c", "gave_up", "could not fix: needs API change");
    ledger.transition("o", "gave_up", "worker failed: other target");

    expect(ledger.requeueWorkerFailures(["a/b"])).toEqual(["w"]);
    expect(ledger.get("w")).toMatchObject({ state: "queued" });
    expect(ledger.get("w")).not.toHaveProperty("attempts");
    expect(ledger.get("w")).not.toHaveProperty("lastError");
    expect(ledger.get("w")).not.toHaveProperty("reason");
    expect(ledger.get("w")).not.toHaveProperty("step");
    expect(ledger.get("c")!.state).toBe("gave_up");
    expect(ledger.get("o")!.state).toBe("gave_up");
    expect(ledger.requeueWorkerFailures()).toEqual(["o"]);
  });

  it("requeues only groups skipped on a Sonar analysis timeout to verifying, keeping the fix and clearing the final state and Sonar progress", () => {
    const ledger = new FileGroupLedger(join(tmp(), "g.json"));
    const keys = ["t", "i", "o", "q"];
    for (const k of keys) ledger.enqueue(k === "o" ? { ...group(k), target: "x/y" } : group(k));
    for (const k of keys.slice(0, 3)) ledger.transition(k, "fixing");
    ledger.update("t", {
      step: "committed",
      branch: "night-crew/s1/x-ts-t",
      commit: "abc123",
      diff: { files: [{ path: "x.ts", added: 1, deleted: 1 }], lines: 2 },
      worker: { id: "primary", model: "m" },
      usage: { cost: 0.5 },
      pr: { number: 7, url: "https://github.com/a/b/pull/7" },
      verify: { sha: "abc123", diffOk: true, installOk: true, pushed: true, sonar: { gate: "ERROR", stillOpen: ["i1"], newIssues: [] }, bodyFinal: true, ready: true },
      abandon: { state: "skipped", reason: "sonar_analysis_timeout: no analysis" },
    });
    ledger.transition("t", "verifying");
    ledger.transition("t", "skipped", "sonar_analysis_timeout: SonarQube Cloud did not analyse pull request #7");
    ledger.transition("i", "skipped", "install_failed: boom");
    ledger.transition("o", "skipped", "sonar_analysis_timeout: other target");

    expect(ledger.requeueSonarTimeouts(["a/b"])).toEqual(["t"]);
    const t = ledger.get("t")!;
    expect(t.state).toBe("verifying");
    expect(t).toMatchObject({ step: "committed", branch: "night-crew/s1/x-ts-t", commit: "abc123", worker: { id: "primary" }, usage: { cost: 0.5 }, pr: { number: 7 }, diff: { lines: 2 } });
    expect(t.verify).toEqual({ sha: "abc123", pushed: true });
    expect(t).not.toHaveProperty("reason");
    expect(t).not.toHaveProperty("abandon");
    expect(ledger.get("i")!.state).toBe("skipped");
    expect(ledger.get("o")!.state).toBe("skipped");
    expect(ledger.requeueSonarTimeouts()).toEqual(["o"]);
    expect(ledger.requeueSonarTimeouts()).toEqual([]);
    // a skipped group cannot go anywhere else
    expect(() => ledger.transition("i", "queued")).toThrow(/illegal/);
    expect(() => ledger.transition("i", "pr_open")).toThrow(/illegal/);
  });

  it("requeues a skipped group with no verify progress without inventing any", () => {
    const ledger = new FileGroupLedger(join(tmp(), "g.json"));
    ledger.enqueue(group("n"));
    ledger.transition("n", "skipped", "sonar_analysis_timeout: x");
    expect(ledger.requeueSonarTimeouts()).toEqual(["n"]);
    expect(ledger.get("n")).not.toHaveProperty("verify");
  });

  it("lets a crashed fixing group go back to queued", () => {
    const ledger = new FileGroupLedger(join(tmp(), "g.json"));
    ledger.enqueue(group("k"));
    ledger.transition("k", "fixing");
    expect(ledger.transition("k", "queued", "restart").state).toBe("queued");
  });

  it("backs up a corrupt file and starts fresh; tolerates a wrong shape", () => {
    const dir = tmp();
    const file = join(dir, "g.json");
    writeFileSync(file, "garbage");
    const ledger = new FileGroupLedger(file);
    expect(ledger.recovered).toBe(true);
    expect(ledger.list()).toEqual([]);
    expect(readdirSync(dir).some((f) => f.startsWith("g.json.corrupt-"))).toBe(true);
    writeFileSync(file, JSON.stringify({ other: 1 }));
    expect(new FileGroupLedger(file).list()).toEqual([]);
  });
});

describe("HealthTracker", () => {
  it("becomes unhealthy after two consecutive failures, and a success resets the streak", () => {
    const file = join(tmp(), "h.json");
    const h = new HealthTracker(file);
    expect(h.get("t")).toEqual({ consecutiveFailures: 0, unhealthy: false, retried: false });
    expect(h.recordFailure("t", "install")).toBe(false);
    h.recordSuccess("t");
    expect(h.recordFailure("t", "sonar_api")).toBe(false);
    expect(h.recordFailure("t", "test_baseline")).toBe(true);
    expect(h.isUnhealthy("t")).toBe(true);
    expect(new HealthTracker(file).get("t")).toMatchObject({ unhealthy: true, lastFailure: "test_baseline" });
  });

  it("allows exactly one later retry", () => {
    const h = new HealthTracker(join(tmp(), "h.json"), 1);
    expect(() => h.startRetry("t")).toThrow(/no retry left/);
    h.recordFailure("t", "install");
    expect(h.canRetry("t")).toBe(true);
    h.startRetry("t");
    expect(h.get("t")).toEqual({ consecutiveFailures: 0, unhealthy: false, retried: true });
    h.recordFailure("t", "install");
    expect(h.isUnhealthy("t")).toBe(true);
    expect(h.canRetry("t")).toBe(false);
  });

  it("tolerates a file without targets", () => {
    const file = join(tmp(), "h.json");
    writeFileSync(file, "{}");
    expect(new HealthTracker(file).isUnhealthy("x")).toBe(false);
  });
});
