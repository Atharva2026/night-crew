import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ScoutIssue } from "../src/agents/scout.js";
import { SIGNATURES_UNVERIFIABLE, createTriageTool, groupKey, rejectionReason, triage, type TriageToolOutput } from "../src/agents/triage.js";
import { parseRules } from "../src/config/rules.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import { readFileSync } from "node:fs";
import { RunLogger } from "../src/log/run-logger.js";
import { checkDiff } from "../src/verify/diff-check.js";
import { logSkipped } from "../src/workflow/night-shift.js";

const rules = parseRules(readFileSync(join(import.meta.dirname, "..", "rules.json"), "utf8"));
let n = 0;
const iss = (extra: Partial<ScoutIssue> = {}): ScoutIssue => {
  n++;
  return { key: `I${n}`, rule: "typescript:S7773", file: "src/a.ts", startLine: n, endLine: n, lines: 1, message: "m", ...extra };
};
const opts = { projectKey: "proj" };

describe("rejectionReason", () => {
  it("accepts every allowlisted rule", () => {
    for (const rule of rules.allowlist) expect(rejectionReason(iss({ rule }), rules)).toBeUndefined();
  });

  it("rejects rules off the allowlist, and S4036 in any language even if it were listed", () => {
    expect(rejectionReason(iss({ rule: "typescript:S9999" }), rules)).toMatch(/allowlist/);
    expect(rejectionReason(iss({ rule: "typescript:S4036" }), rules)).toMatch(/S4036 is never touched/);
    const listed = { ...rules, allowlist: [...rules.allowlist, "javascript:S4036"] };
    expect(rejectionReason(iss({ rule: "javascript:S4036" }), listed)).toMatch(/never touched/);
  });

  it.each([".github/workflows/ci.yml", "scripts/build.ts", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "npm-shrinkwrap.json", "bun.lockb", "packages/x/yarn.lock"])(
    "rejects off-limits path %s",
    (file) => {
      expect(rejectionReason(iss({ file }), rules)).toBeDefined();
    },
  );

  it("does not mistake lookalike paths for off-limits ones", () => {
    expect(rejectionReason(iss({ file: "src/scripts/x.ts" }), rules)).toBeUndefined();
    expect(rejectionReason(iss({ file: "src/.github-notes.ts" }), rules)).toBeUndefined();
  });
});

describe("triage", () => {
  it("groups by file and rule, one group per pair", () => {
    const issues = [iss(), iss(), iss({ file: "src/b.ts" }), iss({ rule: "javascript:S1751" })];
    const { groups, rejected } = triage(issues, rules, opts);
    expect(rejected).toEqual([]);
    expect(groups.map((g) => [g.files, g.rule, g.issueKeys.length])).toEqual([
      [["src/a.ts"], "javascript:S1751", 1],
      [["src/a.ts"], "typescript:S7773", 2],
      [["src/b.ts"], "typescript:S7773", 1],
    ]);
    expect(groups.every((g) => g.files.length <= rules.maxFilesPerGroup)).toBe(true);
  });

  it("reports rejected issues with reasons", () => {
    const bad = [iss({ file: ".github/a.ts" }), iss({ rule: "typescript:S4036" }), iss({ rule: "x:S1" })];
    const { groups, rejected } = triage(bad, rules, opts);
    expect(groups).toEqual([]);
    expect(rejected).toHaveLength(3);
  });

  it("splits a group at the 40 line cap and never exceeds it", () => {
    const issues = Array.from({ length: 6 }, () => iss({ lines: 15 }));
    const { groups } = triage(issues, rules, opts);
    expect(groups.map((g) => g.lines)).toEqual([30, 30, 30]);
    expect(groups.map((g) => g.issueKeys.length)).toEqual([2, 2, 2]);
    expect(Math.max(...groups.map((g) => g.lines))).toBeLessThanOrEqual(40);
  });

  it("allows a group of exactly 40 lines", () => {
    const { groups } = triage([iss({ lines: 20 }), iss({ lines: 20 })], rules, opts);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.lines).toBe(40);
  });

  it("rejects a single issue over the cap and keeps the others", () => {
    const big = iss({ lines: 41 });
    const small = iss();
    const { groups, rejected } = triage([big, small], rules, opts);
    expect(rejected).toEqual([{ issueKeys: [big.key], reason: expect.stringMatching(/41 lines/) }]);
    expect(groups.map((g) => g.issueKeys)).toEqual([[small.key]]);
  });

  it("rejects groups over the file cap", () => {
    const tight = { ...rules, maxFilesPerGroup: 0 } as typeof rules;
    const { groups, rejected } = triage([iss()], { ...tight, maxFilesPerGroup: 1 }, opts);
    expect(groups).toHaveLength(1);
    // a cap below one file can never be met
    const none = triage([iss()], { ...rules, maxFilesPerGroup: 0 }, opts);
    expect(none.groups).toEqual([]);
    expect(none.rejected[0]!.reason).toMatch(/over the cap of 0/);
    expect(rejected).toEqual([]);
  });

  it("skips groups the caller says are handled", () => {
    const issues = [iss({ file: "src/x.ts" })];
    const first = triage(issues, rules, opts).groups[0]!;
    const again = triage(issues, rules, { ...opts, isHandled: (k) => k === first.key });
    expect(again.groups).toEqual([]);
    expect(again.rejected[0]!.reason).toBe("group already handled");
  });

  it("orders issues by line so keys do not depend on input order", () => {
    const a = iss({ file: "src/o.ts", startLine: 5 });
    const b = iss({ file: "src/o.ts", startLine: 2 });
    const c = iss({ file: "src/o.ts", startLine: 2, key: "A-first" });
    const one = triage([a, b, c], rules, opts).groups[0]!;
    const two = triage([c, b, a], rules, opts).groups[0]!;
    expect(one.issueKeys).toEqual(["A-first", b.key, a.key]);
    expect(two.key).toBe(one.key);
  });
});

describe("groupKey", () => {
  it("is stable, order independent for issues and files, and varies with every input", () => {
    const k = groupKey("p", ["a", "b"], "r", ["1", "2"]);
    expect(k).toMatch(/^[0-9a-f]{16}$/);
    expect(groupKey("p", ["b", "a"], "r", ["2", "1"])).toBe(k);
    expect(groupKey("p", ["b", "B", "a"], "r", ["x", "X"])).toBe(groupKey("p", ["a", "B", "b"], "r", ["X", "x"]));
    expect(new Set([k, groupKey("q", ["a", "b"], "r", ["1", "2"]), groupKey("p", ["a"], "r", ["1", "2"]), groupKey("p", ["a", "b"], "s", ["1", "2"]), groupKey("p", ["a", "b"], "r", ["1"])]).size).toBe(5);
  });
});

describe("triage tool", () => {
  const call = (t: ReturnType<typeof createTriageTool>, issues: ScoutIssue[]) =>
    Promise.resolve(t.execute({ target: "a/b", projectKey: "proj", issues: issues as never }, {} as never)) as unknown as Promise<TriageToolOutput>;

  it("queues groups once, and a re-run (resume) enqueues nothing new", async () => {
    const ledger = new FileGroupLedger(join(mkdtempSync(join(tmpdir(), "nc-tri-")), "g.json"));
    const t = createTriageTool(rules, ledger);
    const issues = [iss({ file: "src/t1.ts" }), iss({ file: "src/t2.ts" }), iss({ file: ".github/x.yml" })];
    const first = await call(t, issues);
    expect(first).toMatchObject({ enqueued: 2, target: "a/b", projectKey: "proj" });
    expect(first.rejected).toHaveLength(1);
    expect(ledger.list({ state: "queued" })).toHaveLength(2);

    const second = await call(t, issues);
    expect(second.enqueued).toBe(0);
    expect(second.groups).toHaveLength(2);

    ledger.transition(first.groups[0]!.key, "fixing");
    const third = await call(t, issues);
    expect(third.groups).toHaveLength(1);
    expect(third.rejected.map((r) => r.reason)).toContain("group already handled");
  });
});

describe("triage and files whose signatures cannot be checked", () => {
  const FILES = ["demo/index.html", "src/page.html", "README.md", "src/style.css", "src/a.py", "src/App.vue", "src/a.ts", "src/b.tsx", "src/c.js", "src/d.jsx", "lib/e.mjs", "lib/f.cjs", "src/g.mts", "src/h.cts"];
  const me = { name: "Ada", email: "ada@example.com" };

  it("skips an HTML issue with a clear reason and queues the rest", () => {
    const html = iss({ file: "demo/index.html", rule: "javascript:S1751" });
    const { groups, rejected } = triage([html, iss({ file: "src/a.ts" })], rules, opts);
    expect(groups.map((g) => g.files)).toEqual([["src/a.ts"]]);
    expect(rejected).toEqual([{ issueKeys: [html.key], reason: SIGNATURES_UNVERIFIABLE, file: "demo/index.html" }]);
    expect(SIGNATURES_UNVERIFIABLE).toMatch(/not a TypeScript or JavaScript file/);
  });

  it.each(FILES)("agrees with the diff check about %s", async (file) => {
    const skipped = rejectionReason(iss({ file }), rules) === SIGNATURES_UNVERIFIABLE;
    const problems = await checkDiff({
      record: { files: [file] },
      rules,
      numstat: [{ path: file, added: 1, deleted: 1, binary: false }],
      commit: { count: 1, message: "fix(sonar): resolve S7773\n", author: me, committer: me },
      identity: me,
      readFile: async () => "export const a = 1;\n",
    });
    expect(problems.some((p) => p.includes("so its signatures cannot be checked"))).toBe(skipped);
  });

  it("logs the skip as skipped, with the reason and the file, and never queues it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-tri-html-"));
    const ledger = new FileGroupLedger(join(dir, "g.json"));
    const html = iss({ file: "demo/index.html" });
    const out = await Promise.resolve(createTriageTool(rules, ledger).execute({ target: "a/b", projectKey: "proj", issues: [html] as never }, {} as never)) as unknown as TriageToolOutput;
    expect(out.enqueued).toBe(0);
    expect(ledger.list()).toEqual([]);
    const logger = new RunLogger(join(dir, "runs"), () => new Date("2026-12-23T02:00:00Z"));
    logSkipped(logger, "a/b", out.rejected);
    const line = readFileSync(join(dir, "runs", "2026-12-23.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)[0]!;
    expect(line).toMatchObject({ step: "triage_skipped", outcome: "skipped", issueKeys: [html.key] });
    expect(String(line.detail)).toBe(`1 issue(s): ${SIGNATURES_UNVERIFIABLE}; files: demo/index.html`);
  });
});
