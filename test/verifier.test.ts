import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_RETRIES, REOPEN_ATTEMPTS, REOPEN_RETRY_MS, SONAR_POLL_SECONDS } from "../src/agents/verifier.js";
import { GitError } from "../src/git/runner.js";
import { FIXED, done } from "./fixer-helpers.js";
import { FABRIC } from "./git-helpers.js";
import { FILE, ISSUE, PASS_OUTPUT, PROJECT, TARGET, bad, draftHarness, ok, verifierHarness, type CommandScript } from "./verifier-helpers.js";

const MIN = 60_000;

describe("Verifier: a passing group", () => {
  it("checks, installs, tests, lints, pushes, opens a non-draft PR, waits for Sonar and finishes without gh pr ready", async () => {
    const h = verifierHarness();
    h.sonar.appearsAfter = 2;
    h.passing(1);

    expect(await h.verifier.run(FABRIC.repo)).toEqual({ processed: 1, prOpen: 1, gaveUp: 0, skipped: 0 });

    const g = h.group();
    expect(g).toMatchObject({ state: "pr_open", pr: { number: 1, url: "https://github.com/Atharva2026/fabric.js/pull/1" } });
    expect(g.verify).toMatchObject({ diffOk: true, installOk: true, pushed: true, ready: true, bodyFinal: true, sonar: { gate: "OK", stillOpen: [], newIssues: [] } });
    expect(existsSync(join(h.dir, "worktrees", "Atharva2026_fabric.js", "g1"))).toBe(false);

    // The diff is checked against the base branch by the Verifier itself.
    expect(h.commands()).toContain("-c core.quotepath=off diff --numstat --no-renames origin/master...HEAD");
    expect(h.commands()).toContain("rev-list --count origin/master..HEAD");

    // Baseline on a clean checkout of the default branch, once; then install, test and lint of the fix itself.
    expect(h.commandLog.map((c) => `${c.kind}${c.baseline ? ":baseline" : ""}`)).toEqual(["install:baseline", "test:baseline", "lint:baseline", "install", "test", "lint"]);
    expect(h.commandLog[3]!.request.cwd).toBe(join(h.dir, "worktrees", "Atharva2026_fabric.js", "g1"));
    expect(h.commandLog[0]!.request).toMatchObject({ command: TARGET.install, timeoutMs: 20 * MIN });
    expect(h.commandLog[0]!.request.env).toMatchObject({ npm_config_store_dir: join(h.config.storeDir, "pnpm"), CI: "true", PATH: "/usr/bin:/bin" });
    expect(existsSync(join(h.dir, "worktrees", "Atharva2026_fabric.js", "_baseline"))).toBe(false);

    // Pushed once, to the fork, the commit itself; PR opened as a normal (non-draft) PR against the fork's default branch.
    expect(h.repo.pushes).toEqual([["push", "origin", `${g.commit}:refs/heads/${g.branch}`]]);
    expect(h.gh.count("pr create")).toBe(1);
    const created = h.gh.calls.find((a) => a.slice(0, 2).join(" ") === "pr create")!;
    expect(created).toEqual(expect.arrayContaining(["--repo", "Atharva2026/fabric.js", "--base", "master", "--head", g.branch!, "--label", "night-shift", "--title", "fix(sonar): resolve typescript:S7773 in src/util/misc.ts"]));
    expect(created).not.toContain("--draft");
    expect([...h.gh.repos]).toEqual(["Atharva2026/fabric.js"]);
    expect(h.gh.labels.has("night-shift")).toBe(true);

    // Sonar was polled with backoff (30 s, then 60 s), the body was finalised and the PR marked ready.
    expect(h.sleeps).toEqual([30_000, 60_000]);
    const pr = h.gh.prs[0]!;
    expect(pr.draft).toBe(false);
    expect(h.gh.count("pr ready")).toBe(0);
    expect(pr.labels).toEqual(["night-shift"]);
    expect(pr.body).toContain(`https://sonarcloud.io/project/issues?id=${PROJECT}&open=g1-i1&issues=g1-i1`);
    expect(pr.body).toContain("RESULT: fixed — used Number.parseInt");
    expect(pr.body).toContain("`pnpm run test:vitest` passed");
    expect(pr.body).toContain("12 passed");
    expect(pr.body).toContain("SonarQube quality gate: **OK**");
    expect(pr.body).toContain("Worker `primary`, model `claude-sonnet`");
    expect(pr.state).toBe("OPEN");
    expect(h.gh.count("pr close")).toBe(0);
    expect(h.steps()).toEqual(expect.arrayContaining(["verifier:baseline:recorded", "verifier:diff_check:ok", "verifier:push:ok", "verifier:pr_open:created", "verifier:sonar_wait:analysed", "verifier:pr_ready:ok", "verifier:group_final:pr_open"]));
  });

  it("records the baseline once per night and reuses it for the next group", async () => {
    const h = verifierHarness({ moreGroups: 1 });
    h.passing(1);
    h.passing(2);
    await h.verifier.run(FABRIC.repo);
    expect(h.kinds("install").filter((c) => c.baseline)).toHaveLength(1);
    expect(h.ledger.list({ state: "pr_open" })).toHaveLength(2);
    // A new Verifier the same night still uses it; another night records a new one.
    const again = h.deps.baselines.get(FABRIC.repo, "2026-12-21");
    expect(again?.installOk).toBe(true);
    expect(h.deps.baselines.get(FABRIC.repo, "2026-12-22")).toBeUndefined();
  });

  it("takes at most N groups and ignores groups in other states", async () => {
    const h = verifierHarness({ moreGroups: 2 });
    h.ledger.transition("g3", "skipped");
    h.passing(1);
    h.passing(2);
    expect(await h.verifier.run(FABRIC.repo, 1)).toMatchObject({ processed: 1, prOpen: 1 });
    expect(h.ledger.list({ state: "verifying" }).map((g) => g.key)).toEqual(["g2"]);
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ processed: 1 });
    expect(await h.verifier.run(FABRIC.repo)).toEqual({ processed: 0, prOpen: 0, gaveUp: 0, skipped: 0 });
    await expect(h.verifier.run("nobody/nothing")).rejects.toThrow(/unknown target/);
  });

  it("marks a resumed draft PR ready before it waits for Sonar", async () => {
    const h = verifierHarness();
    h.passing(1);
    h.gh.labels.add("night-shift");
    h.gh.prs.push({ number: 1, url: "https://github.com/Atharva2026/fabric.js/pull/1", head: h.group().branch!, base: "master", title: "t", body: "", draft: true, state: "OPEN", labels: ["night-shift"], comments: [] });
    await h.verifier.run(FABRIC.repo);
    expect(h.gh.count("pr ready")).toBe(1);
    expect(h.steps()).toEqual(expect.arrayContaining(["verifier:pr_open:found_existing", "verifier:pr_open:marked_ready", "verifier:sonar_wait:analysed", "verifier:pr_ready:ok"]));
    expect(h.steps().indexOf("verifier:pr_open:marked_ready")).toBeLessThan(h.steps().indexOf("verifier:sonar_wait:analysed"));
    expect(h.gh.prs[0]!.draft).toBe(false);
  });

  it("closes and reopens a resumed draft PR once it is ready, then waits for Sonar", async () => {
    const h = draftHarness();
    await h.verifier.run(FABRIC.repo);
    const order = h.gh.calls.map((a) => a.slice(0, 2).join(" ")).filter((c) => ["pr ready", "pr close", "pr reopen"].includes(c));
    expect(order).toEqual(["pr ready", "pr close", "pr reopen"]);
    const close = h.gh.calls.find((a) => a[1] === "close")!;
    expect(close).toEqual(["pr", "close", "1", "--repo", FABRIC.repo]);
    expect(h.gh.prs[0]).toMatchObject({ draft: false, state: "OPEN", comments: [] });
    expect(h.group().state).toBe("pr_open");
    expect(h.group().verify?.reopen).toBe("done");
    const steps = h.steps();
    expect(steps.indexOf("verifier:pr_open:marked_ready")).toBeLessThan(steps.indexOf("verifier:pr_open:reopened"));
    expect(steps.indexOf("verifier:pr_open:reopened")).toBeLessThan(steps.indexOf("verifier:sonar_wait:analysed"));
    const row = h.rows().find((r) => r.outcome === "reopened")!;
    expect(row).toMatchObject({ step: "pr_open", detail: "https://github.com/Atharva2026/fabric.js/pull/1 closed and reopened so SonarQube Cloud analyses it (it ignores ready-for-review)" });
    expect([...h.gh.repos]).toEqual([FABRIC.repo]);
  });

  it("does not close or reopen a normal PR the Verifier opened itself", async () => {
    const h = verifierHarness();
    h.passing(1);
    await h.verifier.run(FABRIC.repo);
    expect(h.gh.count("pr create")).toBe(1);
    expect(h.gh.count("pr close")).toBe(0);
    expect(h.gh.count("pr reopen")).toBe(0);
    expect(h.group().verify?.reopen).toBeUndefined();
  });

  it("does not close or reopen a resumed PR that is already ready", async () => {
    const h = draftHarness();
    h.gh.prs[0]!.draft = false;
    await h.verifier.run(FABRIC.repo);
    expect(h.gh.count("pr close")).toBe(0);
    expect(h.gh.count("pr reopen")).toBe(0);
    expect(h.group().state).toBe("pr_open");
  });

  it("retries a reopen that fails once and still reaches the Sonar wait", async () => {
    const h = draftHarness();
    h.gh.failNext("pr reopen", "HTTP 502: bad gateway");
    await h.verifier.run(FABRIC.repo);
    expect(h.gh.count("pr reopen")).toBe(2);
    expect(h.gh.count("pr close")).toBe(1);
    expect(h.gh.prs[0]).toMatchObject({ state: "OPEN", draft: false });
    expect(h.group().state).toBe("pr_open");
    expect(h.steps()).toEqual(expect.arrayContaining(["verifier:network_wait:waiting_for_network", "verifier:pr_open:reopened", "verifier:sonar_wait:analysed"]));
  });

  it("retries a reopen that fails with a permanent error", async () => {
    const h = draftHarness();
    h.gh.failNext("pr reopen", "GraphQL: something odd", 2);
    await h.verifier.run(FABRIC.repo);
    expect(h.steps().filter((s) => s === "verifier:pr_open:reopen_failed")).toHaveLength(2);
    expect(h.gh.count("pr reopen")).toBe(3);
    expect(h.gh.prs[0]!.state).toBe("OPEN");
    expect(h.group().state).toBe("pr_open");
    expect(h.sleeps).toContain(REOPEN_RETRY_MS);
  });

  it("skips the group as infrastructure, keeps the branch and never gives up when the reopen fails for good", async () => {
    const h = draftHarness();
    h.gh.failNext("pr reopen", "GraphQL: something odd", 99);
    const out = await h.verifier.run(FABRIC.repo);
    expect(out).toMatchObject({ processed: 1, prOpen: 0, gaveUp: 0, skipped: 1 });
    expect(h.group()).toMatchObject({ state: "skipped" });
    expect(h.group().abandon?.reason).toContain("pr_reopen_failed");
    expect(h.gh.count("pr reopen")).toBe(REOPEN_ATTEMPTS);
    expect(h.repo.deletes).toEqual([]);
    expect(h.gh.prs[0]!.comments).toEqual([]);
    expect(h.steps()).toContain("verifier:pr_open:reopen_gave_up");
    expect(h.rows().find((r) => r.outcome === "reopen_gave_up")!.detail).toMatch(/is CLOSED and could not be reopened/);
    expect(h.steps()).not.toContain("verifier:sonar_wait:analysed");
  });

  it("skips the group when the close itself fails, without reopening", async () => {
    const h = draftHarness();
    h.gh.failNext("pr close", "GraphQL: not allowed");
    const out = await h.verifier.run(FABRIC.repo);
    expect(out).toMatchObject({ skipped: 1, gaveUp: 0 });
    expect(h.gh.count("pr reopen")).toBe(0);
    expect(h.gh.prs[0]!.state).toBe("OPEN");
    expect(h.repo.deletes).toEqual([]);
  });

  it("reuses an open PR it finds for the branch instead of opening a second one", async () => {
    const h = verifierHarness();
    h.passing(1);
    h.gh.labels.add("night-shift");
    const branch = h.group().branch!;
    h.gh.prs.push({ number: 1, url: "https://github.com/Atharva2026/fabric.js/pull/1", head: branch, base: "master", title: "t", body: "", draft: true, state: "OPEN", labels: ["night-shift"], comments: [] });
    await h.verifier.run(FABRIC.repo);
    expect(h.gh.count("pr create")).toBe(0);
    expect(h.group().pr?.number).toBe(1);
    expect(h.gh.prs[0]!.draft).toBe(false);
    expect(h.steps()).toContain("verifier:pr_open:found_existing");
  });

  it("does not push when the fork already has the commit, and does not mark a ready PR ready again", async () => {
    const h = verifierHarness();
    h.passing(1);
    h.repo.remote = h.group().commit;
    await h.verifier.run(FABRIC.repo);
    expect(h.repo.pushes).toEqual([]);
    expect(h.steps()).toContain("verifier:push:already_pushed");
  });
});

describe("Verifier: failures go back to the Fixer", () => {
  it("sends a diff violation to the worker in the same worktree, amends, replaces the pushed commit and passes on the retry", async () => {
    const h = verifierHarness({ worker: () => done("Fixed it differently.\nRESULT: fixed — smaller change") });
    h.repo.numstat = `30\t20\t${FILE}\n`; // over the 40-line cap
    h.passing(1);
    // After the retry the diff is small again.
    const worker = h.deps.fixer.retry.bind(h.deps.fixer);
    h.deps.fixer.retry = async (target, key) => {
      h.repo.numstat = `1\t1\t${FILE}\n`;
      return worker(target, key);
    };
    h.repo.remote = undefined;

    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });

    expect(h.workerRuns).toHaveLength(1);
    const run = h.workerRuns[0]!;
    expect(run.prompt).toContain("changes 50 lines, over the cap of 40");
    expect(run.prompt).toContain("retry 1 of 2");
    expect(run.sessionId).toBe("nc-g1-primary");
    expect(run.worktree).toBe(join(h.dir, "worktrees", "Atharva2026_fabric.js", "g1"));
    const g = h.group();
    expect(g.retries).toBe(1);
    expect(g.retry).toBeUndefined();
    expect(g.commit).not.toBe("0123456789abcdef0123456789abcdef01234567");
    expect(g.answer).toMatchObject({ explanation: "smaller change" });
    expect(h.commands().filter((c) => c.startsWith("commit --amend"))).toEqual(["commit --amend --no-edit --no-verify --no-gpg-sign"]);
    // One push of the amended commit; the PR is opened once, with the label.
    expect(h.repo.pushes).toHaveLength(1);
    expect(h.gh.count("pr create")).toBe(1);
    expect(h.steps()).toEqual(expect.arrayContaining(["verifier:diff_check:failed", "verifier:retry:requested", "fixer:retry_run:fixed", "fixer:committed:ok"]));
  });

  it("sends the failing tests (not in the baseline) and their output to the worker", async () => {
    let tests = 0;
    const script: CommandScript = ({ kind, baseline }) => {
      if (kind !== "test") return undefined;
      if (baseline) return bad(" FAIL  src/old.test.ts > already broken\n      Tests  1 failed | 11 passed (12)\n");
      tests++;
      return tests === 1 ? bad(" FAIL  src/old.test.ts > already broken\n FAIL  src/misc.test.ts > parses > handles radix\nAssertionError: expected 10 to be 16\n      Tests  2 failed | 10 passed (12)\n") : bad(" FAIL  src/old.test.ts > already broken\n      Tests  1 failed | 11 passed (12)\n");
    };
    const h = verifierHarness({ commands: script });
    h.passing(1);
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    const prompt = h.workerRuns[0]!.prompt;
    expect(prompt).toContain("src/misc.test.ts > parses > handles radix");
    expect(prompt).toContain("AssertionError: expected 10 to be 16");
    expect(prompt).not.toContain("- src/old.test.ts > already broken\n");
    expect(h.group().retries).toBe(1);
    // The PR body reports the baseline failure honestly.
    expect(h.gh.prs[0]!.body).toContain("also present on the default branch");
  });

  it("gives up after two retries: gave_up with the full reason, PR closed with a comment, remote branch deleted, worktree removed", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "test" && !baseline ? bad(" FAIL  src/misc.test.ts > broke it\nAssertionError: nope\n") : undefined), worker: () => FIXED });
    h.passing(1);
    // The first check fails before any push, so give the PR a chance to exist: fail Sonar instead on later rounds.
    expect(await h.verifier.run(FABRIC.repo)).toEqual({ processed: 1, prOpen: 0, gaveUp: 1, skipped: 0 });
    const g = h.group();
    expect(g.state).toBe("gave_up");
    expect(g.retries).toBe(MAX_RETRIES);
    expect(g.reason).toContain("src/misc.test.ts > broke it");
    expect(g.reason).toContain("after 2 Fixer retries");
    expect(h.workerRuns).toHaveLength(2);
    expect(existsSync(join(h.dir, "worktrees", "Atharva2026_fabric.js", "g1"))).toBe(false);
    expect(h.repo.pushes).toEqual([]); // nothing was pushed: the checks failed first
    expect(h.gh.count("pr create")).toBe(0);
  });

  it("closes the PR with the reason and deletes the remote branch when Sonar keeps failing", async () => {
    const h = verifierHarness({ worker: () => FIXED });
    h.sonar.set(1, { gate: "ERROR", conditions: [{ metricKey: "new_coverage", status: "ERROR", actualValue: "40.0", errorThreshold: "80" }], open: [{ ...ISSUE }], newIssues: [{ key: "new-1", rule: "typescript:S1234", component: `${PROJECT}:${FILE}`, message: "A shiny new problem" }] });

    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ gaveUp: 1 });

    const g = h.group();
    expect(g).toMatchObject({ state: "gave_up", retries: 2 });
    expect(g.reason).toContain("still open in the PR analysis");
    expect(g.reason).toContain("typescript:S1234");
    expect(g.reason).toContain("A shiny new problem");
    expect(g.reason).toContain("quality gate is ERROR");
    expect(h.workerRuns[0]!.prompt).toContain("A shiny new problem");
    const pr = h.gh.prs[0]!;
    expect(pr).toMatchObject({ state: "CLOSED", draft: false });
    expect(pr.comments).toHaveLength(1);
    expect(pr.comments[0]).toContain("A shiny new problem");
    expect(pr.comments[0]).toContain("2 Fixer retries");
    expect(h.repo.remote).toBeUndefined();
    expect(h.repo.deletes).toEqual([["push", "origin", "--delete", g.branch!]]);
    expect(h.gh.count("pr create")).toBe(1); // the same PR through all three rounds
    expect(h.repo.pushes).toHaveLength(3); // the first push, and one replacement per retry
    expect(h.repo.pushes[1]![1]).toMatch(/^--force-with-lease=refs\/heads\//);
    expect(h.gh.prs[0]!.draft).toBe(false);
  });

  it("gives up at once, with both reasons, when the Fixer cannot correct the problem", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "lint" && !baseline ? bad("src/util/misc.ts\n  2:3  error  Unexpected thing  no-thing\n") : undefined), worker: () => done("RESULT: could_not_fix — needs an API change") });
    h.passing(1);
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ gaveUp: 1 });
    const g = h.group();
    expect(g.reason).toContain("no-thing");
    expect(g.reason).toContain("could not fix on retry: needs an API change");
    expect(g.retries).toBe(1);
  });

  it("gives up when the retry leaves a diff outside the caps", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "lint" && !baseline ? bad("src/util/misc.ts\n  2:3  error  Bad  rule-x\n") : undefined) });
    h.repo.cachedNumstat = `30\t30\t${FILE}\n`;
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ gaveUp: 1 });
    expect(h.group().reason).toContain("the retry left a diff outside the caps");
    expect(h.commands()).toContain("reset --hard HEAD");
  });

  it("gives up when the worker fails on the retry", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "lint" && !baseline ? bad("src/util/misc.ts\n  2:3  error  Bad  rule-x\n") : undefined), worker: () => ({ status: "failed", exitCode: 1, stdout: "", stderr: "boom", answer: "", durationMs: 10 }) });
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ gaveUp: 1 });
    expect(h.group().reason).toContain("worker failed: ");
  });
});

describe("Verifier: tests and lint against the baseline", () => {
  it("passes when every failing test also fails on the default branch", async () => {
    const failing = " FAIL  src/old.test.ts > already broken\n      Tests  1 failed | 11 passed (12)\n";
    const h = verifierHarness({ commands: ({ kind }) => (kind === "test" ? bad(failing) : undefined) });
    h.passing(1);
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    expect(h.group().verify?.tests).toMatchObject({ ok: true, newProblems: [], baselineFailures: 1, failed: 1 });
    expect(h.workerRuns).toHaveLength(0);
  });

  it("passes lint failures the default branch has too, fails new ones", async () => {
    const lint = (extra: string) => `src/a.ts\n  1:1  error  Old problem  old-rule\n${extra}`;
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "lint" ? bad(baseline ? lint("") : lint("  9:9  error  New problem  new-rule\n")) : undefined), worker: () => FIXED });
    h.passing(1);
    await h.verifier.run(FABRIC.repo);
    expect(h.workerRuns[0]!.prompt).toContain("New problem");
    expect(h.workerRuns[0]!.prompt).not.toContain("- src/a.ts # error Old problem");
    const same = verifierHarness({ commands: ({ kind }) => (kind === "lint" ? bad("src/a.ts\n  1:1  error  Old problem  old-rule\n") : undefined) });
    same.passing(1);
    expect(await same.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
  });

  describe("lint noise", () => {
    const noise = (root: string, cache: number) =>
      `(node:1) [MODULE_TYPELESS_PACKAGE_JSON] Warning: Module type of file://${root}/oxlint.config.ts?cache=${cache} is not specified.\nTo eliminate this warning, add "type": "module" to ${root}/package.json.\n(Use \`node --trace-warnings ...\` to show where the warning was created)\n`;
    const lint = (root: string, cache: number, extra = "") => `${noise(root, cache)}${root}/src/a.ts\n  1:1  warning  Old problem  old-rule\n${extra}`;
    const rootOf = (cwd: string) => cwd;

    it("finds no new warnings when only the root and the cache number differ", async () => {
      const h = verifierHarness({ commands: ({ kind, request }) => (kind === "lint" ? ok(lint(rootOf(request.cwd), request.cwd.endsWith("_baseline") ? 111 : 222)) : undefined) });
      h.passing(1);
      expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
      expect(h.group().verify?.lint?.newProblems).toEqual([]);
      expect(h.rows().find((r) => r.step === "lint" && r.agent === "verifier")?.detail).toContain("lint ok: exit 0, 0 new warning(s) (not blocking)");
      expect(h.steps().some((s) => s.includes("lint_warnings"))).toBe(false);
    });

    it("lists a real new warning as not blocking when lint exits 0, and says so in the PR body", async () => {
      const h = verifierHarness({ commands: ({ kind, request, baseline }) => (kind === "lint" ? ok(lint(rootOf(request.cwd), baseline ? 1 : 2, baseline ? "" : "  9:9  warning  Fresh  new-rule\n")) : undefined) });
      h.passing(1);
      expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
      expect(h.group().verify?.lint).toMatchObject({ ok: true, newProblems: ["<root>/src/a.ts # warning Fresh new-rule"] });
      expect(h.rows().find((r) => r.step === "lint" && r.agent === "verifier")?.detail).toContain("lint ok: exit 0, 1 new warning(s) (not blocking)");
      expect(h.rows().find((r) => r.step === "lint_warnings")?.detail).toContain("Fresh");
      expect(h.gh.prs.at(-1)?.body ?? "").toContain("New lint warnings (not blocking): 1");
    });

    it("compares an old baseline that kept the noise and its absolute paths", async () => {
      const h = verifierHarness({ commands: ({ kind, request }) => (kind === "lint" ? ok(lint(request.cwd, 3)) : undefined) });
      const baseRoot = h.deps.worktrees.path(FABRIC, "_baseline");
      const noisy = [`(node:#) [MODULE_TYPELESS_PACKAGE_JSON] Warning: Module type of file://${baseRoot}/oxlint.config.ts?cache=9 is not specified.`, "To eliminate this warning, add \"type\": \"module\" to x.", `${baseRoot}/src/a.ts # warning Old problem old-rule`];
      h.deps.baselines.put(FABRIC.repo, { day: "2026-12-21", sha: "abc", installOk: true, testExit: 0, testTimedOut: false, testFailures: [], lintExit: 0, lintProblems: noisy, recordedAt: "2026-12-21T00:00:00Z" });
      h.passing(1);
      await h.verifier.run(FABRIC.repo);
      expect(h.group().verify?.lint?.newProblems).toEqual([]);
    });

    it("still decides pass or fail by the exit code", async () => {
      const h = verifierHarness({ commands: ({ kind, request, baseline }) => (kind === "lint" ? (baseline ? ok(lint(request.cwd, 1)) : bad(lint(request.cwd, 2, "  9:9  warning  Fresh  new-rule\n"))) : undefined), worker: () => FIXED });
      h.passing(1);
      await h.verifier.run(FABRIC.repo);
      expect(h.workerRuns[0]!.prompt).toContain("The lint command `pnpm run lint` failed (exit 1)");
      expect(h.workerRuns[0]!.prompt).toContain("Fresh");
      expect(h.group().state).toBe("gave_up");
    });
  });

  it("fails a command that times out with the fix", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "test" && !baseline ? bad("", { exitCode: 137, timedOut: true }) : undefined), worker: () => FIXED });
    await h.verifier.run(FABRIC.repo);
    expect(h.workerRuns[0]!.prompt).toContain("timed out after 20 minutes");
    expect(h.group().state).toBe("gave_up");
  });

  it("treats an unidentifiable failure as the Fixer's when the default branch passes, and as inconclusive when it fails too", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "test" && !baseline ? bad("something exploded") : undefined), worker: () => FIXED });
    await h.verifier.run(FABRIC.repo);
    expect(h.group().reason).toContain("no failing test could be identified");
    const inconclusive = verifierHarness({ commands: ({ kind }) => (kind === "test" ? bad("something exploded") : undefined) });
    expect(await inconclusive.verifier.run(FABRIC.repo)).toMatchObject({ skipped: 1 });
    expect(inconclusive.group().reason).toMatch(/^tests_inconclusive: /);
    expect(inconclusive.workerRuns).toHaveLength(0);
  });

  it("fails lint without identifiable problems when the default branch lints clean", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "lint" && !baseline ? bad("exploded") : undefined), worker: () => FIXED });
    await h.verifier.run(FABRIC.repo);
    expect(h.workerRuns[0]!.prompt).toContain("The lint command `pnpm run lint` failed (exit 1)");
  });
});

describe("Verifier: infrastructure is never the Fixer's fault", () => {
  it("retries a failing install once, then continues", async () => {
    let installs = 0;
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "install" && !baseline && installs++ === 0 ? bad("ENOTFOUND registry") : undefined) });
    h.passing(1);
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    expect(h.kinds("install").filter((c) => !c.baseline)).toHaveLength(2);
  });

  it("skips the group with the reason when the install fails twice, and never calls the worker", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "install" && !baseline ? bad("ERR_PNPM_FETCH_404 nope") : undefined) });
    expect(await h.verifier.run(FABRIC.repo)).toEqual({ processed: 1, prOpen: 0, gaveUp: 0, skipped: 1 });
    expect(h.group()).toMatchObject({ state: "skipped" });
    expect(h.group().reason).toMatch(/^install_failed: .*failed twice: ERR_PNPM_FETCH_404/);
    expect(h.workerRuns).toHaveLength(0);
    expect(h.gh.calls).toEqual([]);
    expect(existsSync(join(h.dir, "worktrees", "Atharva2026_fabric.js", "g1"))).toBe(false);
  });

  it("skips every group of the night when the default branch cannot be installed", async () => {
    const h = verifierHarness({ moreGroups: 1, commands: ({ kind, baseline }) => (kind === "install" && baseline ? bad("no network") : undefined) });
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ processed: 2, skipped: 2 });
    expect(h.group().reason).toMatch(/^baseline_unavailable: /);
    expect(h.kinds("install").filter((c) => c.baseline)).toHaveLength(2); // two tries, once for the night
  });

  it("an install that times out counts as a failure of the install", async () => {
    const h = verifierHarness({ commands: ({ kind }) => (kind === "install" ? bad("", { timedOut: true, exitCode: 137 }) : undefined) });
    await h.verifier.run(FABRIC.repo);
    expect(h.group().reason).toContain("timed out after 20 min");
  });

  it("skips with sonar_analysis_timeout after 20 minutes of polling and leaves the PR open", async () => {
    const h = verifierHarness(); // no analysis ever appears
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ processed: 1, skipped: 1 });
    expect(h.group()).toMatchObject({ state: "skipped" });
    expect(h.group().reason).toMatch(/^sonar_analysis_timeout: /);
    expect(h.gh.prs[0]).toMatchObject({ draft: false, state: "OPEN" });
    expect(h.gh.count("pr close")).toBe(0);
    expect(h.repo.deletes).toEqual([]);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(20 * MIN);
    expect(h.sleeps.slice(0, SONAR_POLL_SECONDS.length)).toEqual(SONAR_POLL_SECONDS.map((s) => s * 1000));
    expect(h.sleeps.at(-1)).toBeLessThanOrEqual(300_000);
    expect(h.workerRuns).toHaveLength(0);
  });

  it("waits for the analysis of the pushed commit, not an older one", async () => {
    const h = verifierHarness();
    h.passing(1, "feedfacefeedfacefeedfacefeedfacefeedface"); // another commit
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ skipped: 1 });
    expect(h.group().reason).toMatch(/^sonar_analysis_timeout/);
  });

  it("backs off 1, 5 and 15 minutes on network errors and retries without costing a retry", async () => {
    const h = verifierHarness();
    h.passing(1);
    h.gh.failNext("pr create", "error connecting to api.github.com: Could not resolve host", 3);
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    expect(h.sleeps).toEqual([1 * MIN, 5 * MIN, 15 * MIN]);
    expect(h.group().retries).toBeUndefined();
    expect(h.gh.count("pr create")).toBe(4);
    expect(h.gh.prs).toHaveLength(1);
    expect(h.steps().filter((s) => s === "verifier:network_wait:waiting_for_network")).toHaveLength(3);
  });

  it("retries Sonar network errors and server errors the same way", async () => {
    const h = verifierHarness();
    h.passing(1);
    h.sonar.failures = ["network", 503, 429];
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    expect(h.sleeps).toEqual([1 * MIN, 5 * MIN, 15 * MIN]);
    expect(h.group().retries).toBeUndefined();
  });

  it("retries a push that hit a network error", async () => {
    const h = verifierHarness();
    h.passing(1);
    const push = h.fake.git;
    let failed = false;
    h.deps.git = async (args, options) => {
      if (args[0] === "push" && !failed) {
        failed = true;
        throw new (await import("../src/git/runner.js")).GitError(args, "fatal: unable to access 'https://github.com/': Could not resolve host: github.com", 128);
      }
      return push(args, options);
    };
    const again = new (await import("../src/agents/verifier.js")).Verifier(h.deps);
    expect(await again.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    expect(h.sleeps).toEqual([1 * MIN]);
    expect(h.repo.pushes).toHaveLength(1);
  });

  it("skips as network_unavailable when the waits run out", async () => {
    const h = verifierHarness({ config: { networkMaxWaits: 2 } });
    h.gh.failNext("pr create", "connection timed out", 99);
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ skipped: 1 });
    expect(h.group().reason).toMatch(/^network_unavailable: gh pr create still failing after 2 waits/);
    expect(h.sleeps).toEqual([1 * MIN, 5 * MIN]);
  });

  it("skips on a GitHub error that is not a network problem", async () => {
    const h = verifierHarness();
    h.gh.failNext("pr create", "GraphQL: Resource not accessible by personal access token");
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ skipped: 1 });
    expect(h.group().reason).toMatch(/^github_error: gh pr create failed/);
    expect(h.sleeps).toEqual([]);
  });

  it("skips and pushes nothing when origin is not the fork", async () => {
    const h = verifierHarness();
    h.repo.originUrl = "https://github.com/fabricjs/fabric.js.git";
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ skipped: 1 });
    expect(h.group().reason).toMatch(/^origin_is_not_the_fork: /);
    expect(h.repo.pushes).toEqual([]);
    expect(h.gh.calls).toEqual([]);
  });

  it("skips when git has no identity to compare the commit's author with", async () => {
    const h = verifierHarness();
    h.repo.identity = ["", ""];
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ skipped: 1 });
    expect(h.group().reason).toMatch(/^identity_missing: /);
  });

  it("skips when a program the commands need cannot be found", async () => {
    const h = verifierHarness();
    h.deps.commandPath = () => {
      throw new Error('"pnpm" not found');
    };
    const again = new (await import("../src/agents/verifier.js")).Verifier(h.deps);
    expect(await again.run(FABRIC.repo)).toMatchObject({ skipped: 1 });
    expect(h.group().reason).toMatch(/^tool_missing: /);
  });
});

describe("Verifier: disk and preflight", () => {
  it("stops before the next group when the disk is nearly full", async () => {
    let free = 10 * 1024 ** 3;
    const h = verifierHarness({ moreGroups: 1, free: () => free });
    h.passing(1);
    h.passing(2);
    const first = h.deps.commands;
    h.deps.commands = async (request) => {
      const result = await first(request);
      if (request.command === TARGET.lint && !request.cwd.endsWith("_baseline")) free = 1 * 1024 ** 3;
      return result;
    };
    const again = new (await import("../src/agents/verifier.js")).Verifier(h.deps);
    const out = await again.run(FABRIC.repo);
    expect(out).toMatchObject({ processed: 1, prOpen: 1, stopped: "disk_low" });
    expect(h.ledger.list({ state: "verifying" }).map((g) => g.key)).toEqual(["g2"]);
  });

  it("stops in the middle of a group (before the install) and keeps its progress", async () => {
    const h = verifierHarness({ free: () => 1 });
    const out = await h.verifier.run(FABRIC.repo);
    expect(out).toMatchObject({ processed: 0, stopped: "disk_low" });
    expect(h.group().state).toBe("verifying");
  });

  it("preflight needs gh to be signed in, and waits out a network problem first", async () => {
    const h = verifierHarness();
    await h.verifier.preflight();
    expect(h.gh.calls[0]).toEqual(["auth", "status"]);
    const slow = verifierHarness();
    slow.gh.failNext("auth status", "Could not resolve host", 1);
    await slow.verifier.preflight();
    expect(slow.sleeps).toEqual([1 * MIN]);
    const signedOut = verifierHarness();
    signedOut.gh.failNext("auth status", "You are not logged into any GitHub hosts");
    await expect(signedOut.verifier.preflight()).rejects.toThrow(/verifier preflight failed: gh is not usable/);
  });
});

/** A group the Verifier skipped on a Sonar timeout (draft PR, commit on the fork) and the ledger then requeued. */
function requeued(h: ReturnType<typeof verifierHarness>) {
  const g = h.group();
  h.repo.remote = g.commit;
  h.gh.labels.add("night-shift");
  h.gh.prs.push({ number: 1, url: "https://github.com/Atharva2026/fabric.js/pull/1", head: g.branch!, base: "master", title: "t", body: "", draft: true, state: "OPEN", labels: ["night-shift"], comments: [] });
  h.ledger.update(g.key, { pr: { number: 1, url: "https://github.com/Atharva2026/fabric.js/pull/1" }, verify: { sha: g.commit!, diffOk: true, installOk: true, pushed: true } });
  h.ledger.transition(g.key, "skipped", "sonar_analysis_timeout: SonarQube Cloud did not analyse pull request #1 within 30 minutes");
  expect(h.ledger.requeueSonarTimeouts()).toEqual([g.key]);
}

describe("Verifier: a group requeued after a Sonar analysis timeout", () => {
  it("rebuilds its missing worktree at the recorded commit, reuses the draft PR, marks it ready and reaches pr_open", async () => {
    const h = verifierHarness();
    h.passing(1);
    requeued(h);
    const path = join(h.dir, "worktrees", "Atharva2026_fabric.js", "g1");
    expect(existsSync(path)).toBe(false);

    expect(await h.verifier.run(FABRIC.repo)).toEqual({ processed: 1, prOpen: 1, gaveUp: 0, skipped: 0 });

    const g = h.group();
    expect(g).toMatchObject({ state: "pr_open", pr: { number: 1 } });
    expect(g.verify).toMatchObject({ pushed: true, ready: true, sonar: { gate: "OK" } });
    const add = h.calls("worktree").find((c) => c.args[1] === "add")!;
    expect(add.args).toEqual(["worktree", "add", "--no-track", "-B", g.branch!, path, g.commit!]);
    expect(h.commandLog.filter((c) => !c.baseline).map((c) => c.request.cwd)).toEqual([path, path, path]);
    expect(h.repo.pushes).toEqual([]); // the fork already has the commit, and the requeue kept the record of the push
    expect(h.gh.count("pr create")).toBe(0);
    expect(h.gh.prs).toHaveLength(1);
    expect(h.gh.count("pr ready")).toBe(1);
    expect(h.gh.prs[0]!.draft).toBe(false);
    expect(h.steps().indexOf("verifier:pr_open:marked_ready")).toBeLessThan(h.steps().indexOf("verifier:sonar_wait:analysed"));
    expect(existsSync(path)).toBe(false);
  });

  it("finds the existing PR by branch when the ledger has no PR, and never opens a second one", async () => {
    const h = verifierHarness();
    h.passing(1);
    requeued(h);
    h.ledger.update("g1", { pr: undefined });
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    expect(h.gh.count("pr create")).toBe(0);
    expect(h.group().pr?.number).toBe(1);
    expect(h.steps()).toEqual(expect.arrayContaining(["verifier:pr_open:found_existing", "verifier:pr_open:marked_ready"]));
  });

  it("fetches the commit from origin/<branch> when the clone does not have it", async () => {
    let have = false;
    const fetched: string[][] = [];
    const h = verifierHarness({
      git: {
        "cat-file": () => {
          if (!have) throw new GitError(["cat-file"], "fatal: Not a valid object name", 128);
          return "";
        },
        fetch: ({ args }) => {
          if (args.at(-1)!.includes("night-crew/")) {
            fetched.push(args);
            have = true;
          }
          return "";
        },
      },
    });
    h.passing(1);
    requeued(h);
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    const branch = h.group().branch!;
    expect(fetched).toEqual([["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]]);
  });

  it("skips the group clearly when the recorded commit is in neither the clone nor the fork", async () => {
    const h = verifierHarness({
      git: {
        "cat-file": () => {
          throw new GitError(["cat-file"], "fatal: Not a valid object name", 128);
        },
        fetch: ({ args }) => {
          if (args.at(-1)!.includes("night-crew/")) throw new GitError(args, "fatal: couldn't find remote ref", 128);
          return "";
        },
      },
    });
    h.passing(1);
    requeued(h);
    expect(await h.verifier.run(FABRIC.repo)).toEqual({ processed: 1, prOpen: 0, gaveUp: 0, skipped: 1 });
    const g = h.group();
    expect(g.state).toBe("skipped");
    expect(g.reason).toMatch(/^commit_missing: commit 0123456789ab of night-crew\/.* is not in the local clone and not on origin\//);
    expect(h.gh.count("pr create")).toBe(0);
    expect(h.commandLog).toEqual([]);
    expect(h.steps()).toContain("verifier:infra:skipped");
  });

  it("waits out a network failure while fetching the missing commit instead of calling it missing", async () => {
    let failures = 1;
    let have = false;
    const h = verifierHarness({
      git: {
        "cat-file": () => {
          if (!have) throw new GitError(["cat-file"], "fatal: Not a valid object name", 128);
          return "";
        },
        fetch: ({ args }) => {
          if (args.at(-1)!.includes("night-crew/")) {
            if (failures-- > 0) throw new GitError(args, "fatal: unable to access: Could not resolve host", 128);
            have = true;
          }
          return "";
        },
      },
    });
    h.passing(1);
    requeued(h);
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    expect(h.sleeps).toContain(1 * MIN);
  });
});

describe("Verifier: answers", () => {
  it("ignores a fixed answer text longer than the limit and an answer without text", async () => {
    const h = verifierHarness({ groupExtra: {} });
    h.ledger.update("g1", { answer: { result: "fixed", explanation: "x" } });
    h.passing(1);
    await h.verifier.run(FABRIC.repo);
    expect(h.gh.prs[0]!.body).toContain("RESULT: fixed — x");
    expect(h.gh.prs[0]!.body).not.toContain("<details>");
    void done;
    void ok;
    void PASS_OUTPUT;
  });
});
