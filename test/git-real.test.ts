import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitError, createGitRunner } from "../src/git/runner.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import { group, makeManagers } from "./git-helpers.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();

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
