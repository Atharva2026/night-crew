import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { parseDemoArgs, runDemoCli } from "../src/demo/cli.js";
import { DEMO_TARGET, assertConfined, demoLayout, isInside } from "../src/demo/layout.js";
import { DemoInterrupted, Narrator } from "../src/demo/narrator.js";
import { PullRequestStore } from "../src/demo/pull-requests.js";
import { RECORDED_FIX_NOTE, RECORDED_WORKER, localOnlyFetch, offlineFetch, patchFile, recordedPatchRunner, recordedSonarFetch } from "../src/demo/recorded.js";
import { demoGit, runDemo, runDemoReset, type DemoOptions } from "../src/demo/run.js";
import { resetDemo } from "../src/demo/setup.js";
import { resumePoint, resumeStep, resumedLine } from "../src/demo/steps.js";
import { createGitRunner } from "../src/git/runner.js";
import type { GroupRecord } from "../src/state/ledger.js";
import type { WorkerRunner } from "../src/worker/profile.js";
import { ROOT } from "./helpers.js";

const git = createGitRunner();
const tmp = () => mkdtempSync(join(tmpdir(), "nc-demo-"));

function run(cwd: string, options: DemoOptions = {}) {
  const lines: string[] = [];
  return runDemo({ cwd, pauseMs: 0, out: (l) => lines.push(l), env: {}, ...options }).then((result) => ({ result, lines }));
}

const groupsOf = (cwd: string): GroupRecord[] => Object.values((JSON.parse(readFileSync(join(cwd, ".demo", "state", "groups.json"), "utf8")) as { groups: Record<string, GroupRecord> }).groups);
const forkDir = (cwd: string) => demoLayout({ cwd }).forkDir;

async function forkFacts(cwd: string) {
  const dir = forkDir(cwd);
  const branches = (await git(["--git-dir", dir, "for-each-ref", "--format=%(refname:short)", "refs/heads/night-crew"])).trim().split("\n").filter((b) => b !== "");
  const commits = Number((await git(["--git-dir", dir, "rev-list", "--all", "--count"])).trim());
  const prs = (JSON.parse(readFileSync(join(cwd, ".demo", "state", "pull-requests.json"), "utf8")) as { pullRequests: { branch: string; number: number }[] }).pullRequests;
  return { branches, commits, prs };
}

afterEach(() => vi.restoreAllMocks());

describe("the offline demo, end to end", () => {
  it("fixes 6 issues with recorded patches, rejects one first patch, retries it and records 6 local PRs", async () => {
    const cwd = tmp();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { result, lines } = await run(cwd);
    expect(result).toMatchObject({ exitCode: 0, interrupted: false });
    expect(result.summary).toMatchObject({ issues: 6, fixed: 6, rejectedThenRetried: 1, gaveUp: 0, prsRecorded: 6 });
    expect(fetchSpy).not.toHaveBeenCalled();

    const text = lines.join("\n");
    expect(text).toContain("[issue 1/6] step 1/6 WORKTREE");
    expect(text).toContain("[issue 3/6] step 4/6 VERIFY   REJECTED tests fail with the fix: describeStock reports counts");
    expect(text).toContain("==== demo summary ====");
    expect(text).not.toContain("RESUMED");
    // Every fix says it came from a recorded patch, and nothing claims a model did it.
    expect(lines.filter((l) => l.includes("step 2/6 FIX")).every((l) => l.includes(RECORDED_FIX_NOTE))).toBe(true);
    expect(lines.filter((l) => l.includes(RECORDED_FIX_NOTE))).toHaveLength(7);
    expect(text).not.toMatch(/tirion|claude/i);

    const { branches, commits, prs } = await forkFacts(cwd);
    expect(branches).toHaveLength(6);
    expect(commits).toBe(7); // the seed commit and one commit per fix
    expect(prs.map((p) => p.number)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(groupsOf(cwd).every((g) => g.state === "pr_open" && g.worker?.id === "demo")).toBe(true);
    expect(readdirSync(join(cwd, ".demo", "worktrees")).flatMap((d) => readdirSync(join(cwd, ".demo", "worktrees", d)))).toEqual([]);

    const report = readFileSync(join(cwd, ".demo", "runs", "demo-report.md"), "utf8");
    expect(report).toContain("# Night shift report");
    expect(report).toContain("local://demo-crew/fixture-repo/pull/6");
  });

  it("shows a real reject -> retry -> pass for the one deliberately bad first patch", async () => {
    const cwd = tmp();
    await run(cwd);
    const bad = groupsOf(cwd).find((g) => g.issueKeys[0] === "AZ-demo-0003")!;
    expect(bad).toMatchObject({ state: "pr_open", retries: 1 });
    expect(groupsOf(cwd).filter((g) => (g.retries ?? 0) > 0)).toHaveLength(1);
    const rows = readFileSync(join(cwd, ".demo", "runs", `${readdirSync(join(cwd, ".demo", "runs")).find((f) => f.endsWith(".jsonl"))}`), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { agent: string; step: string; outcome: string; issueKeys: string[]; detail?: string })
      .filter((r) => r.issueKeys.includes("AZ-demo-0003") && r.agent === "verifier");
    const tests = rows.filter((r) => r.step === "tests").map((r) => r.outcome);
    expect(tests).toEqual(["failed", "ok"]);
    expect(rows.find((r) => r.step === "tests")?.detail).toContain("describeStock reports counts");
    expect(rows.some((r) => r.step === "retry" && r.outcome === "requested")).toBe(true);
  });

  it("running again after a finished run redoes nothing", async () => {
    const cwd = tmp();
    await run(cwd);
    const before = await forkFacts(cwd);
    const { result, lines } = await run(cwd);
    expect(result).toMatchObject({ exitCode: 0, alreadyComplete: true });
    expect(lines.some((l) => l.startsWith("ALREADY COMPLETE"))).toBe(true);
    expect(lines.some((l) => l.startsWith("[issue"))).toBe(false);
    expect(await forkFacts(cwd)).toEqual(before);
  });
});

describe("kill and resume", () => {
  // Step lines of a full run: 6 per issue plus 3 more for the retry of issue 3 (39 in all). These cuts land in every step kind.
  it.each([1, 2, 3, 4, 6, 15, 19, 21, 38])("stopped after step line %i, the next run says RESUMED and finishes with no duplicates", async (stop) => {
    const cwd = tmp();
    const first = await run(cwd, { stopAfter: stop });
    expect(first.result).toMatchObject({ exitCode: 130, interrupted: true });
    expect(first.lines.some((l) => l.startsWith("==== demo summary"))).toBe(false);

    const second = await run(cwd);
    expect(second.result).toMatchObject({ exitCode: 0, interrupted: false });
    const resumed = second.lines.find((l) => l.startsWith("RESUMED"));
    expect(resumed).toMatch(/^RESUMED at issue [1-6] step [1-6], skipped [0-5] completed issues$/);
    expect(second.result.resumed).toBeDefined();
    expect(second.result.summary).toMatchObject({ fixed: 6, prsRecorded: 6, rejectedThenRetried: 1 });

    const { branches, commits, prs } = await forkFacts(cwd);
    expect(branches).toHaveLength(6);
    expect(new Set(branches).size).toBe(6);
    expect(commits).toBe(7);
    expect(prs).toHaveLength(6);
    expect(new Set(prs.map((p) => p.branch)).size).toBe(6);
    expect(groupsOf(cwd)).toHaveLength(6);
    // Work finished before the kill is not narrated again.
    const completed = Number(/skipped (\d)/.exec(resumed!)?.[1]);
    for (let issue = 1; issue <= completed; issue++) expect(second.lines.some((l) => l.startsWith(`[issue ${issue}/6]`))).toBe(false);
  });

  it("resumes at the step after the last saved checkpoint", async () => {
    const cwd = tmp();
    await run(cwd, { stopAfter: 2 }); // worktree + fix saved, commit not yet
    const { lines } = await run(cwd);
    expect(lines).toContain("RESUMED at issue 1 step 3, skipped 0 completed issues");
    expect(lines.find((l) => l.startsWith("[issue 1/6]"))).toContain("step 3/6 COMMIT");
  });

  it("recovers from a .demo that was killed during setup", async () => {
    const cwd = tmp();
    mkdirSync(join(cwd, ".demo", "seed"), { recursive: true });
    writeFileSync(join(cwd, ".demo", "seed", "junk.txt"), "half made");
    const { result } = await run(cwd);
    expect(result.exitCode).toBe(0);
    expect(existsSync(join(cwd, ".demo", "seed", "junk.txt"))).toBe(false);
  });
});

describe("isolation and reset", () => {
  it("never touches state/, runs/, workdir/ or worktrees/ of the directory it runs in, nor the network", async () => {
    const cwd = tmp();
    const sentinels = ["state", "runs", "workdir", "worktrees"].map((d) => {
      mkdirSync(join(cwd, d));
      const file = join(cwd, d, "sentinel.txt");
      writeFileSync(file, d);
      return file;
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await run(cwd);
    for (const file of sentinels) expect(readdirSync(join(file, "..")).sort()).toEqual(["sentinel.txt"]);
    expect(fetchSpy).not.toHaveBeenCalled();
    const layout = demoLayout({ cwd });
    expect(() => assertConfined(layout)).not.toThrow();
    for (const path of [layout.stateDir, layout.runsDir, layout.workdirDir, layout.worktreesDir, layout.forkDir]) expect(isInside(join(cwd, ".demo"), path)).toBe(true);
  });

  it("refuses a layout that reaches outside .demo/", () => {
    const layout = demoLayout({ cwd: tmp() });
    expect(() => assertConfined({ ...layout, stateDir: join(layout.dir, "..", "state") })).toThrow(/outside/);
    expect(() => assertConfined({ ...layout, dir: join(layout.dir, "..", "other") })).toThrow(/named \.demo/);
    expect(isInside("/a/b", "/a/b")).toBe(true);
    expect(isInside("/a/b", "/a/bc")).toBe(false);
  });

  it("demo:reset deletes .demo/ and nothing else", async () => {
    const cwd = tmp();
    await run(cwd);
    writeFileSync(join(cwd, "keep.txt"), "keep");
    mkdirSync(join(cwd, "state"));
    const lines: string[] = [];
    expect(runDemoReset({ cwd, out: (l) => lines.push(l) })).toBe(0);
    expect(existsSync(join(cwd, ".demo"))).toBe(false);
    expect(existsSync(join(cwd, "keep.txt"))).toBe(true);
    expect(existsSync(join(cwd, "state"))).toBe(true);
    expect(lines[0]).toContain("deleted");
    runDemoReset({ cwd, out: (l) => lines.push(l) });
    expect(lines[1]).toContain("nothing to delete");
    expect(resetDemo(demoLayout({ cwd }))).toBe(false);
  });

  it("starts from scratch after a reset", async () => {
    const cwd = tmp();
    await run(cwd, { stopAfter: 10 });
    runDemoReset({ cwd, out: () => undefined });
    const { result, lines } = await run(cwd);
    expect(result.summary?.fixed).toBe(6);
    expect(lines.some((l) => l.startsWith("RESUMED"))).toBe(false);
  });
});

describe("--live", () => {
  const liveWorkers = { primary: { ...RECORDED_WORKER, id: "primary", model: "fake-model" }, fallback: undefined };

  it("stops and says so when the real worker is not available, having asked no model to do anything", async () => {
    const cwd = tmp();
    const worker: WorkerRunner = async () => ({ status: "failed", exitCode: 127, stdout: "", stderr: "tirion: command not found", answer: "", durationMs: 1 });
    const { result, lines } = await run(cwd, { live: true, worker, workers: liveWorkers });
    expect(result.exitCode).toBe(1);
    expect(lines.join("\n")).toContain("LIVE mode is not available");
    expect(lines.some((l) => l.startsWith("[issue"))).toBe(false);
    expect(existsSync(join(cwd, ".demo", "state", "pull-requests.json"))).toBe(false);
  });

  it("uses the injected worker (not the recorded patches) after a successful preflight and names it", async () => {
    const cwd = tmp();
    const calls: string[] = [];
    const worker: WorkerRunner = async (input) => {
      calls.push(input.key);
      if (input.key === "preflight") return { status: "succeeded", exitCode: 0, stdout: "OK", stderr: "", answer: "OK", durationMs: 1 };
      const group = groupsOf(cwd).find((g) => g.key === input.key)!;
      const retry = group.retry !== undefined;
      await git(["apply", "--whitespace=nowarn", patchFile(demoLayout({ cwd }).patchesDir, group.issueKeys[0]!, retry)], { cwd: input.worktree });
      return { status: "succeeded", exitCode: 0, stdout: "", stderr: "", answer: "RESULT: fixed — applied", durationMs: 1 };
    };
    const { result, lines } = await run(cwd, { live: true, worker, workers: liveWorkers });
    expect(result.exitCode).toBe(0);
    expect(calls[0]).toBe("preflight");
    const text = lines.join("\n");
    expect(text).toContain("LIVE worker");
    expect(text).toContain("fix: live worker primary (fake-model)");
    expect(text).not.toContain(RECORDED_FIX_NOTE);
    expect(groupsOf(cwd).every((g) => g.worker?.id === "primary")).toBe(true);
  });
});

describe("demo pieces", () => {
  it("parses --live and --pause-ms and rejects anything else", () => {
    expect(parseDemoArgs([])).toEqual({ live: false, pauseMs: 700 });
    expect(parseDemoArgs(["--live", "--pause-ms", "0"])).toEqual({ live: true, pauseMs: 0 });
    expect(() => parseDemoArgs(["--pause-ms"])).toThrow(/whole number/);
    expect(() => parseDemoArgs(["--pause-ms", "-3"])).toThrow(/whole number/);
    expect(() => parseDemoArgs(["--nope"])).toThrow(/unknown argument/);
  });

  it("runs from the main CLI and reports usage errors and reset", async () => {
    const cwd = tmp();
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => err.push(l) };
    expect(await runCli(["demo", "--pause-ms", "0"], { cwd, io, demo: { env: {} } })).toBe(0);
    expect(out.join("\n")).toContain("==== demo summary ====");
    expect(await runCli(["demo", "--bogus"], { cwd, io })).toBe(2);
    expect(err.join("\n")).toContain("usage: night-crew demo");
    expect(await runCli(["demo-reset", "x"], { cwd, io })).toBe(2);
    expect(await runCli(["demo-reset"], { cwd, io })).toBe(0);
    expect(existsSync(join(cwd, ".demo"))).toBe(false);
    const quiet: string[] = [];
    expect(await runDemoCli("demo-reset", [], { cwd, out: (l) => quiet.push(l) })).toBe(0);
    expect(quiet[0]).toContain("nothing to delete");
  });

  it("answers the recorded Sonar issues through the SonarClient paths only", async () => {
    const fetchFn = recordedSonarFetch(demoLayout({ cwd: tmp() }).issuesFile);
    const ok = await fetchFn("https://recorded.invalid/api/issues/search?x=1");
    expect(ok.ok).toBe(true);
    expect(((await ok.json()) as { issues: unknown[] }).issues).toHaveLength(6);
    expect((await fetchFn("https://recorded.invalid/api/other")).status).toBe(404);
    await expect(offlineFetch("https://example.com")).rejects.toThrow(/never uses the network/);
    await expect(localOnlyFetch("http://127.0.0.1:11434")(("https://example.com"))).rejects.toThrow(/only reaches/);
  });

  it("the recorded issues all pass Triage's real rules, and every issue has a patch", () => {
    const issues = JSON.parse(readFileSync(demoLayout({ cwd: tmp() }).issuesFile, "utf8")) as { issues: { key: string; rule: string }[] };
    const rules = JSON.parse(readFileSync(join(ROOT, "rules.json"), "utf8")) as { allowlist: string[] };
    const layout = demoLayout({ cwd: tmp() });
    for (const issue of issues.issues) {
      expect(rules.allowlist).toContain(issue.rule);
      expect(existsSync(patchFile(layout.patchesDir, issue.key, false))).toBe(true);
    }
    expect(existsSync(patchFile(layout.patchesDir, "AZ-demo-0003", true))).toBe(true);
  });

  it("the recorded-patch worker fails clearly for an unknown group or a missing or unappliable patch", async () => {
    const dir = tmp();
    const record = { key: "k", issueKeys: ["NOPE-1"] } as GroupRecord;
    const ledger = { get: (key: string) => (key === "k" ? record : undefined) };
    const worker = recordedPatchRunner({ patchesDir: dir, ledger, git });
    const base = { spec: RECORDED_WORKER, worktree: dir, prompt: "" };
    expect((await worker({ ...base, key: "missing" })).stderr).toContain("no group missing");
    expect((await worker({ ...base, key: "k" })).stderr).toContain("no recorded patch for NOPE-1");
    writeFileSync(join(dir, "NOPE-1.patch"), "not a patch\n");
    const bad = await worker({ ...base, key: "k" });
    expect(bad.status).toBe("failed");
  });

  it("uses a demo identity only when git has none", async () => {
    const withIdentity = await demoGit(async () => "someone\n");
    expect(withIdentity.borrowedIdentity).toBe(false);
    const seen: string[][] = [];
    const none = await demoGit(async (args) => {
      seen.push(args);
      return "";
    });
    expect(none.borrowedIdentity).toBe(true);
    await none.git(["status"]);
    expect(seen.at(-1)).toEqual(["-c", "user.name=night-crew demo", "-c", "user.email=demo@night-crew.invalid", "status"]);
  });

  it("the narrator prints one line per step, pauses and can simulate a kill", async () => {
    const out: string[] = [];
    const slept: number[] = [];
    const n = new Narrator({ out: (l) => out.push(l), position: (k) => (k === "a" ? { issue: 2, total: 6 } : undefined), pauseMs: 5, sleep: async (ms) => void slept.push(ms), stopAfter: 2 });
    await n.report("a", "VERIFY", "ok", "fine");
    expect(out[0]).toBe("[issue 2/6] step 4/6 VERIFY   ok       fine");
    await expect(n.report("zzz", "PR", "ok", "x")).rejects.toBeInstanceOf(DemoInterrupted);
    expect(out[1]).toContain("[issue ?/?]");
    expect(slept).toEqual([5, 5]);
    expect(n.count).toBe(2);
  });

  it("stores one pull request per branch", () => {
    const store = new PullRequestStore(join(tmp(), "prs.json"), DEMO_TARGET.repo);
    expect(store.list()).toEqual([]);
    const input = { title: "t", branch: "b", base: "main", commit: "c", rule: "r", issueKeys: ["k"], files: ["f"], body: "" };
    expect(store.record(input)).toMatchObject({ created: true, pr: { number: 1, url: "local://demo-crew/fixture-repo/pull/1" } });
    expect(store.record(input)).toMatchObject({ created: false, pr: { number: 1 } });
    expect(store.record({ ...input, branch: "b2" }).pr.number).toBe(2);
    const bad = join(tmp(), "bad.json");
    writeFileSync(bad, "{ not json");
    expect(new PullRequestStore(bad, "r").list()).toEqual([]);
  });

  it("works out where a group resumes from its saved checkpoints", () => {
    const g = (extra: Partial<GroupRecord>): GroupRecord => ({ key: "k", target: "t", rule: "r", files: ["f"], issueKeys: ["i"], lines: 1, state: "queued", createdAt: "", updatedAt: "", ...extra });
    const pass = { ok: true } as never;
    expect(resumeStep(g({}))).toBe(1);
    expect(resumeStep(g({ state: "fixing" }))).toBe(1);
    expect(resumeStep(g({ state: "fixing", step: "worktree_ready" }))).toBe(2);
    expect(resumeStep(g({ state: "fixing", step: "tirion_done" }))).toBe(3);
    expect(resumeStep(g({ state: "fixing", step: "committed" }))).toBe(4);
    expect(resumeStep(g({ state: "verifying", commit: "c" }))).toBe(4);
    expect(resumeStep(g({ state: "verifying", commit: "c", verify: { sha: "c", diffOk: true, tests: pass, lint: pass } }))).toBe(5);
    expect(resumeStep(g({ state: "verifying", commit: "c", verify: { sha: "c", pushed: true } }))).toBe(6);
    expect(resumeStep(g({ state: "verifying", commit: "c", pr: { number: 1, url: "u" } }))).toBe(6);
    expect(resumeStep(g({ state: "pr_open" }))).toBe(6);
    expect(resumePoint([])).toBeUndefined();
    expect(resumePoint([g({ state: "pr_open" })])).toBeUndefined();
    const point = resumePoint([g({ state: "pr_open" }), g({ state: "fixing", step: "worktree_ready" }), g({})]);
    expect(point).toEqual({ issue: 2, step: 2, skipped: 1 });
    expect(resumedLine(point!)).toBe("RESUMED at issue 2 step 2, skipped 1 completed issues");
  });
});
