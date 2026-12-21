import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkoutDirName, checkoutPath, defaultRemoteUrl } from "../src/git/checkouts.js";
import { FABRIC, fakeGit, makeManagers } from "./git-helpers.js";
import { readJsonl } from "./helpers.js";

describe("checkout names", () => {
  it("maps owner/repo to owner__repo under the workdir", () => {
    expect(checkoutDirName("Atharva2026/fabric.js")).toBe("Atharva2026__fabric.js");
    expect(checkoutPath("/w", "a/b")).toBe("/w/a__b");
    expect(defaultRemoteUrl("a/b")).toBe("https://github.com/a/b.git");
  });

  it.each(["", "noslash", "a/b/c", "../x", "a/..", "./x", "a b/c", "a/b;rm"])("rejects %j", (repo) => {
    expect(() => checkoutDirName(repo)).toThrow(/invalid repo name/);
  });
});

describe("CheckoutManager.ensure", () => {
  it("clones the fork single-branch, blob-less and without a checkout, then fetches and resets to origin", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    const checkout = await m.checkouts.ensure(FABRIC, ["k1"]);
    const clonePath = join(m.workdirDir, "Atharva2026__fabric.js");

    expect(checkout.path).toBe(clonePath);
    expect(checkout.head).toMatch(/^[0-9a-f]{40}$/);
    expect(fake.commands()).toEqual([
      `clone --single-branch --branch master --filter=blob:none --no-checkout https://github.com/Atharva2026/fabric.js.git ${clonePath}`,
      "fetch --prune origin +refs/heads/master:refs/remotes/origin/master",
      "update-ref refs/heads/master refs/remotes/origin/master",
      "rev-parse refs/remotes/origin/master",
    ]);
    expect(fake.calls.slice(1).every((c) => c.cwd === clonePath)).toBe(true);
    expect(fake.commands().join("\n")).not.toContain("fabricjs/fabric.js");

    const rows = readJsonl(m.runsDir);
    expect(rows.map((r) => r.step)).toEqual(["checkout_clone", "checkout_fetch"]);
    expect(rows[1]).toMatchObject({ agent: "fixer", target: FABRIC.repo, issueKeys: ["k1"], outcome: "ok" });
  });

  it("only fetches and resets when the clone exists, before every group", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    await m.checkouts.ensure(FABRIC);
    fake.calls.length = 0;
    await m.checkouts.ensure(FABRIC);
    expect(fake.commands()).toEqual([
      "remote get-url origin",
      "fetch --prune origin +refs/heads/master:refs/remotes/origin/master",
      "update-ref refs/heads/master refs/remotes/origin/master",
      "rev-parse refs/remotes/origin/master",
    ]);
    expect(m.checkouts.exists(FABRIC.repo)).toBe(true);
  });

  it("points origin back at the fork when it drifted", async () => {
    const fake = fakeGit({ "remote get-url": () => "https://github.com/fabricjs/fabric.js.git\n" });
    const m = makeManagers(fake.git);
    mkdirSync(join(m.workdirDir, "Atharva2026__fabric.js", ".git"), { recursive: true });
    await m.checkouts.ensure(FABRIC);
    expect(fake.commands()).toContain("remote set-url origin https://github.com/Atharva2026/fabric.js.git");
  });

  it("never works on the upstream repo", async () => {
    const fake = fakeGit();
    const m = makeManagers(fake.git);
    await expect(m.checkouts.ensure({ repo: "Fabricjs/Fabric.js", upstream: "fabricjs/fabric.js", branch: "master" })).rejects.toThrow(/same repo/);
    expect(fake.calls).toHaveLength(0);
  });

  it("removes a half-made clone when cloning fails", async () => {
    const fake = fakeGit({
      clone: ({ args }) => {
        mkdirSync(join(args.at(-1)!, ".git"), { recursive: true });
        throw new Error("network down");
      },
    });
    const m = makeManagers(fake.git);
    await expect(m.checkouts.ensure(FABRIC)).rejects.toThrow("network down");
    expect(existsSync(join(m.workdirDir, "Atharva2026__fabric.js"))).toBe(false);
    expect(readJsonl(m.runsDir)[0]).toMatchObject({ step: "checkout_clone", outcome: "error", detail: "network down" });
  });

  it("logs and rethrows a failed fetch", async () => {
    const fake = fakeGit({
      fetch: () => {
        throw new Error("fatal: could not read from remote");
      },
    });
    const m = makeManagers(fake.git);
    await expect(m.checkouts.ensure(FABRIC)).rejects.toThrow(/could not read/);
    expect(readJsonl(m.runsDir).at(-1)).toMatchObject({ step: "checkout_fetch", outcome: "error" });
  });

  it("logs a non-Error failure as text", async () => {
    const fake = fakeGit({
      clone: () => {
        throw "boom";
      },
    });
    const m = makeManagers(fake.git);
    await expect(m.checkouts.ensure(FABRIC)).rejects.toBe("boom");
    expect(readJsonl(m.runsDir)[0]).toMatchObject({ detail: "boom" });
  });
});
