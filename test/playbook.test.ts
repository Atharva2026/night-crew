import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ScoutIssue } from "../src/agents/scout.js";
import { createTriageTool, triage, type TriageToolOutput } from "../src/agents/triage.js";
import { MIN_ATTEMPTS, Playbook, classify, defaultPlaybookPath } from "../src/playbook/playbook.js";
import { FileGroupLedger, WORKER_FAILURE_PREFIX, type GroupRecord } from "../src/state/ledger.js";
import { buildTask } from "../src/worker/task.js";
import { rules } from "./helpers.js";

const tmp = () => mkdtempSync(join(tmpdir(), "nc-playbook-"));

let n = 0;
function group(extra: Partial<GroupRecord> = {}): GroupRecord {
  n++;
  return {
    key: `k${n}`,
    target: "a/b",
    rule: "typescript:S7773",
    files: [`src/f${n}.ts`],
    issueKeys: [`i${n}`],
    lines: 2,
    state: "pr_open",
    createdAt: "2026-12-21T00:00:00Z",
    updatedAt: "2026-12-21T00:00:00Z",
    ...extra,
  };
}

const command = (ok: boolean) => ({ command: "npm test", exitCode: ok ? 0 : 1, durationMs: 1, timedOut: false, newProblems: [], baselineFailures: 0, ok });

describe("classify", () => {
  it("counts a pull request as a success and a rejection as a failure with its reason", () => {
    expect(classify(group())).toMatchObject({ counted: true, success: true });
    expect(classify(group({ state: "rejected", reason: "the PR  brings\n2 new issues" }))).toMatchObject({ counted: true, success: false, reason: "the PR brings 2 new issues" });
  });

  it("is undefined for a group that is not final", () => {
    for (const state of ["queued", "fixing", "verifying"] as const) expect(classify(group({ state }))).toBeUndefined();
  });

  it("does not count worker or infrastructure failures as attempts", () => {
    expect(classify(group({ state: "gave_up", reason: `${WORKER_FAILURE_PREFIX}provider stream failed` }))).toMatchObject({ counted: false });
    expect(classify(group({ state: "skipped", reason: "sonar_error: HTTP 503" }))).toMatchObject({ counted: false });
    expect(classify(group({ state: "gave_up", reason: "could not fix: needs an API change" }))).toMatchObject({ counted: true, success: false });
  });

  it("tells gate rejections from test failures", () => {
    const gate = classify(group({ state: "rejected", reason: "x", verify: { sha: "s", sonar: { gate: "ERROR", stillOpen: [], newIssues: [] }, tests: command(true) } }));
    expect(gate).toMatchObject({ gate: true, tests: false });
    const open = classify(group({ state: "gave_up", reason: "x", verify: { sha: "s", sonar: { gate: "OK", stillOpen: ["i1"], newIssues: [] } } }));
    expect(open).toMatchObject({ gate: true });
    const tests = classify(group({ state: "gave_up", reason: "x", verify: { sha: "s", tests: command(false) } }));
    expect(tests).toMatchObject({ gate: false, tests: true });
    expect(classify(group({ state: "rejected", reason: "SonarQube Cloud's analysis found 2 new issues" }))).toMatchObject({ gate: true });
    expect(classify(group({ state: "rejected", reason: "the tests failed after 2 retries" }))).toMatchObject({ tests: true });
    expect(classify(group({ state: "rejected", reason: "lint did fail" }))).toMatchObject({ tests: true });
    expect(classify(group({ state: "skipped", reason: "off limits" }))).toMatchObject({ gate: false, tests: false });
  });
});

describe("Playbook", () => {
  it("counts a final group once, keyed by its idempotency key, also after a restart", async () => {
    const path = join(tmp(), "playbook.memory.json");
    const book = await Playbook.open(path);
    const g = group({ usage: { cost: 0.5 } });
    expect(await book.apply(g)).toBe(true);
    expect(await book.apply(g)).toBe(false);
    expect(book.isApplied(g.key)).toBe(true);

    const again = await Playbook.open(path);
    expect(await again.apply(g)).toBe(false);
    expect(again.rule("typescript:S7773")).toMatchObject({ attempts: 1, successes: 1, costTotal: 0.5, costSamples: 1 });
    expect(await again.apply(group({ state: "rejected", reason: "tests failed" }))).toBe(true);
    expect((await Playbook.open(path)).rule("typescript:S7773")).toMatchObject({ attempts: 2, successes: 1, testFailures: 1 });
  });

  it("ignores groups that are not final and groups that failed on infrastructure, but remembers their key", async () => {
    const book = await Playbook.open(join(tmp(), "p.json"));
    expect(await book.apply(group({ state: "fixing" }))).toBe(false);
    const infra = group({ state: "gave_up", reason: `${WORKER_FAILURE_PREFIX}timeout` });
    expect(await book.apply(infra)).toBe(true);
    expect(book.rule("typescript:S7773")).toBeUndefined();
    expect(book.snapshot()).toEqual({ rules: [], files: [] });
  });

  it("a requeued sonar-timeout group that finishes again replaces its earlier skip and is counted once", async () => {
    const path = join(tmp(), "p.json");
    const book = await Playbook.open(path);
    const skipped = group({ state: "skipped", reason: "sonar_analysis_timeout: no analysis" });
    expect(await book.apply(skipped)).toBe(true);
    expect(book.rule(skipped.rule)).toBeUndefined();
    expect(await book.apply(skipped)).toBe(false);
    // skipped again on a timeout: still nothing to count, and it can still be replaced later
    expect(await book.apply({ ...skipped, updatedAt: "later" })).toBe(false);

    // requeued: not final, so nothing happens yet
    expect(await book.apply({ ...skipped, state: "verifying" })).toBe(false);
    const again = await Playbook.open(path);
    const done = { ...skipped, state: "pr_open" as const };
    delete done.reason;
    expect(await again.apply(done)).toBe(true);
    expect(await again.apply(done)).toBe(false);
    expect((await Playbook.open(path)).rule(skipped.rule)).toMatchObject({ attempts: 1, successes: 1 });
    expect(await (await Playbook.open(path)).apply(skipped)).toBe(false);
    expect((await Playbook.open(path)).snapshot().files).toHaveLength(1);
  });

  it("a requeued group that is rejected after a sonar timeout counts as one failed attempt", async () => {
    const book = await Playbook.open(join(tmp(), "p.json"));
    const skipped = group({ state: "skipped", reason: "sonar_analysis_timeout: no analysis" });
    await book.apply(skipped);
    expect(await book.apply({ ...skipped, state: "gave_up", reason: "SonarQube Cloud's analysis of the pull request failed" })).toBe(true);
    expect(book.rule(skipped.rule)).toMatchObject({ attempts: 1, successes: 0, gateRejections: 1 });
    expect(book.isApplied(skipped.key)).toBe(true);
  });

  it("deprioritizes a rule under 30% success only after at least 3 attempts", async () => {
    const book = await Playbook.open(join(tmp(), "p.json"));
    const rule = "typescript:S1234";
    for (let i = 0; i < MIN_ATTEMPTS - 1; i++) await book.apply(group({ rule, state: "rejected", reason: `no ${i}` }));
    expect(book.isDeprioritized(rule)).toBe(false); // 0/2: too few attempts
    await book.apply(group({ rule, state: "rejected", reason: "no 2" }));
    expect(book.isDeprioritized(rule)).toBe(true); // 0/3
    expect(book.isDeprioritized("typescript:unknown")).toBe(false);
    await book.apply(group({ rule }));
    await book.apply(group({ rule }));
    expect(book.isDeprioritized(rule)).toBe(false); // 2/5 = 40%
    expect(book.snapshot().rules[0]).toMatchObject({ rule, successRate: 0.4, deprioritized: false });
  });

  it("keeps the last three rejection reasons as hints, newest last", async () => {
    const book = await Playbook.open(join(tmp(), "p.json"));
    for (const reason of ["one", "two", "three", "four"]) await book.apply(group({ state: "rejected", reason }));
    await book.apply(group());
    expect(book.hints("typescript:S7773")).toEqual(["two", "three", "four"]);
    expect(book.hints("none")).toEqual([]);
  });

  it("marks a file fragile after repeated failures, or repeated test failures, and says which of a group's files are", async () => {
    const book = await Playbook.open(join(tmp(), "p.json"));
    const files = ["src/a.ts"];
    await book.apply(group({ files, state: "rejected", reason: "no" }));
    expect(book.fragileFiles(files)).toEqual([]);
    await book.apply(group({ files, state: "rejected", reason: "no" }));
    expect(book.fragileFiles(["src/a.ts", "src/b.ts"])).toEqual(["src/a.ts"]);

    await book.apply(group({ files: ["src/c.ts"], state: "rejected", reason: "tests failed" }));
    await book.apply(group({ files: ["src/c.ts"] }));
    expect(book.fragileFiles(["src/c.ts"])).toEqual([]);
    await book.apply(group({ files: ["src/c.ts"], state: "rejected", reason: "tests failed" }));
    expect(book.fragileFiles(["src/c.ts"])).toEqual(["src/c.ts"]);
    expect(book.snapshot().files.map((f) => f.file)).toEqual(["src/a.ts", "src/c.ts"]);
  });

  it("sync counts the final groups it has missed, once", async () => {
    const book = await Playbook.open(join(tmp(), "p.json"));
    const groups = [group(), group({ state: "gave_up", reason: "could not fix: no" }), group({ state: "queued" })];
    expect(await book.sync(groups)).toBe(2);
    expect(await book.sync(groups)).toBe(0);
  });

  it("starts empty on an unreadable document and keeps what it can read", async () => {
    const path = join(tmp(), "p.json");
    const book = await Playbook.open(path);
    await book.apply(group());
    expect((await Playbook.open(path)).snapshot().rules).toHaveLength(1);
  });

  it("puts its file under OMEGA_HOME", () => {
    expect(defaultPlaybookPath("/omega")).toBe(join("/omega", "night-crew", "playbook.memory.json"));
    expect(defaultPlaybookPath("  ")).toMatch(/\.omega[\\/]night-crew[\\/]playbook\.memory\.json$/);
    expect(defaultPlaybookPath()).toContain("playbook.memory.json");
  });
});

describe("the playbook in Triage and the task prompt", () => {
  const issue = (rule: string, file: string, line: number): ScoutIssue => ({ key: `${rule}-${file}`, rule, file, startLine: line, endLine: line, lines: 1, message: "m" });

  it("orders deprioritized rules after all others, keeping the order inside each part", () => {
    const issues = [issue("typescript:S7773", "src/a.ts", 1), issue("typescript:S7727", "src/b.ts", 1), issue("typescript:S7773", "src/c.ts", 1)];
    const plain = triage(issues, rules, { projectKey: "p" }).groups.map((g) => g.files[0]);
    expect(plain).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    const last = triage(issues, rules, { projectKey: "p", deprioritized: (r) => r === "typescript:S7773" }).groups.map((g) => g.files[0]);
    expect(last).toEqual(["src/b.ts", "src/a.ts", "src/c.ts"]);
  });

  it("the Triage tool syncs the playbook first and reports the rules it put last", async () => {
    const ledger = new FileGroupLedger(join(tmp(), "g.json"));
    const book = await Playbook.open(join(tmp(), "p.json"));
    const rule = "typescript:S7773";
    for (let i = 0; i < 3; i++) {
      const key = `done${i}`;
      ledger.enqueue({ key, target: "a/b", rule, files: [`src/x${i}.ts`], issueKeys: [`x${i}`], lines: 1 });
      ledger.transition(key, "fixing");
      ledger.transition(key, "rejected", "the tests failed");
    }
    const tool = createTriageTool(rules, ledger, book);
    const out = (await tool.execute({ target: "a/b", projectKey: "p", issues: [issue(rule, "src/a.ts", 1), issue("typescript:S7727", "src/b.ts", 1)] as never }, {} as never)) as unknown as TriageToolOutput;
    expect(book.rule(rule)).toMatchObject({ attempts: 3, successes: 0 });
    expect(out.deprioritizedRules).toEqual([rule]);
    expect(out.groups.map((g) => g.rule)).toEqual(["typescript:S7727", rule]);
  });

  it("the Fixer's task prompt carries hints from the last rejections and the fragile files", () => {
    const base = { repo: "a/b", branch: "main", group: group({ state: "queued" }), guidelines: [], rules };
    const plain = buildTask(base);
    expect(plain).not.toContain("earlier nights");
    const hinted = buildTask({ ...base, hints: ["the tests failed: test/a.test.ts"], fragileFiles: ["src/a.ts"], autoAnswer: "Nobody is here." });
    expect(hinted).toContain("Notes from earlier nights");
    expect(hinted).toContain("- the tests failed: test/a.test.ts");
    expect(hinted).toContain("be extra careful: src/a.ts");
    expect(hinted).toContain("Nobody is here.");
  });
});
