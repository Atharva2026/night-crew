import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Fixer, IdentityMissingError } from "../src/agents/fixer.js";
import { GitError, createGitRunner } from "../src/git/runner.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import { WorkerStateStore } from "../src/worker/state.js";
import { PRIMARY, FIXED } from "./fixer-helpers.js";
import { group, makeManagers } from "./git-helpers.js";
import { rules } from "./helpers.js";

/** Runs git in `cwd`; a bare repository is named with --git-dir, so this also works where safe.bareRepository=explicit. */
const git = (cwd: string, ...args: string[]) => {
  const bare = existsSync(join(cwd, "HEAD")) && !existsSync(join(cwd, ".git"));
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...(bare ? [`--git-dir=${cwd}`] : []), ...args], { cwd, encoding: "utf8" }).trim();
};

const target = { priority: 1, repo: "fork/proj", upstream: "up/proj", sonarProjectKey: "k", branch: "main", install: "i", test: "t", lint: "l" };

/** A local "fork" with one commit on main, plus a second clone used to push new commits to it. */
function makeFork() {
  const root = mkdtempSync(join(tmpdir(), "nc-real-"));
  const bare = join(root, "fork.git");
  git(root, "init", "--bare", "-b", "main", bare);
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  const seed = join(root, "seed");
  git(root, "clone", bare, seed);
  git(seed, "checkout", "-b", "main");
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", "a.txt");
  git(seed, "commit", "-m", "first");
  git(seed, "push", "origin", "main");
  const push = (text: string) => {
    writeFileSync(join(seed, "a.txt"), text);
    git(seed, "commit", "-am", "next");
    git(seed, "push", "origin", "main");
    return git(seed, "rev-parse", "HEAD");
  };
  return { bare, push, head: () => git(seed, "rev-parse", "HEAD") };
}

const ENV_KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

/** Points git's global config at a temp file (empty when `identity` is undefined) and clears any identity env. */
function useGlobalConfig(identity?: { name: string; email: string }): void {
  const file = join(mkdtempSync(join(tmpdir(), "nc-gitconfig-")), "gitconfig");
  writeFileSync(file, identity === undefined ? "" : `[user]\n\tname = ${identity.name}\n\temail = ${identity.email}\n`);
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.GIT_CONFIG_GLOBAL = file;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
}

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

/** A Fixer on real git whose "worker" edits a.txt, with one queued group. */
function realFixer() {
  const fork = makeFork();
  const m = makeManagers(createGitRunner(), () => fork.bare);
  const ledger = new FileGroupLedger(join(m.dir, "state", "groups.json"));
  ledger.enqueue({ key: "g1", target: target.repo, rule: "typescript:S7773", files: ["a.txt"], issueKeys: ["g1-i1"], lines: 1 });
  const fixer = new Fixer({
    logger: m.logger,
    ledger,
    worktrees: m.worktrees,
    git: createGitRunner(),
    runner: async (input) => {
      writeFileSync(join(input.worktree, "a.txt"), "fixed\n");
      return FIXED;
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
  return { fixer, ledger, worktreePath: m.worktrees.path(target, "g1") };
}

describe("real git: the fix commit's identity", () => {
  it("is authored and committed by the configured identity, with no trailers", async () => {
    useGlobalConfig({ name: "Real Owner", email: "owner@example.org" });
    const { fixer, ledger, worktreePath } = realFixer();
    expect(await fixer.run(target.repo)).toMatchObject({ processed: 1, verifying: 1 });
    const sha = ledger.get("g1")!.commit!;
    const fields = git(worktreePath, "log", "-1", "--format=%an|%ae|%cn|%ce", sha);
    expect(fields).toBe("Real Owner|owner@example.org|Real Owner|owner@example.org");
    const body = git(worktreePath, "log", "-1", "--format=%B", sha);
    expect(body).toBe("fix(sonar): resolve typescript:S7773 in a.txt");
    expect(body).not.toMatch(/co-authored-by|signed-off-by|generated|claude|tirion|night-crew/i);
  });

  it("fails with identity_missing and leaves the ledger alone when git has no identity", async () => {
    useGlobalConfig();
    const { fixer, ledger } = realFixer();
    const error = await fixer.run(target.repo).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IdentityMissingError);
    expect((error as Error).message).toMatch(/^identity_missing: git user\.name and user\.email not configured/);
    expect(ledger.get("g1")).toMatchObject({ state: "queued" });
  });
});

describe("real git", () => {
  it("clones, resets to the new origin tip before each group, and makes and removes worktrees", async () => {
    const fork = makeFork();
    const m = makeManagers(createGitRunner(), () => fork.bare);
    const ledger = new FileGroupLedger(join(m.dir, "state", "groups.json"));
    const g = group("aaaa1111bbbb2222", { target: target.repo, files: ["a.txt"] });
    ledger.enqueue({ key: g.key, target: target.repo, rule: g.rule, files: g.files, issueKeys: g.issueKeys, lines: 1 });
    ledger.transition(g.key, "fixing");

    const first = await m.worktrees.create(target, g);
    expect(first.reused).toBe(false);
    expect(readFileSync(join(first.path, "a.txt"), "utf8")).toBe("one\n");
    const clone = join(m.workdirDir, "fork__proj");
    expect(existsSync(join(clone, "a.txt"))).toBe(false); // the clone itself has no working tree
    expect(git(first.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(first.branch);
    expect(git(clone, "config", "remote.origin.url")).toBe(fork.bare);
    expect(git(clone, "config", "remote.origin.partialclonefilter")).toBe("blob:none");

    // resuming the same group reuses the worktree
    expect((await m.worktrees.create(target, g)).reused).toBe(true);

    // the fork moves on; the next group starts from the new tip
    const tip = fork.push("two\n");
    const other = group("cccc3333dddd4444", { target: target.repo, files: ["a.txt"] });
    const second = await m.worktrees.create(target, other);
    expect(git(second.path, "rev-parse", "HEAD")).toBe(tip);
    expect(git(clone, "rev-parse", "main")).toBe(tip);
    expect(() => git(clone, "config", `branch.${second.branch}.merge`)).toThrow(); // --no-track: no upstream is set

    await m.worktrees.finish(ledger, target, g.key, "gave_up", "test");
    expect(existsSync(first.path)).toBe(false);
    expect(git(clone, "worktree", "list", "--porcelain")).not.toContain(first.path);
    expect(existsSync(second.path)).toBe(true);

    // a worktree of an unknown group is an orphan on the next startup
    const removed = await m.worktrees.cleanupOrphans(ledger, [target]);
    expect(removed).toEqual([second.path]);
    expect(existsSync(second.path)).toBe(false);
    expect(git(clone, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  });

  it("reports git failures as GitError with stderr", async () => {
    const run = createGitRunner();
    const err = await run(["rev-parse", "--verify", "nope"], { cwd: tmpdir() }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect((err as GitError).message).toMatch(/^git rev-parse --verify nope failed/);
    await expect(createGitRunner(5_000)(["--version"])).resolves.toMatch(/^git version/);
  });
});
