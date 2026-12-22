import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { GhError, GithubClient, createGhRunner, prNumberFromUrl, type GhRunner } from "../src/github/gh.js";
import { RunLogger } from "../src/log/run-logger.js";
import { SonarApiError } from "../src/sonar/client.js";
import { SonarPrClient, judgeAnalysis, type PrAnalysis } from "../src/sonar/pr.js";
import { DiskGuard, dirSize, freeBytes, gib } from "../src/state/disk.js";
import { group } from "./git-helpers.js";
import { FakeGithub, FakeSonar, ISSUE, PROJECT, FILE } from "./verifier-helpers.js";

const FORK = "Atharva2026/fabric.js";

describe("GithubClient", () => {
  const make = () => {
    const gh = new FakeGithub();
    return { gh, client: new GithubClient(gh.runner, FORK, "fabricjs/fabric.js") };
  };

  it("refuses a fork that is its own upstream", () => {
    expect(() => new GithubClient(async () => "", "a/b", "A/B")).toThrow(/same repo/);
  });

  it("creates the label once, opens a normal PR, finds it, edits it, marks it ready and closes it with a comment", async () => {
    const { gh, client } = make();
    await client.authStatus();
    await client.ensureLabel();
    await client.ensureLabel();
    expect(gh.count("label create")).toBe(1);
    expect(await client.findOpenPr("b")).toBeUndefined();
    const created = await client.createPr({ base: "master", head: "b", title: "T", body: "B" });
    expect(created).toEqual({ number: 1, url: `https://github.com/${FORK}/pull/1` });
    expect(gh.calls.find((a) => a.slice(0, 2).join(" ") === "pr create")).not.toContain("--draft");
    expect(await client.findOpenPr("b")).toMatchObject({ number: 1, isDraft: false, labels: ["night-shift"], title: "T" });
    gh.prs[0]!.draft = true; // a PR opened by older code
    expect(await client.viewPr(1)).toMatchObject({ isDraft: true });
    await client.editBody(1, "new body");
    await client.markReady(1);
    expect(await client.viewPr(1)).toMatchObject({ isDraft: false, state: "OPEN" });
    await client.close(1, "why");
    expect(gh.prs[0]).toMatchObject({ body: "new body", state: "CLOSED", comments: ["why"] });
    expect([...gh.repos]).toEqual([FORK]);
  });

  it("closes without a comment and reopens, always on the fork", async () => {
    const { gh, client } = make();
    await client.ensureLabel();
    await client.createPr({ base: "master", head: "b", title: "T", body: "B" });
    await client.closeQuietly(1);
    expect(gh.calls.at(-1)).toEqual(["pr", "close", "1", "--repo", FORK]);
    expect(gh.prs[0]).toMatchObject({ state: "CLOSED", comments: [] });
    await client.reopen(1);
    expect(gh.calls.at(-1)).toEqual(["pr", "reopen", "1", "--repo", FORK]);
    expect(gh.prs[0]!.state).toBe("OPEN");
    expect([...gh.repos]).toEqual([FORK]);
  });

  it("tolerates a label that appeared in the meantime, and reports other label errors", async () => {
    const calls: string[][] = [];
    const racing: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === "label" && args[1] === "list") return "[]";
      throw new GhError(args, "label already exists");
    };
    await new GithubClient(racing, FORK, "up/stream").ensureLabel();
    const broken: GhRunner = async (args) => {
      if (args[1] === "list") return "";
      throw new GhError(args, "HTTP 403");
    };
    await expect(new GithubClient(broken, FORK, "up/stream").ensureLabel()).rejects.toThrow(/403/);
  });

  it("fails when gh prints no pull request url", async () => {
    const runner: GhRunner = async () => "created something\n";
    await expect(new GithubClient(runner, FORK, "up/stream").createPr({ base: "m", head: "h", title: "t", body: "b" })).rejects.toThrow(/printed no pull request url/);
  });

  it("reads a pull request number from its url", () => {
    expect(prNumberFromUrl("https://github.com/o/r/pull/12\n")).toBe(12);
    expect(prNumberFromUrl("https://github.com/o/r")).toBeUndefined();
    expect(prNumberFromUrl("")).toBeUndefined();
  });

  it("GhError knows transient network text", () => {
    expect(new GhError(["pr", "list"], "dial tcp: lookup api.github.com: Could not resolve host").transient).toBe(true);
    expect(new GhError(["pr", "list"], "HTTP 404").transient).toBe(false);
  });
});

describe("createGhRunner", () => {
  function script(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "nc-gh-"));
    const path = join(dir, "gh");
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  it("runs the absolute gh with a fixed PATH, no prompts and only the allowed variables", async () => {
    const gh = script('echo "$@"; echo "PATH=$PATH GH_PROMPT_DISABLED=$GH_PROMPT_DISABLED TOKEN=$GH_TOKEN SECRET=$SONAR_TOKEN"');
    const run = createGhRunner(gh, 10_000, { HOME: "/h", GH_TOKEN: "tok", SONAR_TOKEN: "no", PATH: "/evil" });
    const out = await run(["pr", "list", "--repo", "a/b"]);
    expect(out).toContain("pr list --repo a/b");
    expect(out).toContain("GH_PROMPT_DISABLED=1");
    expect(out).toContain("TOKEN=tok");
    expect(out).toContain("SECRET=\n");
    expect(out).not.toContain("/evil");
    expect(out).toContain(`PATH=${gh.slice(0, gh.lastIndexOf("/"))}:/usr/bin`);
  });

  it("rejects with a GhError carrying stderr when gh exits non-zero", async () => {
    const run = createGhRunner(script('echo "HTTP 502 Bad Gateway" >&2; exit 1'), 10_000, {});
    const error = await run(["pr", "view", "1"]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GhError);
    expect((error as GhError).transient).toBe(true);
    expect((error as GhError).message).toContain("pr view 1");
  });

  it("needs an absolute path or a known location", () => {
    expect(() => createGhRunner("relative/gh")).toThrow(/absolute/);
  });
});

describe("SonarPrClient", () => {
  const client = (sonar: FakeSonar) => new SonarPrClient({ baseUrl: "https://sonarcloud.io", organization: "org", token: "t", fetch: sonar.fetch });

  it("returns the gate, conditions, open issues and new issues once the PR is analysed", async () => {
    const sonar = new FakeSonar();
    sonar.set(4, { sha: "abc", gate: "ERROR", conditions: [{ metricKey: "new_coverage", status: "ERROR", actualValue: "10", errorThreshold: "80" }, { metricKey: "x", status: "OK" }], open: [{ ...ISSUE }], newIssues: [] });
    const analysis = await client(sonar).analysis(PROJECT, 4, "abc");
    expect(analysis).toMatchObject({ gate: "ERROR", open: [{ key: "g1-i1" }], newIssues: [] });
    expect(analysis?.conditions).toEqual([{ metric: "new_coverage", status: "ERROR", actual: "10", threshold: "80" }, { metric: "x", status: "OK" }]);
    expect(sonar.urls.some((u) => u.includes("Bearer") || u.includes("pullRequest=4"))).toBe(true);
  });

  it("is undefined while there is no analysis, for another commit, or with gate NONE", async () => {
    const sonar = new FakeSonar();
    expect(await client(sonar).analysis(PROJECT, 4)).toBeUndefined();
    sonar.set(4, { sha: "old", gate: "OK", open: [], newIssues: [] });
    expect(await client(sonar).analysis(PROJECT, 4, "new")).toBeUndefined();
    sonar.set(5, { gate: "NONE", open: [], newIssues: [] });
    expect(await client(sonar).analysis(PROJECT, 5)).toBeUndefined();
  });

  it("pages through issues and raises SonarApiError for network, HTTP and JSON failures", async () => {
    const issues = Array.from({ length: 3 }, (_, i) => ({ key: `k${i}`, rule: "r", component: `${PROJECT}:${FILE}`, message: "m" }));
    const pages: string[] = [];
    const fetch = async (url: string) => {
      const u = new URL(url);
      pages.push(`${u.pathname}${u.searchParams.get("p") ?? ""}`);
      if (u.pathname.endsWith("list")) return { ok: true, status: 200, json: async () => ({ pullRequests: [{ key: "1", analysisDate: "x" }] }) };
      if (u.pathname.endsWith("project_status")) return { ok: true, status: 200, json: async () => ({ projectStatus: { status: "OK" } }) };
      const p = Number(u.searchParams.get("p"));
      return { ok: true, status: 200, json: async () => ({ paging: { total: 3 }, issues: issues.slice((p - 1) * 2, p * 2) }) };
    };
    const paged = await new SonarPrClient({ baseUrl: "https://s", organization: "o", fetch, pageSize: 2 }).analysis(PROJECT, 1);
    expect(paged?.open).toHaveLength(3);
    expect(pages.filter((p) => p.endsWith("search1") || p.endsWith("search2"))).toHaveLength(4);

    const make = (response: unknown) => new SonarPrClient({ baseUrl: "https://s", organization: "o", fetch: async () => response as never });
    await expect(new SonarPrClient({ baseUrl: "https://s", organization: "o", fetch: async () => Promise.reject(new Error("ECONNRESET")) }).analysis(PROJECT, 1)).rejects.toThrow(/request failed: ECONNRESET/);
    await expect(make({ ok: false, status: 503, statusText: "Unavailable" }).analysis(PROJECT, 1)).rejects.toMatchObject({ status: 503 });
    await expect(make({ ok: true, status: 200, json: async () => Promise.reject(new Error("bad")) }).analysis(PROJECT, 1)).rejects.toBeInstanceOf(SonarApiError);
    // A listing the API cannot give (400/404) leaves the decision to the gate.
    expect(await make({ ok: false, status: 400 }).analysis(PROJECT, 1)).toBeUndefined();
  });
});

describe("judgeAnalysis", () => {
  const g = group("g1", { issues: [{ key: "g1-i1", startLine: 2, endLine: 2, message: ISSUE.message }] });
  const analysis = (extra: Partial<PrAnalysis>): PrAnalysis => ({ gate: "OK", conditions: [], open: [], newIssues: [], ...extra });
  const issue = (key: string, extra = {}) => ({ key, rule: "typescript:S7773", component: `${PROJECT}:${FILE}`, message: "other", ...extra });

  it("passes a clean OK analysis", () => {
    expect(judgeAnalysis(g, analysis({})).failures).toEqual([]);
  });

  it("fails on an original issue still open, by key or by rule, file and message", () => {
    expect(judgeAnalysis(g, analysis({ open: [issue("g1-i1")] })).stillOpen).toEqual(["g1-i1"]);
    expect(judgeAnalysis(g, analysis({ open: [issue("renamed", { message: ISSUE.message })] })).stillOpen).toEqual(["renamed"]);
    expect(judgeAnalysis(g, analysis({ open: [issue("x", { message: "different" })] })).stillOpen).toEqual([]);
  });

  it("fails on new issues (not the originals) and on a gate that is not OK, naming the failed conditions", () => {
    const verdict = judgeAnalysis(g, analysis({ gate: "ERROR", conditions: [{ metric: "new_coverage", status: "ERROR", actual: "40", threshold: "80" }, { metric: "ok", status: "OK" }], newIssues: [issue("n1"), issue("g1-i1")] }));
    expect(verdict.newIssues).toEqual([{ rule: "typescript:S7773", message: "other", key: "n1" }]);
    expect(verdict.failures).toHaveLength(2);
    expect(verdict.failures.join("\n")).toContain("new_coverage is 40 (limit 80)");
    expect(judgeAnalysis(g, analysis({ gate: "WARN" })).failures).toEqual(["the PR quality gate is WARN"]);
  });
});

describe("DiskGuard", () => {
  function guard(free: () => number, extra: Partial<ConstructorParameters<typeof DiskGuard>[0]> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "nc-disk-"));
    const config = loadConfig({}, dir);
    const logger = new RunLogger(join(dir, "runs"));
    const deps = { logger, free, minFreeBytes: 4 * 1024 ** 3, workdirDir: config.workdirDir, worktreesDir: config.worktreesDir, storeDir: config.storeDir, storeMaxBytes: 1000, ...extra };
    return { dir, config, deps, guard: new DiskGuard(deps) };
  }
  const GiB = 1024 ** 3;

  it("is fine with enough space", async () => {
    const { guard: g } = guard(() => 10 * GiB);
    expect(await g.low("x")).toBe(false);
  });

  it("reclaims the baseline worktree and the store first, and is fine when that is enough", async () => {
    let free = 1 * GiB;
    const { guard: g, deps, config } = guard(() => free);
    mkdirSync(join(config.worktreesDir, "t", "_baseline"), { recursive: true });
    mkdirSync(join(config.worktreesDir, "t", "g1"), { recursive: true });
    mkdirSync(config.storeDir, { recursive: true });
    writeFileSync(join(config.storeDir, "blob"), "x");
    const reclaim = g.reclaim.bind(g);
    g.reclaim = () => {
      free = 10 * GiB;
      return reclaim();
    };
    expect(await g.low("the next group")).toBe(false);
    expect(existsSync(join(config.worktreesDir, "t", "_baseline"))).toBe(false);
    expect(existsSync(join(config.worktreesDir, "t", "g1"))).toBe(true); // a real group's worktree stays
    expect(existsSync(config.storeDir)).toBe(false);
    expect(deps.minFreeBytes).toBe(4 * GiB);
  });

  it("reports low when reclaiming does not help, and writes a report with the unfinished groups", async () => {
    const { guard: g, dir } = guard(() => 1 * GiB);
    expect(await g.low("the next group")).toBe(true);
    const report = g.writeReport(join(dir, "runs"), "2026-12-21", "the next group", [group("g1", { state: "verifying", pr: { number: 3, url: "https://github.com/o/r/pull/3" } })]);
    expect(report).toBe(join(dir, "runs", "2026-12-21-stop-report.md"));
    const text = (await import("node:fs")).readFileSync(report, "utf8");
    expect(text).toContain("only 1.0 GiB is free");
    expect(text).toContain("the floor is 4.0 GiB");
    expect(text).toContain("g1 (Atharva2026/fabric.js, verifying, https://github.com/o/r/pull/3)");
    const none = g.writeReport(join(dir, "runs"), "2026-12-22", "x", []);
    expect((await import("node:fs")).readFileSync(none, "utf8")).toContain("none");
  });

  it("empties the store only when it outgrows its cap", () => {
    const { guard: g, config } = guard(() => 100 * GiB);
    mkdirSync(config.storeDir, { recursive: true });
    writeFileSync(join(config.storeDir, "a"), "x".repeat(500));
    expect(g.pruneStore()).toBe(false);
    writeFileSync(join(config.storeDir, "b"), "x".repeat(600));
    expect(g.pruneStore()).toBe(true);
    expect(existsSync(config.storeDir)).toBe(false);
    expect(g.pruneStore()).toBe(false);
  });

  it("measures real free space and directory sizes", () => {
    expect(freeBytes(join(tmpdir(), "does", "not", "exist"))).toBeGreaterThan(0);
    const dir = mkdtempSync(join(tmpdir(), "nc-size-"));
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "a"), "12345");
    writeFileSync(join(dir, "sub", "b"), "123");
    expect(dirSize(dir)).toBe(8);
    expect(dirSize(join(dir, "none"))).toBe(0);
    expect(gib(2 * GiB)).toBe("2.0 GiB");
    expect(new DiskGuard({ logger: new RunLogger(join(dir, "r")), minFreeBytes: 1, workdirDir: dir, worktreesDir: dir, storeDir: dir, storeMaxBytes: 1 }).freeNow()).toBeGreaterThan(0);
  });
});
