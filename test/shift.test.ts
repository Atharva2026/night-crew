import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunLogger } from "../src/log/run-logger.js";
import { runShift } from "../src/shift.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import { fakeWeb, readJsonl, rules, sonarIssue, targets, tmpConfig } from "./helpers.js";

const FABRIC = "Atharva2026_fabric.js";
const TRANSFORM = "Atharva2026_transform";
const DATE = "2026-12-21";

function setup(web: ReturnType<typeof fakeWeb>) {
  const { dir, config } = tmpConfig();
  const logger = new RunLogger(config.runsDir);
  const run = () => runShift({ config, targets, rules, logger, date: DATE, fetch: web.fetch, dryRun: true });
  return { dir, config, run, ledger: () => new FileGroupLedger(join(config.stateDir, "groups.json")) };
}

describe("runShift", () => {
  it("works targets in priority order, queues groups, runs the stub Fixer and logs every step", async () => {
    const web = fakeWeb({
      issues: {
        [FABRIC]: [sonarIssue(FABRIC, 1), sonarIssue(FABRIC, 2), sonarIssue(FABRIC, 3, { rule: "typescript:S4036" }), sonarIssue(FABRIC, 4, { component: `${FABRIC}:.github/x.ts` })],
        [TRANSFORM]: [sonarIssue(TRANSFORM, 1, { rule: "javascript:S1751" })],
      },
      github: { "AGENTS.md": 200 },
    });
    const s = setup(web);
    const summary = await s.run();

    expect(web.calls.sonar).toEqual([FABRIC, TRANSFORM]);
    expect(summary.outcomes).toEqual([
      { target: "Atharva2026/fabric.js", outcome: "no_progress", passes: 1, retried: false },
      { target: "Atharva2026/transform", outcome: "no_progress", passes: 1, retried: false },
    ]);

    const groups = s.ledger().list();
    expect(groups.every((g) => g.state === "queued")).toBe(true);
    expect(groups.filter((g) => g.target === "Atharva2026/fabric.js")).toHaveLength(2); // file0 + file1, S4036 and .github dropped
    expect(groups.filter((g) => g.target === "Atharva2026/transform")).toHaveLength(1);

    const rows = readJsonl(s.config.runsDir);
    const steps = rows.map((r) => `${r.agent}:${r.step}`);
    expect(steps).toEqual(expect.arrayContaining(["guidelines:read_guidelines", "scout:scout_fetch_issues", "triage:triage_pick_issues", "fixer:would_fix", "shift:target_end"]));
    const first = steps.indexOf("scout:scout_fetch_issues");
    expect(rows[first]).toMatchObject({ target: "Atharva2026/fabric.js", outcome: "ok", cost: 0, issueKeys: [] });
    expect(typeof rows[first]!.durationMs).toBe("number");
    const fix = rows.find((r) => r.step === "would_fix")!;
    expect(fix.detail).toEqual(expect.stringContaining("follow AGENTS.md"));
    expect(fix.detail).toEqual(expect.stringContaining('install "pnpm install --frozen-lockfile"'));
    expect(rows.filter((r) => r.step === "would_fix")).toHaveLength(3);

    const logName = readdirSync(s.config.runsDir).find((f) => f.endsWith(".log"))!;
    const text = readFileSync(join(s.config.runsDir, logName), "utf8");
    expect(text.trim().split("\n")).toHaveLength(rows.length);
    expect(text).toMatch(/\[fixer\] target=Atharva2026\/fabric\.js .* step=would_fix outcome=dry_run/);
  });

  it("moves on when the safe queue is empty", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [], [TRANSFORM]: [sonarIssue(TRANSFORM, 1)] } });
    const s = setup(web);
    const summary = await s.run();
    expect(summary.outcomes.map((o) => [o.target, o.outcome])).toEqual([
      ["Atharva2026/fabric.js", "drained"],
      ["Atharva2026/transform", "no_progress"],
    ]);
  });

  it("marks a target unhealthy after two Sonar failures in a row, moves on, then retries it once", async () => {
    const web = fakeWeb({
      issues: { [TRANSFORM]: [sonarIssue(TRANSFORM, 1)] },
      sonarFailures: { [FABRIC]: Infinity },
    });
    const s = setup(web);
    const summary = await s.run();
    expect(summary.outcomes).toEqual([
      { target: "Atharva2026/fabric.js", outcome: "unhealthy", passes: 1, retried: false },
      { target: "Atharva2026/transform", outcome: "no_progress", passes: 1, retried: false },
      { target: "Atharva2026/fabric.js", outcome: "unhealthy", passes: 1, retried: true },
    ]);
    expect(web.calls.sonar.filter((p) => p === FABRIC)).toHaveLength(4);

    // a restart the same night does not give it a third go
    await s.run();
    expect(web.calls.sonar.filter((p) => p === FABRIC)).toHaveLength(4);
  });

  it("recovers from a single Sonar failure", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)], [TRANSFORM]: [] }, sonarFailures: { [FABRIC]: 1 } });
    const s = setup(web);
    const summary = await s.run();
    expect(summary.outcomes[0]).toMatchObject({ outcome: "no_progress", passes: 1 });
    expect(web.calls.sonar.filter((p) => p === FABRIC)).toHaveLength(2);
    expect(readJsonl(s.config.runsDir).some((r) => r.step === "pass_1" && r.outcome === "failed")).toBe(true);
  });

  it("does not redo a finished pass when the shift is run again", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)], [TRANSFORM]: [] } });
    const s = setup(web);
    await s.run();
    const sonarCalls = web.calls.sonar.length;
    const githubCalls = web.calls.github.length;
    await s.run();
    expect(web.calls.sonar).toHaveLength(sonarCalls);
    expect(web.calls.github).toHaveLength(githubCalls);
    expect(readJsonl(s.config.runsDir).filter((r) => r.outcome === "reused")).toHaveLength(2);
    expect(s.ledger().list()).toHaveLength(1);
  });

  it("removes orphaned worktrees at startup and keeps those of groups still in flight", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [], [TRANSFORM]: [] } });
    const s = setup(web);
    const led = s.ledger();
    for (const key of ["final0000000000a", "flying000000000b"]) {
      led.enqueue({ key, target: "Atharva2026/fabric.js", rule: "typescript:S7773", files: ["a.ts"], issueKeys: [`${key}-i`], lines: 1 });
      led.transition(key, "fixing");
    }
    led.transition("final0000000000a", "gave_up");
    const wt = join(s.config.worktreesDir, "Atharva2026_fabric.js");
    for (const key of ["final0000000000a", "flying000000000b", "unknown000000000c"]) mkdirSync(join(wt, key), { recursive: true });

    const calls: string[][] = [];
    const git = async (args: string[]) => {
      calls.push(args);
      return "";
    };
    await runShift({ config: s.config, targets, rules, logger: new RunLogger(s.config.runsDir), date: DATE, fetch: web.fetch, git, dryRun: true });

    expect(readdirSync(wt)).toEqual(["flying000000000b"]);
    expect(calls).toEqual([]); // no clone exists, so git is never asked
    const rows = readJsonl(s.config.runsDir).filter((r) => r.step === "worktree_cleanup");
    expect(rows.map((r) => r.outcome)).toEqual(["removed", "removed", "ok"]);
    expect(rows.at(-1)!.detail).toBe("2 orphaned worktree(s) removed");
  });

  it("logs a failed startup cleanup and carries on", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [], [TRANSFORM]: [] } });
    const s = setup(web);
    mkdirSync(join(s.config.workdirDir, "Atharva2026__fabric.js", ".git"), { recursive: true });
    mkdirSync(join(s.config.worktreesDir, "Atharva2026_fabric.js", "k"), { recursive: true });
    const git = async () => {
      throw new Error("git exploded");
    };
    const summary = await runShift({ config: s.config, targets, rules, logger: new RunLogger(s.config.runsDir), date: DATE, fetch: web.fetch, git, dryRun: true });
    expect(summary.outcomes).toHaveLength(2);
    const rows = readJsonl(s.config.runsDir);
    expect(rows.some((r) => r.step === "worktree_prune" && r.outcome === "error")).toBe(true);
    expect(existsSync(join(s.config.worktreesDir, "Atharva2026_fabric.js"))).toBe(false);
  });

  it("stops a target at the pass limit when the Fixer keeps making progress", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)], [TRANSFORM]: [] } });
    const { config } = tmpConfig();
    const logger = new RunLogger(config.runsDir);
    const summary = await runShift({ config, targets: [targets[0]!], rules, logger, date: DATE, fetch: web.fetch, maxPasses: 0, dryRun: true });
    expect(summary.outcomes).toEqual([{ target: "Atharva2026/fabric.js", outcome: "pass_limit", passes: 0, retried: false }]);
  });
});
