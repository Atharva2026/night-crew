import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Fixer } from "../src/agents/fixer.js";
import { Verifier } from "../src/agents/verifier.js";
import { loadConfig } from "../src/config/env.js";
import { createGitRunner } from "../src/git/runner.js";
import { SonarPrClient } from "../src/sonar/pr.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import { BaselineStore } from "../src/verify/baseline.js";
import type { WorkerRunInput } from "../src/worker/profile.js";
import { WorkerStateStore } from "../src/worker/state.js";
import { FIXED, PRIMARY } from "./fixer-helpers.js";
import { makeManagers } from "./git-helpers.js";
import { rules } from "./helpers.js";
import { FakeGithub, FakeSonar, PASS_OUTPUT, ok } from "./verifier-helpers.js";

/** Runs git in `cwd`; a bare repository is named with --git-dir, so this also works where safe.bareRepository=explicit. */
const git = (cwd: string, ...args: string[]) => {
  const bare = existsSync(join(cwd, "HEAD")) && !existsSync(join(cwd, ".git"));
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...(bare ? [`--git-dir=${cwd}`] : []), ...args], { cwd, encoding: "utf8" }).trim();
};

const target = { priority: 1, repo: "fork/proj", upstream: "up/proj", sonarProjectKey: "fork_proj", branch: "main", install: "i", test: "t", lint: "l" };
const SOURCE = "export function parse(text: string): number {\n  return parseInt(text, 10);\n}\n";
const FIXED_SOURCE = SOURCE.replace("parseInt", "Number.parseInt");

const ENV_KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function setup(options: { edits: (round: number) => string; sonarFirstFails?: boolean }) {
  const config = join(mkdtempSync(join(tmpdir(), "nc-gitconfig-")), "gitconfig");
  writeFileSync(config, "[user]\n\tname = Real Owner\n\temail = owner@example.org\n");
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = "1";

  // The fork's path ends in /fork/proj, like its GitHub name, so the Verifier accepts it as the fork.
  const root = mkdtempSync(join(tmpdir(), "nc-vreal-"));
  const bare = join(root, "fork", "proj");
  mkdirSync(join(root, "fork"));
  git(root, "init", "--bare", "-b", "main", bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  const seed = join(root, "seed");
  git(root, "clone", bare, seed);
  git(seed, "checkout", "-b", "main");
  mkdirSync(join(seed, "src"));
  writeFileSync(join(seed, "src", "a.ts"), SOURCE);
  git(seed, "add", "src/a.ts");
  git(seed, "commit", "-m", "first");
  git(seed, "push", "origin", "main");

  const m = makeManagers(createGitRunner(), () => bare);
  const ledger = new FileGroupLedger(join(m.dir, "state", "groups.json"));
  ledger.enqueue({ key: "g1", target: target.repo, rule: "typescript:S7773", files: ["src/a.ts"], issueKeys: ["i1"], lines: 1, issues: [{ key: "i1", startLine: 2, endLine: 2, message: "Use Number.parseInt" }] });
  let round = 0;
  const worker = async (input: WorkerRunInput) => {
    writeFileSync(join(input.worktree, "src", "a.ts"), options.edits(round++));
    return FIXED;
  };
  const sonar = new FakeSonar();
  const gh = new FakeGithub();
  const clean = { gate: "OK", open: [], newIssues: [] };
  const dirty = { gate: "OK", open: [], newIssues: [{ key: "n1", rule: "typescript:S1", component: "fork_proj:src/a.ts", message: "New problem" }] };
  sonar.set(1, options.sonarFirstFails ? dirty : clean);
  const cfg = loadConfig({}, m.dir);
  const logger = m.logger;
  const real = createGitRunner();
  const fixer = new Fixer({
    logger,
    ledger,
    worktrees: m.worktrees,
    git: real,
    runner: async (input) => {
      const outcome = await worker(input);
      if (options.sonarFirstFails && round > 1) sonar.set(1, clean);
      return outcome;
    },
    state: new WorkerStateStore(join(m.dir, "worker.json")),
    workers: { primary: PRIMARY, fallback: undefined },
    rules: { ...rules, ruleNames: {} },
    fetch: async () => {
      throw new Error("offline");
    },
    targets: [target],
    config: { backoffMinutes: [1], fallbackAfterFailures: 2, fallbackProbeMinutes: 30, ollamaBaseUrl: "http://ollama" },
  });
  const verifier = new Verifier({
    logger,
    ledger,
    worktrees: m.worktrees,
    git: real,
    gh: gh.runner,
    sonar: new SonarPrClient({ baseUrl: cfg.sonarBaseUrl, organization: cfg.sonarOrg, fetch: sonar.fetch }),
    commands: async (r) => ok(r.command === "t" ? PASS_OUTPUT : ""),
    fixer,
    baselines: new BaselineStore(join(m.dir, "baseline.json")),
    rules,
    targets: [target],
    config: cfg,
    date: "2026-12-21",
    sleep: async () => undefined,
    commandPath: () => "/usr/bin:/bin",
  });
  const clone = join(m.workdirDir, "fork__proj");
  return { fixer, verifier, ledger, gh, bare, clone, m, remoteTip: () => git(bare, "rev-parse", "refs/heads/main"), branchTip: (branch: string) => git(bare, "rev-parse", `refs/heads/${branch}`) };
}

describe("Verifier on real git", () => {
  it("verifies a real fix commit, pushes it to the fork and leaves no worktree behind", async () => {
    const s = setup({ edits: () => FIXED_SOURCE });
    await s.fixer.run(target.repo);
    expect((await s.verifier.run(target.repo))).toMatchObject({ prOpen: 1 });
    const g = s.ledger.get("g1")!;
    expect(g.state).toBe("pr_open");
    expect(s.branchTip(g.branch!)).toBe(g.commit);
    expect(git(s.bare, "rev-list", "--count", `main..${g.branch}`)).toBe("1");
    expect(git(s.bare, "log", "-1", "--format=%an|%ae|%cn|%ce|%s", g.branch!)).toBe("Real Owner|owner@example.org|Real Owner|owner@example.org|fix(sonar): resolve typescript:S7773 in src/a.ts");
    expect(git(s.bare, "show", `${g.branch}:src/a.ts`)).toBe(FIXED_SOURCE.trim());
    expect(s.remoteTip()).not.toBe(g.commit); // main is untouched
    expect(s.gh.prs[0]).toMatchObject({ draft: false, base: "main", head: g.branch });
    expect(existsSync(s.m.worktrees.path(target, "g1"))).toBe(false);
    expect(existsSync(s.m.worktrees.path(target, "_baseline"))).toBe(false);
    expect(git(s.clone, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(readFileSync(join(s.m.dir, "baseline.json"), "utf8")).toContain("\"installOk\": true");
  });

  it("rejects a changed signature with real git, retries in the same worktree and amends the one commit", async () => {
    const s = setup({ edits: (round) => (round === 0 ? FIXED_SOURCE.replace("(text: string)", "(text: string, radix = 10)") : FIXED_SOURCE) });
    await s.fixer.run(target.repo);
    expect(await s.verifier.run(target.repo)).toMatchObject({ prOpen: 1 });
    const g = s.ledger.get("g1")!;
    expect(g.retries).toBe(1);
    expect(git(s.bare, "show", `${g.branch}:src/a.ts`)).toBe(FIXED_SOURCE.trim());
    expect(git(s.bare, "rev-list", "--count", `main..${g.branch}`)).toBe("1");
    expect(git(s.bare, "log", "-1", "--format=%an|%s", g.branch!)).toBe("Real Owner|fix(sonar): resolve typescript:S7773 in src/a.ts");
    expect(s.gh.count("pr create")).toBe(1);
  });

  it("replaces the pushed commit with a lease after a Sonar failure and a retry, and keeps one PR", async () => {
    const s = setup({ edits: (round) => (round === 0 ? FIXED_SOURCE : `${FIXED_SOURCE}\n// second try\n`), sonarFirstFails: true });
    await s.fixer.run(target.repo);
    const first = s.ledger.get("g1")!.commit!;
    expect(await s.verifier.run(target.repo)).toMatchObject({ prOpen: 1 });
    const g = s.ledger.get("g1")!;
    expect(g.retries).toBe(1);
    expect(g.commit).not.toBe(first);
    expect(s.branchTip(g.branch!)).toBe(g.commit);
    expect(git(s.bare, "rev-list", "--count", `main..${g.branch}`)).toBe("1");
    expect(s.gh.prs).toHaveLength(1);
  });

  it("gives up with real git: the remote branch is deleted", async () => {
    const s = setup({ edits: () => FIXED_SOURCE, sonarFirstFails: true });
    // Keep Sonar failing after the retries too.
    await s.fixer.run(target.repo);
    const original = s.verifier["deps"].sonar.analysis.bind(s.verifier["deps"].sonar);
    s.verifier["deps"].sonar = { analysis: async (...args) => ({ ...(await original(...args))!, newIssues: [{ key: "n1", rule: "typescript:S1", component: "fork_proj:src/a.ts", message: "New problem" }] }) };
    expect(await s.verifier.run(target.repo)).toMatchObject({ gaveUp: 1 });
    const g = s.ledger.get("g1")!;
    expect(g.state).toBe("gave_up");
    expect(() => git(s.bare, "rev-parse", `refs/heads/${g.branch}`)).toThrow();
    expect(s.gh.prs[0]).toMatchObject({ state: "CLOSED" });
  });
});
