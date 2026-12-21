import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileGroupLedger } from "../src/state/ledger.js";
import { branchName, ruleShort, worktreePath } from "../src/git/worktrees.js";
import { FABRIC, fakeGit, group, makeManagers } from "./git-helpers.js";
import { readJsonl } from "./helpers.js";

const KEY = "a1b2c3d4e5f60718";

describe("branch and path names", () => {
  it("builds night-crew/<rule-short>/<file-slug>-<short-key>", () => {
    expect(ruleShort("typescript:S7773")).toBe("s7773");
    expect(ruleShort("S100")).toBe("s100");
    expect(branchName(group(KEY))).toBe("night-crew/s7773/src-util-misc-ts-a1b2c3d4");
  });

  it("only emits ref-safe characters and caps the file slug", () => {
    const name = branchName({ key: "K/../ey", rule: "js:S1 .lock", files: ["../Weird File..name~^:?*[x]/" + "z".repeat(100)] });
    expect(name).toMatch(/^night-crew\/s1-lock\/[a-z0-9-]+-k-ey$/);
    expect(name.split("/")[2]!.length).toBeLessThanOrEqual(40 + 1 + 8);
    expect(branchName({ key: "", rule: "x", files: [] })).toBe("night-crew/x/group-x");
    expect(branchName({ key: "k", rule: "x", files: ["///"] })).toBe("night-crew/x/x-k");
  });

  it("trims a dash left at either end, including one exposed by the length cap", () => {
    expect(ruleShort("js:--S9--")).toBe("s9");
    expect(branchName({ key: "k", rule: "x", files: [`${"a".repeat(39)}/b`] })).toBe(`night-crew/x/${"a".repeat(39)}-k`);
    expect(branchName({ key: "-k-", rule: "x", files: ["-a-"] })).toBe("night-crew/x/a-k");
  });

  it("puts worktrees at <worktreesDir>/<target slug>/<key>", () => {
    expect(worktreePath("/wt", FABRIC, KEY)).toBe(`/wt/Atharva2026_fabric.js/${KEY}`);
  });
});

describe("WorktreeManager.create", () => {
  it("fetches, then adds a worktree on a new branch from origin/<branch>", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    const g = group(KEY);
    const wt = await m.worktrees.create(FABRIC, g);
    const clone = join(m.workdirDir, "Atharva2026__fabric.js");

    expect(wt).toEqual({ path: join(m.worktreesDir, "Atharva2026_fabric.js", KEY), branch: "night-crew/s7773/src-util-misc-ts-a1b2c3d4", reused: false });
    expect(existsSync(wt.path)).toBe(true);
    const cmds = fake.commands();
    expect(cmds.findIndex((c) => c.startsWith("fetch"))).toBeLessThan(cmds.findIndex((c) => c.startsWith("worktree add")));
    expect(cmds).toContain(`worktree add --no-track -B ${wt.branch} ${wt.path} origin/master`);
    expect(fake.calls.filter((c) => c.args[0] === "worktree").every((c) => c.cwd === clone)).toBe(true);
    expect(readJsonl(m.runsDir).at(-1)).toMatchObject({ step: "worktree_ready", outcome: "created", issueKeys: g.issueKeys, agent: "fixer" });
  });

  it("reuses a registered worktree left by an earlier attempt, but still fetches", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    const first = await m.worktrees.create(FABRIC, group(KEY));
    writeFileSync(join(first.path, "work.txt"), "kept");
    fake.calls.length = 0;
    const second = await m.worktrees.create(FABRIC, group(KEY));
    expect(second).toEqual({ ...first, reused: true });
    expect(fake.commands().some((c) => c.startsWith("fetch"))).toBe(true);
    expect(fake.commands().some((c) => c.startsWith("worktree add"))).toBe(false);
    expect(existsSync(join(first.path, "work.txt"))).toBe(true);
    expect(readJsonl(m.runsDir).at(-1)).toMatchObject({ outcome: "reused" });
  });

  it("rebuilds a directory that git does not know about", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    const stale = join(m.worktreesDir, "Atharva2026_fabric.js", KEY);
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "junk"), "x");
    const wt = await m.worktrees.create(FABRIC, group(KEY));
    expect(wt.reused).toBe(false);
    expect(existsSync(join(stale, "junk"))).toBe(false);
    expect(fake.commands().some((c) => c.startsWith("worktree add"))).toBe(true);
  });

  it("logs and rethrows when git cannot add the worktree", async () => {
    const fake = fakeGit({
      "worktree add": () => {
        throw new Error("fatal: already checked out");
      },
    });
    const m = makeManagers(fake.git);
    await expect(m.worktrees.create(FABRIC, group(KEY))).rejects.toThrow(/already checked out/);
    expect(readJsonl(m.runsDir).at(-1)).toMatchObject({ step: "worktree_ready", outcome: "error" });
  });

  it("logs a non-Error failure as text", async () => {
    const fake = fakeGit({
      fetch: () => {
        throw "offline";
      },
    });
    const m = makeManagers(fake.git);
    await expect(m.worktrees.create(FABRIC, group(KEY))).rejects.toBe("offline");
    expect(readJsonl(m.runsDir).at(-1)).toMatchObject({ step: "worktree_ready", outcome: "error", detail: "offline" });
  });
});

describe("WorktreeManager.remove and finish", () => {
  it("runs worktree remove --force, then prune", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    const wt = await m.worktrees.create(FABRIC, group(KEY));
    fake.calls.length = 0;
    expect(await m.worktrees.remove(FABRIC, KEY, ["i"])).toBe(true);
    expect(fake.commands()).toEqual([`worktree remove --force ${wt.path}`, "worktree prune"]);
    expect(existsSync(wt.path)).toBe(false);
    expect(readJsonl(m.runsDir).at(-1)).toMatchObject({ step: "worktree_removed", outcome: "ok", issueKeys: ["i"] });
  });

  it("deletes the directory itself when git fails to, and still prunes", async () => {
    const fake = fakeGit({
      "worktree remove": () => {
        throw new Error("fatal: cannot remove");
      },
    });
    const m = makeManagers(fake.git);
    const wt = await m.worktrees.create(FABRIC, group(KEY));
    await m.worktrees.remove(FABRIC, KEY);
    expect(existsSync(wt.path)).toBe(false);
    expect(fake.commands().at(-1)).toBe("worktree prune");
    expect(readJsonl(m.runsDir).at(-1)).toMatchObject({ step: "worktree_removed", outcome: "ok", detail: "fatal: cannot remove" });
  });

  it("does not throw when prune fails, and does nothing for a missing worktree", async () => {
    const fake = fakeGit({
      "worktree prune": () => {
        throw "prune broke";
      },
    });
    const m = makeManagers(fake.git);
    await m.checkouts.ensure(FABRIC);
    expect(await m.worktrees.remove(FABRIC, "nope")).toBe(false);
    expect(readJsonl(m.runsDir).at(-1)).toMatchObject({ step: "worktree_removed", detail: "prune broke" });
  });

  it("removes a worktree whose clone is gone without calling git", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    const path = join(m.worktreesDir, "Atharva2026_fabric.js", KEY);
    mkdirSync(path, { recursive: true });
    expect(await m.worktrees.remove(FABRIC, KEY)).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it("finish() moves the group to its final state and deletes the worktree at once", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    const ledger = new FileGroupLedger(join(m.dir, "state", "groups.json"));
    ledger.enqueue({ key: KEY, target: FABRIC.repo, rule: "typescript:S7773", files: ["src/a.ts"], issueKeys: ["i1"], lines: 1 });
    ledger.transition(KEY, "fixing");
    const wt = await m.worktrees.create(FABRIC, group(KEY));

    const record = await m.worktrees.finish(ledger, FABRIC, KEY, "gave_up", "could not fix");
    expect(record).toMatchObject({ state: "gave_up", reason: "could not fix" });
    expect(ledger.get(KEY)!.state).toBe("gave_up");
    expect(existsSync(wt.path)).toBe(false);
  });

  it("finish() refuses a state that is not final and leaves the worktree alone", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    const ledger = new FileGroupLedger(join(m.dir, "state", "groups.json"));
    ledger.enqueue({ key: KEY, target: FABRIC.repo, rule: "r", files: ["a"], issueKeys: ["i1"], lines: 1 });
    ledger.transition(KEY, "fixing");
    const wt = await m.worktrees.create(FABRIC, group(KEY));
    await expect(m.worktrees.finish(ledger, FABRIC, KEY, "verifying")).rejects.toThrow(/not a final state/);
    expect(existsSync(wt.path)).toBe(true);
    expect(ledger.get(KEY)!.state).toBe("fixing");
  });
});

describe("WorktreeManager.cleanupOrphans", () => {
  it("removes worktrees of final or unknown groups and keeps those still in flight", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    const ledger = new FileGroupLedger(join(m.dir, "state", "groups.json"));
    const add = (key: string, finalState?: "rejected" | "gave_up" | "skipped" | "verifying" | "fixing") => {
      ledger.enqueue({ key, target: FABRIC.repo, rule: "r", files: ["a"], issueKeys: [`${key}-i`], lines: 1 });
      if (finalState === "fixing" || finalState === "verifying") ledger.transition(key, "fixing");
      if (finalState === "verifying") ledger.transition(key, "verifying");
      if (finalState === "rejected" || finalState === "skipped") ledger.transition(key, finalState);
      if (finalState === "gave_up") {
        ledger.transition(key, "fixing");
        ledger.transition(key, "gave_up");
      }
    };
    add("queued1");
    add("fixing1", "fixing");
    add("verifying1", "verifying");
    add("rejected1", "rejected");
    add("gaveup1", "gave_up");
    add("skipped1", "skipped");
    const made: Record<string, string> = {};
    for (const key of ["queued1", "fixing1", "verifying1", "rejected1", "gaveup1", "skipped1", "ghost"]) {
      made[key] = (await m.worktrees.create(FABRIC, group(key))).path;
    }
    fake.calls.length = 0;

    const removed = await m.worktrees.cleanupOrphans(ledger, [FABRIC]);

    expect(removed.map((p) => p.split("/").at(-1)).sort()).toEqual(["gaveup1", "ghost", "rejected1", "skipped1"]);
    for (const key of ["queued1", "fixing1", "verifying1"]) expect(existsSync(made[key]!)).toBe(true);
    for (const key of ["gaveup1", "ghost", "rejected1", "skipped1"]) expect(existsSync(made[key]!)).toBe(false);
    expect(fake.commands()[0]).toBe("worktree prune");
    const cleanup = readJsonl(m.runsDir).filter((r) => r.step === "worktree_cleanup");
    expect(cleanup).toHaveLength(4);
    expect(cleanup.map((r) => r.detail).join("\n")).toMatch(/group unknown/);
    expect(cleanup.map((r) => r.detail).join("\n")).toMatch(/group rejected/);
  });

  it("deletes worktrees of targets no longer configured, and the empty target directory", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    const ledger = new FileGroupLedger(join(m.dir, "state", "groups.json"));
    const dir = join(m.worktreesDir, "Gone_repo", "somekey");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(m.worktreesDir, "stray.txt"), "ignored");
    const removed = await m.worktrees.cleanupOrphans(ledger, [FABRIC]);
    expect(removed).toEqual([dir]);
    expect(existsSync(join(m.worktreesDir, "Gone_repo"))).toBe(false);
    expect(existsSync(join(m.worktreesDir, "stray.txt"))).toBe(true);
  });

  it("is a no-op without a worktrees directory, and logs a prune failure", async () => {
    const fake = fakeGit({
      "worktree prune": () => {
        throw new Error("prune failed");
      },
    });
    const m = makeManagers(fake.git);
    const ledger = new FileGroupLedger(join(m.dir, "state", "groups.json"));
    mkdirSync(join(m.workdirDir, "Atharva2026__fabric.js", ".git"), { recursive: true });
    expect(await m.worktrees.cleanupOrphans(ledger, [FABRIC])).toEqual([]);
    expect(readJsonl(m.runsDir).at(-1)).toMatchObject({ step: "worktree_prune", outcome: "error" });
  });
});
