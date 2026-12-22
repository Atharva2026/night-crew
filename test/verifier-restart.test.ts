import { describe, expect, it } from "vitest";
import { FIXED } from "./fixer-helpers.js";
import { FABRIC } from "./git-helpers.js";
import { CrashError, draftHarness, ISSUE, FILE, PROJECT, verifierHarness, type VerifierHarness, type VerifierHarnessOptions } from "./verifier-helpers.js";

/**
 * Kill/restart: the process dies at a step boundary (a fake throws `CrashError` at an armed point), a fresh
 * Verifier starts on the same ledger, disk and remote state, and must finish without repeating a finished step.
 */
async function crashAndRestart(point: string, phase: "before" | "after", nth: number, options: VerifierHarnessOptions = {}) {
  const first = verifierHarness(options);
  first.passing(1);
  first.crash.arm(point, phase, nth);
  await expect(first.verifier.run(FABRIC.repo)).rejects.toBeInstanceOf(CrashError);
  const second = verifierHarness({ ...options, restartOf: first });
  const out = await second.verifier.run(FABRIC.repo);
  return { first, second, out };
}

type Harness = ReturnType<typeof verifierHarness>;
const counts = (h: Harness) => ({
  installs: h.kinds("install").filter((c) => !c.baseline).length,
  tests: h.kinds("test").filter((c) => !c.baseline).length,
  lints: h.kinds("lint").filter((c) => !c.baseline).length,
  baselineInstalls: h.kinds("install").filter((c) => c.baseline).length,
  baselineTests: h.kinds("test").filter((c) => c.baseline).length,
  pushes: h.repo.pushes.length,
  creates: h.gh.count("pr create"),
  ready: h.gh.count("pr ready"),
});

describe("Verifier: a kill at each step of a passing group", () => {
  const baseline = { installs: 1, tests: 1, lints: 1, baselineInstalls: 1, baselineTests: 1, pushes: 1, creates: 1, ready: 0 };

  // [name, point, phase, nth, what a restart must not repeat (the expected totals)]
  const cases: [string, string, "before" | "after", number, Partial<typeof baseline>][] = [
    ["the diff check is done", "log:verifier:diff_check", "before", 1, {}],
    ["the baseline install is done", "install", "after", 1, { baselineInstalls: 2 }],
    ["the baseline test run is done", "test", "after", 1, { baselineInstalls: 2, baselineTests: 2 }],
    ["the baseline is recorded", "log:verifier:baseline", "before", 1, { baselineInstalls: 1 }],
    ["the install is done", "install", "after", 2, { installs: 2 }],
    ["the tests ran", "test", "after", 2, { tests: 2 }],
    ["the lint ran", "lint", "after", 2, { lints: 2 }],
    ["the push is about to happen", "push", "before", 1, {}],
    ["the push happened but was not saved", "push", "after", 1, {}],
    ["the label was created", "label create", "after", 1, {}],
    ["the PR was created but not saved", "pr create", "after", 1, {}],
    ["the PR is saved, before Sonar is asked", "log:verifier:pr_open", "before", 1, {}],
    ["Sonar answered", "log:verifier:sonar_wait", "before", 1, {}],
    ["the verdict is known", "log:verifier:sonar_verdict", "before", 1, {}],
    ["the body was finalised", "pr edit", "after", 1, {}],
    ["the PR was checked for being ready but not saved", "pr view", "after", 1, {}],
    ["the PR is ready, before the group is finished", "log:verifier:pr_ready", "before", 1, {}],
  ];

  it.each(cases)("restarts after a kill when %s", async (_name, point, phase, nth, expected) => {
    const { second, out } = await crashAndRestart(point, phase, nth);
    expect(out).toMatchObject({ prOpen: 1, gaveUp: 0, skipped: 0 });
    expect(second.group()).toMatchObject({ state: "pr_open", pr: { number: 1 } });
    expect(second.group().retries).toBeUndefined();
    expect(second.gh.prs).toHaveLength(1);
    expect(second.gh.prs[0]).toMatchObject({ draft: false, state: "OPEN" });
    expect(second.repo.deletes).toEqual([]);
    const want = { ...baseline, ...expected };
    // Every effect that is not saved before the kill may run once more; nothing else does.
    expect(counts(second)).toEqual(want);
  });

  it("a kill after the PR became ready and the group was finished leaves nothing to redo", async () => {
    const { first, second, out } = await crashAndRestart("log:verifier:group_final", "before", 1);
    expect(first.group().state).toBe("pr_open");
    expect(out.processed).toBe(0);
    expect(counts(second)).toEqual(baseline);
    expect(second.group().state).toBe("pr_open");
  });

  it("never opens a second PR or pushes twice when killed at every network step in a row", async () => {
    let h = verifierHarness();
    h.passing(1);
    const points: [string, "before" | "after", number][] = [["push", "after", 1], ["pr create", "after", 1], ["log:verifier:sonar_wait", "before", 1], ["pr edit", "after", 1], ["pr view", "after", 1]];
    for (const [point, phase, nth] of points) {
      h.crash.arm(point, phase, nth);
      await expect(h.verifier.run(FABRIC.repo)).rejects.toBeInstanceOf(CrashError);
      h = verifierHarness({ restartOf: h });
    }
    await h.verifier.run(FABRIC.repo);
    expect(h.group().state).toBe("pr_open");
    expect(counts(h)).toMatchObject({ pushes: 1, creates: 1, ready: 0 });
  });

  it("marks a saved PR that is still a draft ready before the Sonar wait when it resumes", async () => {
    const first = verifierHarness();
    first.passing(1);
    first.crash.arm("log:verifier:pr_open", "before", 1);
    await expect(first.verifier.run(FABRIC.repo)).rejects.toBeInstanceOf(CrashError);
    first.gh.prs[0]!.draft = true; // opened by older code
    const second = verifierHarness({ restartOf: first });
    expect(await second.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    expect(second.gh.count("pr ready")).toBe(1);
    expect(second.gh.prs[0]!.draft).toBe(false);
    expect(second.steps().indexOf("verifier:pr_open:marked_ready")).toBeLessThan(second.steps().indexOf("verifier:sonar_wait:analysed"));
  });
});

describe("Verifier: a kill around the close and reopen of a draft PR", () => {
  it("finishes a reopen interrupted after the close, without closing again", async () => {
    const first = draftHarness();
    first.crash.arm("pr reopen", "before", 1);
    await expect(first.verifier.run(FABRIC.repo)).rejects.toBeInstanceOf(CrashError);
    expect(first.gh.prs[0]!.state).toBe("CLOSED");
    const second = verifierHarness({ restartOf: first });
    expect(await second.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1, skipped: 0 });
    expect(second.gh.count("pr close")).toBe(1);
    expect(second.gh.count("pr reopen")).toBe(2); // the killed call and the finishing one
    expect(second.gh.prs[0]).toMatchObject({ state: "OPEN", draft: false });
    expect(second.group()).toMatchObject({ state: "pr_open", pr: { number: 1 } });
  });

  it("does not close and reopen again after a restart once the reopen is saved", async () => {
    const first = draftHarness();
    first.crash.arm("log:verifier:sonar_wait", "before", 1);
    await expect(first.verifier.run(FABRIC.repo)).rejects.toBeInstanceOf(CrashError);
    expect(first.group().verify?.reopen).toBe("done");
    const second = verifierHarness({ restartOf: first });
    expect(await second.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    expect(second.gh.count("pr close")).toBe(1);
    expect(second.gh.count("pr reopen")).toBe(1);
    expect(second.gh.count("pr ready")).toBe(1);
  });

  it("does not repeat the reopen when the analysis already exists after a restart", async () => {
    const first = draftHarness();
    first.crash.arm("log:verifier:sonar_verdict", "before", 1);
    await expect(first.verifier.run(FABRIC.repo)).rejects.toBeInstanceOf(CrashError);
    // Even if the PR looked like a draft again, a group whose progress says the reopen is done is left alone.
    first.gh.prs[0]!.draft = true;
    const second = verifierHarness({ restartOf: first });
    await second.verifier.run(FABRIC.repo);
    expect(second.gh.count("pr close")).toBe(1);
    expect(second.gh.count("pr reopen")).toBe(1);
  });
});

describe("Verifier: a kill during a retry", () => {
  /** Sonar fails the first analysis and passes after the Fixer's retry (the worker swaps the analysis). */
  function retrying(extra: Partial<VerifierHarnessOptions> = {}) {
    let current: VerifierHarness | undefined;
    const options: VerifierHarnessOptions = {
      worker: () => {
        current!.passing(1);
        return FIXED;
      },
      ...extra,
    };
    const make = (restartOf?: VerifierHarness) => {
      current = verifierHarness({ ...options, ...(restartOf ? { restartOf } : {}) });
      return current;
    };
    const h = make();
    h.sonar.set(1, { gate: "OK", open: [], newIssues: [{ key: "n1", rule: "typescript:S1", component: `${PROJECT}:${FILE}`, message: "New problem" }] });
    return { h, make };
  }

  type Expected = { workerRuns: number; amends: number; pushes: number };
  const cases: [string, string, "before" | "after", Expected, number][] = [
    ["the retry is recorded", "log:verifier:retry", "before", { workerRuns: 1, amends: 1, pushes: 2 }, 1],
    ["the worker's answer is saved, before the commit", "commit", "before", { workerRuns: 1, amends: 1, pushes: 2 }, 1],
    ["the commit was amended but not saved", "commit", "after", { workerRuns: 1, amends: 2, pushes: 2 }, 1],
    ["the amended commit was pushed but not saved", "push", "after", { workerRuns: 1, amends: 1, pushes: 2 }, 2],
    ["the worker finished but nothing was saved", "log:fixer:tirion_run", "before", { workerRuns: 2, amends: 1, pushes: 2 }, 1],
  ];

  it.each(cases)("restarts after a kill when %s", async (_name, point, phase, expected, nth) => {
    const { h, make } = retrying();
    h.crash.arm(point, phase, nth);
    await expect(h.verifier.run(FABRIC.repo)).rejects.toBeInstanceOf(CrashError);
    const second = make(h);
    const out = await second.verifier.run(FABRIC.repo);
    expect(out).toMatchObject({ prOpen: 1 });
    expect(second.group()).toMatchObject({ state: "pr_open", retries: 1 }); // the retry was counted once, not twice
    expect(second.workerRuns).toHaveLength(expected.workerRuns);
    expect(second.repo.amends).toBe(expected.amends);
    expect(second.repo.pushes).toHaveLength(expected.pushes);
    expect(second.gh.count("pr create")).toBe(1);
    expect(second.repo.deletes).toEqual([]);
  });
});

describe("Verifier: a kill while giving up", () => {
  it("a kill after the group became gave_up leaves nothing to redo", async () => {
    const h = verifierHarness({ worker: () => FIXED });
    h.sonar.set(1, { gate: "ERROR", open: [{ ...ISSUE }], newIssues: [] });
    h.crash.arm("log:verifier:group_final", "before", 1);
    await expect(h.verifier.run(FABRIC.repo)).rejects.toBeInstanceOf(CrashError);
    expect(h.group().state).toBe("gave_up");
    const second = verifierHarness({ restartOf: h, worker: () => FIXED });
    expect(await second.verifier.run(FABRIC.repo)).toMatchObject({ processed: 0 });
    expect(second.gh.prs[0]!.comments).toHaveLength(1);
    expect(second.repo.deletes).toHaveLength(1);
  });

  function failing() {
    const make = (restartOf?: VerifierHarness) => {
      const h = verifierHarness({ worker: () => FIXED, ...(restartOf ? { restartOf } : {}) });
      h.sonar.set(1, { gate: "ERROR", open: [{ ...ISSUE }], newIssues: [] });
      return h;
    };
    return { h: make(), make };
  }

  it.each([
    ["the PR is about to be closed", "pr close", "before"],
    ["the PR was closed but not saved", "pr close", "after"],
    ["the branch is about to be deleted", "log:verifier:pr_closed", "before"],
    ["the branch was deleted but not saved", "push --delete", "after"],
  ] as const)("restarts after a kill when %s", async (_name, point, phase) => {
    const { h, make } = failing();
    h.crash.arm(point, phase, 1);
    await expect(h.verifier.run(FABRIC.repo)).rejects.toBeInstanceOf(CrashError);
    expect(h.group().state).toBe("verifying");
    expect(h.group().abandon).toMatchObject({ state: "gave_up" });
    const second = make(h);
    expect(await second.verifier.run(FABRIC.repo)).toMatchObject({ gaveUp: 1 });
    expect(second.group()).toMatchObject({ state: "gave_up", retries: 2 });
    expect(second.gh.prs[0]).toMatchObject({ state: "CLOSED" });
    expect(second.gh.prs[0]!.comments).toHaveLength(1);
    expect(second.repo.deletes).toHaveLength(1);
    expect(second.repo.remote).toBeUndefined();
    expect(second.workerRuns).toHaveLength(2);
    expect(second.gh.prs).toHaveLength(1);
  });
});
