import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { GitRunner } from "../src/git/runner.js";
import { RunLogger } from "../src/log/run-logger.js";
import { runShift } from "../src/shift.js";
import type { FetchLike } from "../src/sonar/client.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import type { NightDoc } from "../src/state/night.js";
import { FIXED, done } from "./fixer-helpers.js";
import { fakeWeb, readJsonl, rules, sonarIssue, targets, tmpConfig } from "./helpers.js";
import { fakeClock } from "./night-helpers.js";
import { Crasher, FakeGithub, FakeSonar, PASS_OUTPUT, newRepo, ok, repoGit } from "./verifier-helpers.js";

const FABRIC = "Atharva2026_fabric.js";
const HOUR = 3_600_000;
const MIN = 60_000;
const GIB = 1024 ** 3;
const text = (call: string) => `export function a(x: string) {\n  return ${call}(x);\n}\n`;

/** An unattended night over one target with `count` groups (one per file), the real Fixer and Verifier on fakes. */
function batchNight(count: number, config: Record<string, unknown> = {}, maxPasses?: number) {
  const base = tmpConfig();
  const clock = fakeClock();
  const cfg = { ...base.config, maxWallClockMs: 3 * HOUR, ...config };
  const sonar = new FakeSonar();
  const gh = new FakeGithub();
  const repo = newRepo();
  repo.files = {};
  for (let i = 1; i <= count; i++) {
    repo.files[`src/file${i}.ts`] = { base: text("parseInt"), head: text("Number.parseInt") };
    sonar.set(i, { gate: "OK", open: [], newIssues: [] });
  }
  const issues = Array.from({ length: count }, (_, i) => sonarIssue(FABRIC, i + 1, { component: `${FABRIC}:src/file${i + 1}.ts` }));
  const web = fakeWeb({ issues: { [FABRIC]: issues } });
  const fetchFn: FetchLike = (url, init) => (url.includes("pullRequest") || url.includes("project_pull_requests") ? sonar.fetch(url, init) : web.fetch(url, init));
  const inner = repoGit(repo, new Crasher());
  /** Each group's worktree holds its own file: the diff the Verifier reads depends on where it looks. */
  const fileOf = new Map<string, string>();
  const git: GitRunner = async (args, options) => {
    const file = options?.cwd === undefined ? undefined : fileOf.get(options.cwd);
    if (args.includes("--numstat") && file !== undefined) return `1\t1\t${file}\n`;
    if (args[0] === "log" && args.includes("--format=%s") && file !== undefined) return `fix(sonar): resolve typescript:S7773 in ${file}\n`;
    return inner.git(args, options);
  };
  /** Pull requests open at the moment each fix starts: shows when the Verifier ran. */
  const prsAtFix: number[] = [];
  const run = () =>
    runShift({
      config: cfg,
      targets: [targets[0]!],
      rules,
      logger: new RunLogger(cfg.runsDir, clock.date),
      date: "2026-12-21",
      fetch: fetchFn,
      git,
      gh: gh.runner,
      commands: async (r) => ok(r.command === targets[0]!.test ? PASS_OUTPUT : ""),
      commandPath: () => "/usr/bin:/bin",
      freeBytes: () => 50 * GIB,
      night: {},
      now: clock.now,
      sleep: clock.sleep,
      ...(maxPasses === undefined ? {} : { maxPasses }),
      worker: async ({ key, prompt, worktree }) => {
        if (key === "preflight") return done("OK");
        fileOf.set(worktree, /src\/file\d+\.ts/.exec(prompt)?.[0] ?? "src/file1.ts");
        prsAtFix.push(gh.prs.length);
        return FIXED;
      },
    });
  return { cfg, clock, gh, run, prsAtFix, ledger: () => new FileGroupLedger(join(cfg.stateDir, "groups.json")), rows: () => readJsonl(cfg.runsDir) };
}

describe("FIX_BATCH_SIZE in a night", () => {
  it("a target of 25 groups goes in batches of 10: the Verifier opens their PRs before the Fixer takes the next batch", async () => {
    const n = batchNight(25);
    const summary = await n.run();
    expect(summary.guardStop?.reason).toBe("wall_clock");
    expect(n.prsAtFix).toHaveLength(25);
    // fixes 1-10 start with no PR, 11-20 start after the first batch's 10 PRs, 21-25 after 20
    expect(n.prsAtFix.slice(0, 10)).toEqual(Array(10).fill(0));
    expect(n.prsAtFix.slice(10, 20)).toEqual(Array(10).fill(10));
    expect(n.prsAtFix.slice(20)).toEqual(Array(5).fill(20));
    expect(n.gh.prs).toHaveLength(25);
    expect(n.ledger().list({ state: "pr_open" })).toHaveLength(25);
    const doc = JSON.parse(readFileSync(join(n.cfg.stateDir, "night-2026-12-21.json"), "utf8")) as NightDoc;
    expect(doc.status).toBe("finished");
  }, 60_000);

  it("a batch size of 4 takes 4, 4 and 2 groups per pass", async () => {
    const n = batchNight(10, { fixBatchSize: 4 });
    await n.run();
    expect(n.prsAtFix.slice(0, 4)).toEqual([0, 0, 0, 0]);
    expect(n.prsAtFix.slice(4, 8)).toEqual([4, 4, 4, 4]);
    expect(n.prsAtFix.slice(8)).toEqual([8, 8]);
    expect(n.gh.prs).toHaveLength(10);
  }, 60_000);

  it("a target with more groups than the per-visit pass limit goes on at once, without the idle sleep", async () => {
    const n = batchNight(5, { fixBatchSize: 1 }, 2);
    await n.run();
    expect(n.gh.prs).toHaveLength(5);
    // the only sleeps are the idle polls after the queue is empty, never one between the visits that hit the pass limit
    const rows = n.rows();
    const limited = rows.filter((r) => r.step === "target_end" && r.outcome === "pass_limit");
    expect(limited.length).toBeGreaterThanOrEqual(2);
    const firstSleep = rows.findIndex((r) => r.step === "night_sleep");
    const lastLimit = rows.findLastIndex((r) => r.step === "target_end" && r.outcome === "pass_limit");
    expect(firstSleep).toBeGreaterThan(lastLimit);
    expect(n.clock.sleeps.every((ms) => ms === 30 * MIN)).toBe(true);
  }, 60_000);
});
