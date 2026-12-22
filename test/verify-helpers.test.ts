import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BaselineStore, type Baseline } from "../src/verify/baseline.js";
import { commandEnv, commandPath, createCommandRunner, programOf } from "../src/verify/commands.js";
import { attributionIn, checkDiff, isConfigFile, isDeniedPath, subjectProblem, type DiffCheckInput } from "../src/verify/diff-check.js";
import { InfraError, isTransientNetworkText } from "../src/verify/network.js";
import { buildPrBody, issueLink, pullRequestLink } from "../src/verify/pr-body.js";
import { describeCounts, lintProblems, newItems, normalizeLintProblems, normalizeLintText, parseCounts, parseFailingTests, stripAnsi, tailOf } from "../src/verify/test-output.js";
import { rules } from "./helpers.js";

const ME = { name: "Ada", email: "ada@example.com" };

const input = (extra: Partial<DiffCheckInput> = {}): DiffCheckInput => ({
  record: { files: ["src/util/misc.ts"] },
  rules,
  numstat: [{ path: "src/util/misc.ts", added: 1, deleted: 1, binary: false }],
  commit: { count: 1, message: "fix(sonar): resolve S7773 in src/util/misc.ts\n", author: ME, committer: ME },
  identity: ME,
  readFile: async (side) => (side === "base" ? "export function f(a: number) {\n  return parseInt(a);\n}\n" : "export function f(a: number) {\n  return Number.parseInt(a);\n}\n"),
  ...extra,
});

describe("checkDiff", () => {
  it("passes a small in-bounds edit", async () => {
    expect(await checkDiff(input())).toEqual([]);
  });

  it("rejects too many lines or files, files without issues, lockfiles, config files and denied paths", async () => {
    const big = { path: "src/util/misc.ts", added: 30, deleted: 20, binary: false };
    expect(await checkDiff(input({ numstat: [big] }))).toEqual([expect.stringContaining("over the cap of 40")]);
    const many = ["a", "b", "c", "d"].map((n) => ({ path: `src/${n}.ts`, added: 1, deleted: 0, binary: false }));
    const problems = await checkDiff(input({ numstat: many, record: { files: many.map((m) => m.path) } }));
    expect(problems).toEqual([expect.stringContaining("over the cap of 3")]);
    expect(await checkDiff(input({ numstat: [{ path: "src/other.ts", added: 1, deleted: 0, binary: false }] }))).toEqual([expect.stringContaining("not a file that holds")]);
    const odd = (path: string) => checkDiff(input({ numstat: [{ path, added: 1, deleted: 0, binary: false }], record: { files: [path] } }));
    expect((await odd("pnpm-lock.yaml"))[0]).toContain("lockfile");
    expect((await odd("package.json"))[0]).toContain("configuration");
    expect((await odd("vite.config.ts"))[0]).toContain("configuration");
    expect((await odd(".github/workflows/ci.yml")).join()).toContain("denied path");
    expect((await odd("packages/x/scripts/build.ts")).join()).toContain("denied path");
    expect((await odd("logo.png")).join()).toContain("not a TypeScript");
    expect(await checkDiff(input({ numstat: [] }))).toContain("the commit changes nothing");
    expect((await checkDiff(input({ numstat: [{ path: "src/util/misc.ts", added: 0, deleted: 0, binary: true }] })))[0]).toContain("binary");
  });

  it("rejects bad commits: several commits, subject, attribution, wrong author or committer", async () => {
    const commit = (extra: Partial<DiffCheckInput["commit"]>) => input({ commit: { ...input().commit, ...extra } });
    expect(await checkDiff(commit({ count: 2 }))).toEqual([expect.stringContaining("expected exactly 1")]);
    expect(await checkDiff(commit({ message: "fixed stuff" }))).toEqual([expect.stringContaining("not a Conventional Commit")]);
    expect(await checkDiff(commit({ message: "fix: a\n\nCo-Authored-By: Claude <noreply@anthropic.com>" }))).toEqual([expect.stringContaining("attribution")]);
    expect(await checkDiff(commit({ author: { name: "Bot", email: ME.email } }))).toEqual([expect.stringContaining("author Bot")]);
    expect(await checkDiff(commit({ committer: { name: ME.name, email: "x@y.z" } }))).toEqual([expect.stringContaining("committer")]);
    expect(await checkDiff(commit({ author: { name: ME.name, email: "ADA@example.com" } }))).toEqual([]);
  });

  it("rejects signature changes, new and deleted files, and signatures it cannot read", async () => {
    const edit = (text: string) => input({ readFile: async (side) => (side === "base" ? "export function f(a: number) {}\n" : text) });
    expect(await checkDiff(edit("export function f(a: string) {}\n"))).toEqual([expect.stringContaining("signatures changed")]);
    expect(await checkDiff(input({ readFile: async (side) => (side === "base" ? undefined : "x") }))).toEqual([expect.stringContaining("is new")]);
    expect(await checkDiff(input({ readFile: async (side) => (side === "base" ? "x" : undefined) }))).toEqual([expect.stringContaining("is deleted")]);
    expect(await checkDiff(edit("export function f(a: number {\n" + "x\n".repeat(400)))).toEqual([expect.stringContaining("rejected to be safe")]);
    await expect(checkDiff(input({ readFile: async () => Promise.reject(new TypeError("disk")) }))).rejects.toThrow("disk");
  });
});

describe("diff-check helpers", () => {
  it("isConfigFile", () => {
    for (const f of ["package.json", "tsconfig.build.json", ".eslintrc.cjs", "eslint.config.js", "vitest.config.ts", ".prettierrc", "Dockerfile", ".env.local", "a/b/data.yml", "babel.config.js", "x.lock"]) expect(isConfigFile(f), f).toBe(true);
    for (const f of ["src/index.ts", "src/src.ts", "src/arc.js", "lib/config.ts", "src/configure.ts"]) expect(isConfigFile(f), f).toBe(false);
  });

  it("isDeniedPath", () => {
    expect(isDeniedPath(".github/x.ts", [".github/"])).toBe(true);
    expect(isDeniedPath("pkg/.github/x.ts", [])).toBe(true);
    expect(isDeniedPath("pkg/scripts/x.ts", [])).toBe(true);
    expect(isDeniedPath("src/scripts.ts", [])).toBe(false);
  });

  it("subjectProblem", () => {
    expect(subjectProblem("fix(sonar): resolve S7773 in a.ts")).toBeUndefined();
    expect(subjectProblem("feat!: drop it")).toBeUndefined();
    for (const bad of ["no colon", ": empty type", "wip: nope", "fix(: x", "fix(): x", "fix: ", `fix: ${"x".repeat(120)}`]) expect(subjectProblem(bad), bad).toBeDefined();
  });

  it("attributionIn", () => {
    expect(attributionIn("fix: a\n\nCo-authored-by: x")).toBe("co-authored-by");
    expect(attributionIn("fix: a\n\nGenerated with Claude Code")).toBe("generated with");
    expect(attributionIn("fix: plain")).toBeUndefined();
  });
});

describe("test output", () => {
  const vitest = [
    " \u001B[31mFAIL\u001B[39m  src/a.test.ts > math > adds 12ms",
    " ❯ src/a.test.ts:3:1",
    "  × math > subtracts 4ms",
    " FAIL  src/a.test.ts > math > adds",
    " Test Files  1 failed | 2 passed (3)",
    "      Tests  2 failed | 10 passed | 1 skipped (13)",
  ].join("\n");

  it("parses failing ids from vitest, jest, mocha-ish and TAP output, once each", () => {
    expect(parseFailingTests(vitest)).toEqual(["src/a.test.ts > math > adds", "math > subtracts"]);
    expect(parseFailingTests("  ● suite › does a thing (5 ms)\n  ● Console\n  ✕ other thing (3 ms)")).toEqual(["suite › does a thing", "other thing"]);
    expect(parseFailingTests("ok 1 - fine\nnot ok 2 - broken thing\nnot ok 3")).toEqual(["broken thing"]);
    expect(parseFailingTests("✖ 3 problems\nFAIL Tests 3")).toEqual([]);
  });

  it("parses counts", () => {
    expect(parseCounts(vitest)).toEqual({ failed: 2, passed: 10, total: 13 });
    expect(parseCounts("Tests:       1 failed, 5 passed, 6 total")).toEqual({ failed: 1, passed: 5, total: 6 });
    expect(parseCounts("# tests 6\n# pass 5\n# fail 1")).toEqual({ total: 6, passed: 5, failed: 1 });
    expect(parseCounts("nothing")).toEqual({});
    expect(describeCounts({ passed: 5, failed: 1, total: 6 })).toBe("5 passed, 1 failed, 6 total");
    expect(describeCounts({})).toBe("counts not reported");
  });

  it("finds lint problems without positions and groups them under their file", () => {
    const out = ["/repo/src/a.ts", "  12:5  error  Unexpected thing  no-thing", "  30:1  warning  Meh  meh", "", "✖ 2 problems (1 error, 1 warning)"].join("\n");
    expect(lintProblems(out)).toEqual(["/repo/src/a.ts # error Unexpected thing no-thing", "/repo/src/a.ts # warning Meh meh"]);
    expect(lintProblems("src/b.ts:3:4 error bad\nsrc/b.ts:9:1 error bad")).toEqual(["src/b.ts:# error bad", "src/b.ts:# error bad"]);
  });

  describe("lint noise", () => {
    const warning = (root: string, cache: number) =>
      [
        `(node:12345) [MODULE_TYPELESS_PACKAGE_JSON] Warning: Module type of file://${root}/oxlint.config.ts?cache=${cache} is not specified and it doesn't parse as CommonJS.`,
        "Reparsing as ES module because module syntax was detected. This incurs a performance overhead.",
        `To eliminate this warning, add "type": "module" to ${root}/package.json.`,
        "(Use `node --trace-warnings ...` to show where the warning was created)",
      ].join("\n");
    const finding = (root: string, extra = "") => `${root}/src/a.ts\n  1:1  warning  Old problem  old-rule\n${extra}\n✖ 1 problem (0 errors, 1 warning)\n`;
    const baseRoot = "/Users/x/worktrees/Atharva2026_fabric.js/_baseline";
    const fixRoot = "/Users/x/worktrees/Atharva2026_fabric.js/ab12cd34";

    it("drops Node runtime warnings and their follow-up lines", () => {
      expect(lintProblems(warning(baseRoot, 1797902778584))).toEqual([]);
    });

    it("finds no new problems when nothing changed, whatever the root and the cache number", () => {
      const before = lintProblems(`${warning(baseRoot, 1797902778584)}\n${finding(baseRoot)}`, baseRoot);
      const after = lintProblems(`${warning(fixRoot, 1797902999999)}\n${finding(fixRoot)}`, fixRoot);
      expect(before).toEqual(["<root>/src/a.ts # warning Old problem old-rule"]);
      expect(newItems(before, after)).toEqual([]);
    });

    it("counts a real new warning", () => {
      const before = lintProblems(finding(baseRoot), baseRoot);
      const after = lintProblems(`${warning(fixRoot, 5)}\n${finding(fixRoot, "  9:9  warning  Fresh  new-rule")}`, fixRoot);
      expect(newItems(before, after)).toEqual(["<root>/src/a.ts # warning Fresh new-rule"]);
    });

    it("normalises an old baseline that kept the noise", () => {
      const old = [
        `(node:#) [MODULE_TYPELESS_PACKAGE_JSON] Warning: Module type of file://${baseRoot}/oxlint.config.ts?cache=1 is not specified.`,
        `To eliminate this warning, add "type": "module" to ${baseRoot}/package.json.`,
        "(Use `node --trace-warnings ...` to show where the warning was created)",
        `${baseRoot}/src/a.ts # warning Old problem old-rule`,
      ];
      expect(normalizeLintProblems(old, baseRoot)).toEqual(["<root>/src/a.ts # warning Old problem old-rule"]);
      expect(normalizeLintProblems(["<root>/x # error y"], `${baseRoot}/`)).toEqual(["<root>/x # error y"]);
    });

    it("strips cache-busters and leaves other query strings alone", () => {
      expect(normalizeLintText("a.ts?cache=123 b.ts?cache=45?cache=6 c.ts?x=1 d.ts?cache=")).toBe("a.ts b.ts c.ts?x=1 d.ts");
    });
  });

  it("newItems compares as multisets", () => {
    expect(newItems(["a", "a", "b"], ["a", "a", "a", "c"])).toEqual(["a", "c"]);
    expect(newItems([], [])).toEqual([]);
  });

  it("stripAnsi and tailOf", () => {
    expect(stripAnsi("\u001B[1mhi\u001B[0m")).toBe("hi");
    expect(tailOf("short")).toBe("short");
    const long = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
    const tail = tailOf(long, 100);
    expect(tail.startsWith("...")).toBe(true);
    expect(tail.endsWith("line 199")).toBe(true);
    expect(tail.length).toBeLessThanOrEqual(104);
  });
});

describe("commands", () => {
  it("runs a command, captures output and exit code", async () => {
    const run = createCommandRunner();
    const env = { PATH: "/usr/bin:/bin" };
    const ok = await run({ command: "echo hello; echo oops >&2; exit 3", cwd: tmpdir(), timeoutMs: 10_000, env });
    expect(ok).toMatchObject({ exitCode: 3, timedOut: false });
    expect(ok.output).toContain("hello");
    expect(ok.output).toContain("oops");
  });

  it("kills a command that outlives its timeout, children included", async () => {
    const run = createCommandRunner();
    const result = await run({ command: "sleep 30 & sleep 30", cwd: tmpdir(), timeoutMs: 200, env: { PATH: "/usr/bin:/bin" } });
    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeLessThan(5000);
  });

  it("reports a command that cannot start", async () => {
    const run = createCommandRunner();
    const result = await run({ command: "true", cwd: join(tmpdir(), "does-not-exist-nc"), timeoutMs: 1000, env: {} });
    expect(result.exitCode).not.toBe(0);
  });

  it("builds the environment: fixed PATH, shared store, no secrets", () => {
    const env = commandEnv("/store", "/p", { HOME: "/home/u", USER: "u", SONAR_TOKEN: "secret", GH_TOKEN: "secret", PATH: "/evil" });
    expect(env).toMatchObject({ HOME: "/home/u", USER: "u", PATH: "/p", CI: "true", npm_config_cache: "/store/npm", npm_config_store_dir: "/store/pnpm", COREPACK_HOME: "/store/corepack" });
    expect(JSON.stringify(env)).not.toContain("secret");
  });

  it("resolves the programs of the commands to absolute directories", () => {
    expect(programOf("  pnpm run lint ")).toBe("pnpm");
    const path = commandPath(["node --version"], {});
    expect(path.split(":")).toContain(process.execPath.slice(0, process.execPath.lastIndexOf("/")));
    expect(() => commandPath(["definitely-not-a-real-program-xyz run"], {})).toThrow(/not found/);
  });
});

describe("network helpers", () => {
  it("tells transient network text from other failures", () => {
    for (const t of ["Could not resolve host: github.com", "fatal: unable to access 'x': Failed", "HTTP 502", "connect ETIMEDOUT", "API rate limit exceeded", "The requested URL returned error: 503", "fetch failed"]) {
      expect(isTransientNetworkText(t), t).toBe(true);
    }
    for (const t of ["HTTP 404: Not Found", "authentication failed", "GraphQL: Could not resolve to a Repository", "validation failed"]) expect(isTransientNetworkText(t), t).toBe(false);
  });

  it("InfraError carries the skip reason", () => {
    const e = new InfraError("boom", "install_failed");
    expect(e).toMatchObject({ skipReason: "install_failed", name: "InfraError" });
  });
});

describe("PR body", () => {
  const group = {
    issueKeys: ["i1"],
    issues: [{ key: "i1", startLine: 10, endLine: 10, message: "Use Number.parseInt" }],
    rule: "typescript:S7773",
    files: ["src/util/misc.ts"],
    answer: { result: "fixed" as const, explanation: "used Number.parseInt", text: "Edited the file.\nRESULT: fixed — used Number.parseInt" },
    worker: { id: "primary", model: "claude-subscription" },
    diff: { files: [{ path: "src/util/misc.ts", added: 1, deleted: 1 }], lines: 2 },
  };
  const report = { command: "pnpm test", exitCode: 0, durationMs: 4200, timedOut: false, passed: 10, failed: 0, total: 10, newProblems: [], baselineFailures: 2, ok: true };

  it("lists Sonar links, the answer, results, the gate, worker and model", () => {
    const body = buildPrBody({ group, sonarBaseUrl: "https://sonarcloud.io", projectKey: "Atharva2026_x", tests: report, lint: { ...report, command: "pnpm lint", baselineFailures: 0 }, sonar: { gate: "OK", stillOpen: [], newIssues: [] }, prNumber: 7 });
    expect(body).toContain("https://sonarcloud.io/project/issues?id=Atharva2026_x&open=i1&issues=i1");
    expect(body).toContain("RESULT: fixed — used Number.parseInt");
    expect(body).toContain("`pnpm test` passed in 4.2 s, 10 passed, 0 failed, 10 total, 2 failure(s) also present on the default branch");
    expect(body).toContain("SonarQube quality gate: **OK**");
    expect(body).toContain("pullRequest=7");
    expect(body).toContain("Worker `primary`, model `claude-subscription`");
  });

  it("says the analysis is pending before the verdict, and handles missing parts", () => {
    const body = buildPrBody({ group: { ...group, issues: undefined, answer: undefined, worker: undefined, diff: undefined }, sonarBaseUrl: "https://s", projectKey: "k" });
    expect(body).toContain("analysis pending");
    expect(body).toContain("Tests: not run");
    expect(body).toContain("RESULT: fixed");
    expect(body).toContain("model `?`");
  });

  it("describes a failing command honestly", () => {
    const body = buildPrBody({ group, sonarBaseUrl: "https://s", projectKey: "k", tests: { ...report, exitCode: 1, ok: true, newProblems: [] }, lint: { ...report, exitCode: 1, timedOut: true, ok: false, newProblems: ["x"] } });
    expect(body).toContain("failed only as the default branch does");
    expect(body).toContain("timed out");
  });

  it("builds Sonar links", () => {
    expect(issueLink("https://s", "p k", "a")).toContain("id=p+k");
    expect(pullRequestLink("https://s", "p", 3)).toBe("https://s/dashboard?id=p&pullRequest=3");
  });
});

describe("BaselineStore", () => {
  const baseline: Baseline = { day: "2026-12-21", sha: "abc", installOk: true, testExit: 1, testTimedOut: false, testFailures: ["a"], lintExit: 0, lintProblems: [], recordedAt: "2026-12-21T00:00:00Z" };

  it("keeps one baseline per target and night, across a restart", () => {
    const path = join(mkdtempSync(join(tmpdir(), "nc-base-")), "baseline.json");
    const store = new BaselineStore(path);
    expect(store.get("t", "2026-12-21")).toBeUndefined();
    store.put("t", baseline);
    expect(new BaselineStore(path).get("t", "2026-12-21")).toEqual(baseline);
    expect(new BaselineStore(path).get("t", "2026-12-22")).toBeUndefined();
    expect(new BaselineStore(path).get("other", "2026-12-21")).toBeUndefined();
  });
});
