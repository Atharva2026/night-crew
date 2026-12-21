import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogRecord } from "../src/log/run-logger.js";
import type { GroupRecord } from "../src/state/ledger.js";

export const TARGET = "Atharva2026/fabric.js";
export const DATE = "2026-12-21";
const BASE = Date.parse(`${DATE}T01:00:00Z`);

type Extra = Partial<Omit<LogRecord, "time" | "agent" | "target" | "step" | "outcome" | "issueKeys">>;

/** One log line at `minute` minutes after 01:00 UTC. */
export function line(minute: number, agent: string, step: string, outcome: string, keys: string[] = [], extra: Extra = {}, target: string = keys.length === 0 && agent === "shift" ? "-" : TARGET): LogRecord {
  return { time: new Date(BASE + minute * 60_000).toISOString(), agent, target, issueKeys: keys, step, outcome, durationMs: 0, cost: 0, ...extra };
}

const PRIMARY = { worker: "primary", model: "claude-sonnet" };
const FALLBACK = { worker: "fallback", model: "gemma4:12b" };
export const PR_A = "https://github.com/Atharva2026/fabric.js/pull/11";
export const PR_C = "https://github.com/Atharva2026/fabric.js/pull/13";
export const PR_B = "https://github.com/Atharva2026/fabric.js/pull/12";

/** What the fixture night holds, declared by hand: the counts the Reporter must find. */
export const EXPECTED = {
  fixed: 4,
  testsGreen: { ok: 3, total: 3 },
  gatePassed: { ok: 2, total: 3 },
  regressions: 1,
  rejected: 1,
  skipped: 1,
  gaveUp: 2,
  prsOpened: 3,
  prsReady: 2,
  retriesUsed: 2,
  notQueued: 7,
  needsYou: 2,
};

const fix = (minute: number, keys: string[], who: typeof PRIMARY, cost: number): LogRecord[] => [
  line(minute, "fixer", "tirion_run", "ok", keys, { ...who, cost, tokensIn: 1000, tokensOut: 200, durationMs: 60_000 }),
  line(minute, "fixer", "tirion_done", "fixed", keys, { ...who, cost, tokensIn: 1000, tokensOut: 200 }),
  line(minute + 1, "fixer", "diff_check", "ok", keys, { detail: "1 file(s), 2 changed line(s)" }),
  line(minute + 1, "fixer", "committed", "ok", keys, { ...who, detail: "abc123 on night-crew/x: fix(sonar): resolve typescript:S7773 in src/a.ts" }),
];

/** A night with failures, a crash, a fallback period, waits and an early stop by the circuit breaker. */
export function failureNight(): { records: LogRecord[]; ledger: GroupRecord[] } {
  const records: LogRecord[] = [
    line(0, "shift", "shift_start", "start", [], { detail: `date=${DATE} run=${DATE}` }),
    line(1, "scout", "scout_fetch_issues", "ok", [], { openIssues: 127, detail: "127 open issues" }),
    line(1, "triage", "triage_skipped", "needs_you", ["n1", "n2"], { detail: "2 issue(s): path is off limits; files: .github/workflows/ci.yml, scripts/release.sh" }),
    line(1, "triage", "triage_skipped", "skipped", ["s1", "s2", "s3", "s4", "s5"], { detail: "5 issue(s): rule not on the allowlist; files: src/x.ts" }),
    // group A: clean fix, PR ready
    ...fix(2, ["a1"], PRIMARY, 0.4),
    line(5, "verifier", "tests", "ok", ["a1"], { detail: "npm test: exit 0, 0 new failure(s)" }),
    line(6, "verifier", "sonar_verdict", "ok", ["a1"], { detail: "gate OK" }),
    line(7, "verifier", "pr_open", "created_draft", ["a1"], { detail: PR_A }),
    line(8, "verifier", "group_final", "pr_open", ["a1"], { detail: PR_A, ...PRIMARY }),
    // the process dies here and is started again
    line(20, "shift", "shift_start", "start", [], { detail: `date=${DATE} run=${DATE}` }),
    // model limit: waiting, then the fallback takes over
    line(21, "fixer", "tirion_run", "waiting_for_model", ["c1", "c2"], { ...PRIMARY, detail: "rate limit reached; retry in 1 min" }),
    line(22, "fixer", "model_wait", "waited", ["c1", "c2"], { durationMs: 120_000, detail: "waited 120s for the model" }),
    line(23, "fixer", "worker_switch", "switched_to_fallback", [], { ...FALLBACK, detail: "2 transient failure(s) in a row" }, "-"),
    ...fix(24, ["c1", "c2"], FALLBACK, 0),
    line(27, "verifier", "tests", "ok", ["c1", "c2"], { detail: "npm test: exit 0, 0 new failure(s)" }),
    line(28, "verifier", "sonar_verdict", "ok", ["c1", "c2"], { detail: "gate OK" }),
    line(29, "verifier", "pr_open", "created_draft", ["c1", "c2"], { detail: PR_C }),
    line(30, "verifier", "group_final", "pr_open", ["c1", "c2"], { detail: PR_C, ...FALLBACK }),
    line(31, "fixer", "worker_switch", "switched_to_primary", [], { ...PRIMARY, detail: "the primary answered a probe" }, "-"),
    // group B: tests fail, retried twice, SonarQube brings new issues, gives up
    ...fix(32, ["b1"], PRIMARY, 0.5),
    line(35, "verifier", "tests", "failed", ["b1"], { detail: "npm test: exit 1, 1 new failure(s); failing: test/a.test.ts > keeps the angle" }),
    line(35, "verifier", "retry", "requested", ["b1"], { detail: "retry 1 of 2: tests failed" }),
    line(36, "fixer", "tirion_run", "ok", ["b1"], { ...PRIMARY, cost: 0.2, tokensIn: 500, tokensOut: 100 }),
    line(36, "fixer", "committed", "ok", ["b1"], { ...PRIMARY, detail: "retry 1: amended to def456 on night-crew/y" }),
    line(37, "verifier", "tests", "ok", ["b1"], { detail: "npm test: exit 0, 0 new failure(s)" }),
    line(38, "verifier", "pr_open", "created_draft", ["b1"], { detail: PR_B }),
    line(39, "verifier", "sonar_verdict", "failed", ["b1"], { detail: "gate ERROR, 0 original issue(s) open, 2 new: the PR introduces 2 new issue(s)" }),
    line(39, "verifier", "sonar_new_issues", "found", ["b1"], { detail: "2 new issue(s) in the PR analysis: typescript:S1135 todo" }),
    line(39, "verifier", "retry", "requested", ["b1"], { detail: "retry 2 of 2: SonarQube Cloud's analysis failed" }),
    line(41, "verifier", "sonar_verdict", "failed", ["b1"], { detail: "gate ERROR, 0 original issue(s) open, 2 new" }),
    line(42, "verifier", "group_final", "gave_up", ["b1"], { detail: "the PR quality gate is ERROR\n\n(after 2 Fixer retries)" }),
    // group D: the worker could not fix it
    line(43, "fixer", "tirion_run", "ok", ["d1"], { ...PRIMARY, cost: 0.3, tokensIn: 800, tokensOut: 50 }),
    line(43, "fixer", "tirion_done", "could_not_fix", ["d1"], { ...PRIMARY, detail: "needs a larger refactor" }),
    line(43, "fixer", "group_final", "gave_up", ["d1"], { detail: "could not fix: needs a larger refactor" }),
    // group E: diff over the caps
    ...fix(44, ["e1"], PRIMARY, 0.1).slice(0, 2),
    line(45, "fixer", "diff_check", "rejected", ["e1"], { detail: "changed 3 files, over the cap of 1" }),
    line(45, "fixer", "group_final", "rejected", ["e1"], { detail: "changed 3 files, over the cap of 1" }),
    // group F: committed, then skipped for infrastructure
    ...fix(46, ["f1"], PRIMARY, 0.1),
    line(48, "verifier", "network_wait", "waiting_for_network", ["f1"], { durationMs: 60_000, detail: "gh pr create: connection reset; retry in 1 min (wait 1 of 12)" }),
    line(50, "verifier", "sonar_wait", "timeout", ["f1"], { durationMs: 300_000, detail: "no analysis" }),
    line(50, "verifier", "infra", "skipped", ["f1"], { detail: "sonar_analysis_timeout: SonarQube Cloud did not analyse pull request #14" }),
    line(50, "verifier", "group_final", "skipped", ["f1"], { detail: "sonar_analysis_timeout: SonarQube Cloud did not analyse pull request #14" }),
    line(51, "guard", "circuit_breaker", "stopped", [], { detail: "5 failures in a row (limit 5): 1. tests ... 5. infra" }, "-"),
    line(52, "shift", "sonar_open_issues", "after", [], { openIssues: 120, detail: "120 open issue(s)" }, TARGET),
    line(52, "shift", "shift_end", "stopped", [], { detail: "circuit_breaker" }),
  ];
  const group = (keys: string[], state: GroupRecord["state"], extra: Partial<GroupRecord> = {}): GroupRecord => ({
    key: keys.join("-"),
    target: TARGET,
    rule: "typescript:S7773",
    files: ["src/a.ts"],
    issueKeys: keys,
    lines: 2,
    state,
    createdAt: "2026-12-21T01:00:00Z",
    updatedAt: "2026-12-21T01:10:00Z",
    ...extra,
  });
  const ledger = [
    group(["a1"], "pr_open", { pr: { number: 11, url: PR_A } }),
    group(["c1", "c2"], "pr_open", { files: ["src/c.ts", "src/d.ts"], pr: { number: 13, url: PR_C } }),
    group(["z1"], "queued"),
    group(["b1"], "gave_up"),
  ];
  return { records, ledger };
}

/** A night where everything worked. */
export function cleanNight(): { records: LogRecord[]; ledger: GroupRecord[] } {
  const records = [
    line(0, "shift", "shift_start", "start", [], { detail: `date=${DATE} run=${DATE}` }),
    line(1, "scout", "scout_fetch_issues", "ok", [], { openIssues: 10 }),
    ...fix(2, ["a1"], PRIMARY, 0.25),
    line(5, "verifier", "tests", "ok", ["a1"]),
    line(6, "verifier", "sonar_verdict", "ok", ["a1"]),
    line(7, "verifier", "pr_open", "created_draft", ["a1"], { detail: PR_A }),
    line(8, "verifier", "group_final", "pr_open", ["a1"], { detail: PR_A, ...PRIMARY }),
    line(9, "shift", "sonar_open_issues", "after", [], { openIssues: 10 }, TARGET),
    line(9, "shift", "shift_end", "ok"),
  ];
  return { records, ledger: [] };
}

/** Writes `runs/<date>.jsonl` and `state/groups.json` for a night under a fresh temp directory. */
export function writeNight(night: { records: LogRecord[]; ledger: GroupRecord[] }, dir = mkdtempSync(join(tmpdir(), "nc-report-"))) {
  const runsDir = join(dir, "runs");
  const stateDir = join(dir, "state");
  mkdirSync(runsDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(runsDir, `${DATE}.jsonl`), `${night.records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  writeFileSync(join(stateDir, "groups.json"), JSON.stringify({ groups: Object.fromEntries(night.ledger.map((g) => [g.key, g])) }));
  return { dir, runsDir, stateDir };
}
