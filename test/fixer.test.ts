import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FIXER_TOOL_NAME, IdentityMissingError, PreflightError, createFixerTool, parseNumstat } from "../src/agents/fixer.js";
import { FABRIC, SHA } from "./git-helpers.js";
import { FALLBACK, FIXED, LIMITED, done, failed, harness } from "./fixer-helpers.js";

const STATS = "tirion: completed in 3.2s · 1,200 input / 340 output tokens · $0.0123\n";

describe("parseNumstat", () => {
  it("reads added, deleted and path, and flags binary files", () => {
    expect(parseNumstat("3\t1\ta.ts\n-\t-\timg.png\n\n")).toEqual([
      { path: "a.ts", added: 3, deleted: 1, binary: false },
      { path: "img.png", added: 0, deleted: 0, binary: true },
    ]);
  });
});

describe("Fixer: a fixed group", () => {
  it("commits within the caps, moves to verifying and records branch, sha, diff, explanation, worker and cost", async () => {
    const h = harness({ script: () => ({ ...FIXED, stderr: STATS }) });
    expect(await h.fixer.run(FABRIC.repo)).toEqual({ processed: 1, verifying: 1, rejected: 0, gaveUp: 0 });

    const g = h.group();
    expect(g).toMatchObject({
      state: "verifying",
      step: "committed",
      commit: SHA,
      branch: expect.stringMatching(/^night-crew\/s7773\/src-util-misc-ts-g1$/),
      diff: { files: [{ path: "src/util/misc.ts", added: 1, deleted: 1 }], lines: 2 },
      answer: { result: "fixed", explanation: "used Number.parseInt" },
      worker: { id: "primary", model: "claude-sonnet" },
      usage: { tokensIn: 1200, tokensOut: 340, cost: 0.0123 },
    });
    expect(existsSync(join(h.dir, "worktrees", "Atharva2026_fabric.js", "g1"))).toBe(true); // the Verifier needs it

    const commit = h.fake.calls.find((c) => c.args[0] === "commit")!;
    expect(commit.args).toEqual(["commit", "--no-verify", "--no-gpg-sign", "-m", "fix(sonar): resolve typescript:S7773 in src/util/misc.ts"]);
    expect(commit.args.join(" ")).not.toMatch(/trailer|Co-authored|Signed-off/i);
    expect(commit.args).not.toContain("--author");
    expect(commit.env).toBeUndefined(); // no identity is injected: git uses the configured one
    expect(h.commands()).toContain("add -A");
    expect(h.commands()).toContain("-c core.quotepath=off diff --cached --numstat --no-renames");
  });

  it("sends the worker the issues, the rule name and the caps, and cleans the worktree first", async () => {
    const h = harness({ script: () => FIXED });
    await h.fixer.run(FABRIC.repo);
    const run = h.runs[0]!;
    expect(run.spec.id).toBe("primary");
    expect(run.key).toBe("g1");
    expect(run.worktree).toBe(join(h.dir, "worktrees", "Atharva2026_fabric.js", "g1"));
    expect(run.prompt).toContain("typescript:S7773 — Prefer Number static properties");
    expect(run.prompt).toContain("src/util/misc.ts:10-12 — Use Number.parseInt instead of the global (issue g1-i1)");
    expect(run.prompt).toContain("at most 40 lines in at most 3 files");
    const cmds = h.commands();
    expect(cmds.indexOf("reset --hard HEAD")).toBeGreaterThan(cmds.indexOf("worktree add --no-track -B night-crew/s7773/src-util-misc-ts-g1 " + run.worktree + " origin/master"));
    expect(cmds.indexOf("clean -fd")).toBeGreaterThan(cmds.indexOf("reset --hard HEAD"));
  });

  it("logs every step with agent, target, issues, outcome, worker, model, tokens and cost", async () => {
    const h = harness({ script: () => ({ ...FIXED, stderr: STATS }) });
    await h.fixer.run(FABRIC.repo);
    const rows = h.rows().filter((r) => r.agent === "fixer");
    expect(rows.map((r) => `${r.step}:${r.outcome}`)).toEqual([
      "checkout_clone:ok",
      "checkout_fetch:ok",
      "worktree_ready:created",
      "tirion_run:ok",
      "tirion_done:fixed",
      "diff_check:ok",
      "committed:ok",
    ]);
    expect(rows.find((r) => r.step === "tirion_run")).toMatchObject({
      target: FABRIC.repo,
      issueKeys: ["g1-i1"],
      worker: "primary",
      model: "claude-sonnet",
      tokensIn: 1200,
      tokensOut: 340,
      cost: 0.0123,
      durationMs: 1200,
    });
    expect(rows.find((r) => r.step === "committed")).toMatchObject({ worker: "primary", model: "claude-sonnet" });
  });
});

describe("Fixer: git identity", () => {
  it.each([
    ["user.name", { config: ({ args }: { args: string[] }) => (args[1] === "user.name" ? "\n" : "me@example.com\n") }],
    ["user.email", { config: ({ args }: { args: string[] }) => (args[1] === "user.email" ? "" : "Me\n") }],
  ])("fails loudly and changes nothing when %s is empty", async (key, gitOverrides) => {
    const h = harness({ script: () => FIXED, gitOverrides });
    const error = await h.fixer.run(FABRIC.repo).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IdentityMissingError);
    expect((error as Error).message).toMatch(new RegExp(`^identity_missing: git ${key.replace(".", "\\.")} not configured`));
    expect(h.group()).toMatchObject({ state: "queued" });
    expect(h.group().step).toBeUndefined();
    expect(h.runs).toHaveLength(0);
    expect(h.commands().some((c) => c.startsWith("commit"))).toBe(false);
    expect(h.rows().find((r) => r.step === "identity_missing")).toMatchObject({ agent: "fixer", outcome: "error", target: FABRIC.repo });
  });

  it("treats a failing `git config` (unset key) as missing", async () => {
    const h = harness({
      script: () => FIXED,
      gitOverrides: {
        config: () => {
          throw new Error("git config user.name failed (1)");
        },
      },
    });
    await expect(h.fixer.run(FABRIC.repo)).rejects.toBeInstanceOf(IdentityMissingError);
    expect(h.group()).toMatchObject({ state: "queued" });
  });
});

describe("Fixer: groups that do not become a commit", () => {
  it("gives up when the worker says could_not_fix, and removes the worktree", async () => {
    const h = harness({ script: () => done("Looked.\nRESULT: could_not_fix — needs a public API change") });
    expect(await h.fixer.run(FABRIC.repo)).toMatchObject({ processed: 1, gaveUp: 1 });
    expect(h.group()).toMatchObject({ state: "gave_up", reason: "could not fix: needs a public API change" });
    expect(existsSync(join(h.dir, "worktrees", "Atharva2026_fabric.js", "g1"))).toBe(false);
    expect(h.commands()).toContain("worktree prune");
    expect(h.commands().some((c) => c.startsWith("commit"))).toBe(false);
  });

  it.each([
    ["too many lines", "30\t11\tsrc/util/misc.ts\n", /changed 41 lines, over the cap of 40/],
    ["a file the group does not own", "1\t1\tsrc/other.ts\n", /without the group's issues: src\/other\.ts/],
    ["nothing changed", "", /changed nothing/],
    ["a binary file", "-\t-\tsrc/util/misc.ts\n", /binary change in src\/util\/misc\.ts/],
  ])("rejects a fix with %s", async (_name, numstat, reason) => {
    const h = harness({ script: () => FIXED, numstat });
    expect(await h.fixer.run(FABRIC.repo)).toMatchObject({ processed: 1, rejected: 1 });
    expect(h.group().state).toBe("rejected");
    expect(h.group().reason).toMatch(reason);
    expect(h.commands().some((c) => c.startsWith("commit"))).toBe(false);
    expect(existsSync(join(h.dir, "worktrees", "Atharva2026_fabric.js", "g1"))).toBe(false);
    expect(h.rows().find((r) => r.step === "diff_check")).toMatchObject({ outcome: "rejected" });
  });

  it("rejects a fix that touches more files than the cap, even when the group owns them", async () => {
    const files = ["a.ts", "b.ts", "c.ts", "d.ts"];
    const h = harness({
      script: () => FIXED,
      groupExtra: { files },
      numstat: files.map((f) => `1\t1\t${f}`).join("\n"),
    });
    await h.fixer.run(FABRIC.repo);
    expect(h.group().reason).toMatch(/changed 4 files, over the cap of 3/);
  });

  it("accepts a fix at exactly the caps and names extra files in the commit message", async () => {
    const files = ["a.ts", "b.ts", "c.ts"];
    const h = harness({ script: () => FIXED, groupExtra: { files }, numstat: "20\t0\ta.ts\n10\t5\tb.ts\n5\t0\tc.ts\n" });
    await h.fixer.run(FABRIC.repo);
    expect(h.group()).toMatchObject({ state: "verifying", diff: { lines: 40 } });
    expect(h.fake.calls.find((c) => c.args[0] === "commit")!.args.at(-1)).toBe("fix(sonar): resolve typescript:S7773 in a.ts and 2 more");
  });

  it.each([
    ["no RESULT line", done("All done, trust me."), /no RESULT line/],
    ["a long answer that only mentions a rate limit", done(`${"The code rate limit handler was changed. ".repeat(20)}`), /no RESULT line/],
    ["a worker error", failed("error: unknown flag --wat"), /unknown flag --wat/],
    ["a timeout", failed("", { status: "timed_out", durationMs: 900_000 }), /timed out after 900s \(limit 15 min\)/],
    ["a cancel", failed("", { status: "cancelled", durationMs: 5_000 }), /was cancelled/],
  ])("gives up after %s: three runs in total, no waiting, the raw error in the ledger", async (_name, outcome, reason) => {
    const h = harness({ script: () => outcome });
    expect(await h.fixer.run(FABRIC.repo)).toMatchObject({ gaveUp: 1 });
    expect(h.group().state).toBe("gave_up");
    expect(h.group().reason).toMatch(reason);
    expect(h.group().reason).toMatch(/^worker failed: .* after 3 attempts$/);
    expect(h.group().lastError).toContain(`status=${outcome.status}`);
    expect(h.runs).toHaveLength(3);
    expect(h.sleeps).toEqual([]);
  });

  const MOCHA_ANSWER = [
    "- **`npx mocha test/unit-tests/expression/transform`** exits 1 with `ENOTFOUND registry.npmjs.org`. `mocha` is not installed",
    "(`node_modules/.bin/mocha` is absent), so `npx` tries to download it and this sandbox cannot reach the registry.",
  ].join("\n");

  it.each([
    ["a short clean answer", done(MOCHA_ANSWER.slice(0, 120))],
    ["a long clean answer", done(MOCHA_ANSWER)],
    ["a failed run whose stdout and answer quote it", failed("", { stdout: MOCHA_ANSWER, answer: MOCHA_ANSWER })],
  ])("does not take %s that only quotes ENOTFOUND from npx mocha for a lost model connection", async (_name, outcome) => {
    const h = harness({ fallback: false, script: () => outcome });
    expect(await h.fixer.run(FABRIC.repo)).toMatchObject({ gaveUp: 1 });
    expect(h.rows().filter((r) => r.outcome === "waiting_for_model")).toHaveLength(0);
    expect(h.runs).toHaveLength(3);
    expect(h.sleeps).toEqual([]);
  });

  it("still treats ENOTFOUND in the worker's own stderr as a lost connection", async () => {
    const h = harness({ fallback: false, script: (_c, n) => (n === 0 ? failed("getaddrinfo ENOTFOUND api.anthropic.com") : FIXED) });
    await h.fixer.run(FABRIC.repo);
    expect(h.rows().filter((r) => r.outcome === "waiting_for_model")).toHaveLength(1);
    expect(h.group().state).toBe("verifying");
  });

  it("keeps the raw error of the last failed run in the ledger", async () => {
    const h = harness({ script: () => failed("error: unknown flag --wat", { stdout: "usage: tirion ..." }) });
    await h.fixer.run(FABRIC.repo);
    expect(h.group().lastError).toBe("status=failed exit=1\nerror: unknown flag --wat\nusage: tirion ...");
    expect(h.rows().filter((r) => r.step === "tirion_run" && r.outcome === "failed").map((r) => r.detail)).toEqual([
      expect.stringContaining("(attempt 1 of 3)"),
      expect.stringContaining("(attempt 2 of 3)"),
      expect.stringContaining("(attempt 3 of 3)"),
    ]);
  });

  it("succeeds when a later run of a non-transient failure answers, and never calls it could_not_fix", async () => {
    const h = harness({ script: (_c, n) => (n < 2 ? done("no result here") : FIXED) });
    await h.fixer.run(FABRIC.repo);
    expect(h.group()).toMatchObject({ state: "verifying", attempts: 2 });
    expect(h.runs).toHaveLength(3);
  });

  it("counts a runner that throws as a failed run, so a group never runs the worker more than three times", async () => {
    const first = harness({
      script: (_c, n) => {
        if (n === 1) throw new Error("killed");
        return done("no result here");
      },
      sleep: async () => undefined,
    });
    await first.fixer.run(FABRIC.repo);
    expect(first.runs).toHaveLength(3);
    expect(first.group()).toMatchObject({ state: "gave_up" });
  });

  it("does not treat a real could_not_fix as a worker failure", async () => {
    const h = harness({ script: () => done("RESULT: could_not_fix — needs a design decision") });
    await h.fixer.run(FABRIC.repo);
    expect(h.group()).toMatchObject({ state: "gave_up", reason: "could not fix: needs a design decision" });
    expect(h.group().attempts).toBeUndefined();
    expect(h.runs).toHaveLength(1);
  });

  it("treats a runner that throws as a permanent failure unless the message is transient", async () => {
    const h = harness({
      script: (_call, n) => {
        if (n === 0) throw new Error("socket hang up");
        throw new Error("spawn tirion ENOENT");
      },
    });
    await h.fixer.run(FABRIC.repo);
    expect(h.group()).toMatchObject({ state: "gave_up", reason: expect.stringContaining("spawn tirion ENOENT") });
    expect(h.sleeps).toEqual([60_000]);
  });
});

describe("Fixer: transient failures and backoff", () => {
  it("waits 1, 5, 15, then every 30 minutes, never counts the failure against the group, and retries the same step", async () => {
    const h = harness({ fallback: false, script: (_c, n) => (n < 6 ? LIMITED : FIXED) });
    await h.fixer.run(FABRIC.repo);
    expect(h.sleeps).toEqual([1, 5, 15, 30, 30, 30].map((m) => m * 60_000));
    expect(h.group()).toMatchObject({ state: "verifying" });
    expect(h.runs).toHaveLength(7);
    const waiting = h.rows().filter((r) => r.outcome === "waiting_for_model");
    expect(waiting).toHaveLength(6);
    expect(waiting[0]).toMatchObject({ step: "tirion_run", worker: "primary", detail: expect.stringContaining("retry in 1 min") });
    expect(waiting[5]!.detail).toContain("retry in 30 min");
    expect(h.state.get()).toMatchObject({ consecutiveTransient: 0, backoffIndex: 0 });
    expect(h.state.get().nextAttemptAt).toBeUndefined();
  });

  it.each([
    ["usage limit", "Claude AI usage limit reached|1766300000"],
    ["rate limit", "API Error: 429 rate_limit_error"],
    ["overloaded", "overloaded_error: Overloaded"],
  ])("recognises %s as transient", async (_name, text) => {
    const h = harness({ fallback: false, script: (_c, n) => (n === 0 ? failed(text) : FIXED) });
    await h.fixer.run(FABRIC.repo);
    expect(h.group().state).toBe("verifying");
    expect(h.sleeps).toEqual([60_000]);
  });

  it("treats a clean exit with a short 'stopped before it answered' answer as transient", async () => {
    const h = harness({ fallback: false, script: (_c, n) => (n === 0 ? done("Claude Code stopped before it answered") : FIXED) });
    await h.fixer.run(FABRIC.repo);
    expect(h.group().state).toBe("verifying");
    expect(h.sleeps).toEqual([60_000]);
  });

  it("keeps waiting after a restart: the saved wake-up time is honoured and nothing needs a human", async () => {
    const first = harness({
      fallback: false,
      script: () => LIMITED,
      sleep: async () => {
        throw new Error("killed during the wait");
      },
    });
    await expect(first.fixer.run(FABRIC.repo)).rejects.toThrow("killed during the wait");
    expect(first.group()).toMatchObject({ state: "fixing", step: "worktree_ready" });
    const savedWake = first.state.get().nextAttemptAt!;
    expect(savedWake - first.clock()).toBe(60_000);

    const second = harness({ restartOf: first, fallback: false, script: () => FIXED });
    second.advance(20_000); // 20 s of the minute passed while the process was down
    expect(second.state.get().nextAttemptAt).toBe(savedWake);
    await second.fixer.run(FABRIC.repo);
    expect(second.sleeps).toEqual([40_000]);
    expect(second.group().state).toBe("verifying");
  });
});

describe("Fixer: transient failure texts and quota resets", () => {
  it.each([
    "error: This Claude plan is unavailable. Check the session's provider and try again.",
    "Claude Code stopped before it answered",
    "quota exhausted; resets in 2h 25m (2026-12-21 12:50)",
    "usage limit reached",
    "rate limit exceeded",
    "provider stream failed",
    "overloaded",
  ])("never counts %j against the group, logs waiting_for_model and backs off 1 minute", async (text) => {
    const h = harness({ fallback: false, script: (_c, n) => (n < 2 ? failed(text) : FIXED) });
    await h.fixer.run(FABRIC.repo);
    expect(h.group()).toMatchObject({ state: "verifying" });
    expect(h.group().attempts).toBeUndefined();
    expect(h.rows().filter((r) => r.outcome === "waiting_for_model")).toHaveLength(2);
    expect(h.runs).toHaveLength(3);
    expect(h.sleeps[0]).toBeGreaterThan(0);
  });

  it("waits until the announced quota reset plus two minutes instead of the generic backoff", async () => {
    const h = harness({ fallback: false, script: (_c, n) => (n === 0 ? failed("quota exhausted; resets in 2h 25m (2026-12-21 12:50)") : FIXED) });
    const now = h.clock();
    const resetAt = new Date(2026, 11, 21, 12, 50).getTime();
    await h.fixer.run(FABRIC.repo);
    // the harness clock is UTC midnight; whatever the zone, the wait is capped at six hours and never negative
    const expected = Math.min(Math.max(resetAt + 120_000 - now, 0), 6 * 3_600_000);
    expect(h.sleeps).toEqual([expected]);
    expect(h.rows().find((r) => r.outcome === "waiting_for_model")!.detail).toContain("quota reset plus 2 min");
    expect(h.state.get().backoffIndex).toBe(0);
    expect(h.group().state).toBe("verifying");
  });

  it("caps a quota wait at six hours", async () => {
    const h = harness({ fallback: false, script: (_c, n) => (n === 0 ? failed("quota exhausted; resets in 48h (2099-01-01 00:00)") : FIXED) });
    await h.fixer.run(FABRIC.repo);
    expect(h.sleeps).toEqual([6 * 3_600_000]);
  });

  it("a quota failure still triggers the Ollama fallback after two in a row", async () => {
    const h = harness({ script: (call) => (call.spec.id === "primary" ? failed("quota exhausted; resets in 1h") : done("RESULT: fixed — local")) });
    await h.fixer.run(FABRIC.repo);
    expect(h.group()).toMatchObject({ state: "verifying", worker: { id: "fallback" } });
    expect(h.rows().some((r) => r.outcome === "switched_to_fallback")).toBe(true);
  });
});

describe("Fixer: preflight", () => {
  const OK = done("OK");

  it("runs the tiny prompt through the runner, logs it and changes nothing in the ledger", async () => {
    const h = harness({ script: () => OK });
    await h.fixer.preflight();
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]).toMatchObject({ key: "preflight", timeoutMs: 120_000, spec: { id: "primary" } });
    expect(h.runs[0]!.prompt).toContain("Reply with the single word OK");
    expect(h.rows().find((r) => r.step === "preflight")).toMatchObject({ outcome: "ok", worker: "primary" });
    expect(h.group()).toMatchObject({ state: "queued" });
    expect(h.commands()).toEqual([]);
  });

  it("logs preflight_failed with the raw error and falls back to Ollama when the primary cannot answer", async () => {
    const h = harness({ script: (call) => (call.spec.id === "primary" ? failed("error: unknown flag --wat") : OK) });
    await h.fixer.preflight();
    const failedRow = h.rows().find((r) => r.outcome === "preflight_failed")!;
    expect(failedRow).toMatchObject({ step: "preflight", worker: "primary" });
    expect(failedRow.detail).toContain("unknown flag --wat");
    expect(h.state.get().active).toBe("fallback");
    expect(h.rows().find((r) => r.outcome === "switched_to_fallback")).toBeDefined();
    expect(h.group().state).toBe("queued");
  });

  it("throws when both workers fail, with both raw errors, and leaves the ledger alone", async () => {
    const h = harness({ script: (call) => failed(`error: ${call.spec.id} is broken`) });
    await expect(h.fixer.preflight()).rejects.toThrow(/primary[\s\S]*primary is broken[\s\S]*fallback[\s\S]*fallback is broken/);
    expect(h.rows().filter((r) => r.outcome === "preflight_failed")).toHaveLength(2);
    expect(h.group()).toMatchObject({ state: "queued" });
    expect(h.state.get().active).toBe("primary");
  });

  it("throws when the primary fails and there is no fallback or Ollama is down", async () => {
    const none = harness({ fallback: false, script: () => failed("error: nope") });
    await expect(none.fixer.preflight()).rejects.toThrow(/nope/);
    expect(none.runs).toHaveLength(1);
    const down = harness({ ollama: () => false, script: () => failed("error: nope") });
    await expect(down.fixer.preflight()).rejects.toThrow(/nope/);
    expect(down.runs).toHaveLength(1);
  });

  it("waits and backs off on a transient failure instead of exiting", async () => {
    const h = harness({ fallback: false, script: (_c, n) => (n < 2 ? failed("This Claude plan is unavailable") : OK) });
    await h.fixer.preflight();
    expect(h.sleeps).toEqual([60_000, 5 * 60_000]);
    expect(h.runs).toHaveLength(3);
    expect(h.rows().filter((r) => r.outcome === "waiting_for_model")).toHaveLength(2);
    expect(h.state.get()).toMatchObject({ consecutiveTransient: 0, backoffIndex: 0 });
  });

  it("waits for a quota reset in the preflight", async () => {
    const h = harness({ fallback: false, script: (_c, n) => (n === 0 ? failed("quota exhausted; resets in 1h") : OK) });
    await h.fixer.preflight();
    expect(h.sleeps).toEqual([62 * 60_000]);
  });

  it("switches to the fallback after repeated transient failures", async () => {
    const h = harness({ script: (call) => (call.spec.id === "primary" ? LIMITED : OK) });
    await h.fixer.preflight();
    expect(h.state.get().active).toBe("fallback");
    expect(h.runs.map((r) => r.spec.id)).toEqual(["primary", "primary", "fallback"]);
  });

  it("counts a runner that throws, an empty answer and an error message as no answer", async () => {
    for (const script of [
      () => {
        throw new Error("spawn tirion ENOENT");
      },
      () => done(""),
    ]) {
      const h = harness({ fallback: false, script });
      await expect(h.fixer.preflight()).rejects.toThrow(PreflightError);
    }
  });

  it("tries the primary on the fallback side too: when only the fallback is active and fails, the primary is tried", async () => {
    const first = harness({ script: () => OK });
    first.state.update({ active: "fallback", switchedAt: first.clock(), lastProbeAt: first.clock() });
    const h = harness({ restartOf: first, script: (call) => (call.spec.id === "fallback" ? failed("error: model missing") : OK) });
    await h.fixer.preflight();
    expect(h.state.get().active).toBe("primary");
    expect(h.rows().find((r) => r.outcome === "switched_to_primary")).toBeDefined();
  });
});

describe("Fixer: the Ollama fallback", () => {
  it("switches to the fallback after two transient failures in a row, with the reason, and records who made the fix", async () => {
    const h = harness({ script: (call) => (call.spec.id === "primary" ? LIMITED : done("RESULT: fixed — by the local model")) });
    await h.fixer.run(FABRIC.repo);

    expect(h.runs.map((r) => r.spec.id)).toEqual(["primary", "primary", "fallback"]);
    expect(h.sleeps).toEqual([60_000]); // one backoff, then the switch needs no wait
    expect(h.group()).toMatchObject({ state: "verifying", worker: { id: "fallback", model: "gemma4:12b" } });
    const rows = h.rows();
    const sw = rows.find((r) => r.outcome === "switched_to_fallback")!;
    expect(sw).toMatchObject({ step: "worker_switch", worker: "fallback", model: "gemma4:12b" });
    expect(sw.detail).toMatch(/2 transient failure\(s\) in a row on the primary \(.*provider stream failed/);
    expect(rows.find((r) => r.step === "committed")).toMatchObject({ worker: "fallback", model: "gemma4:12b" });
    expect(h.state.get()).toMatchObject({ active: "fallback", switchReason: expect.stringContaining("provider stream failed") });
  });

  it("does not switch while Ollama is unreachable: it keeps waiting on the primary", async () => {
    const h = harness({ ollama: () => false, script: (_c, n) => (n < 4 ? LIMITED : FIXED) });
    await h.fixer.run(FABRIC.repo);
    expect(h.runs.every((r) => r.spec.id === "primary")).toBe(true);
    expect(h.sleeps).toEqual([1, 5, 15, 30].map((m) => m * 60_000));
    expect(h.rows().some((r) => r.outcome === "switched_to_fallback")).toBe(false);
  });

  it("switches as soon as Ollama comes up while the primary keeps failing", async () => {
    let up = false;
    const h = harness({
      ollama: () => up,
      script: (call, n) => {
        if (n === 1) up = true;
        return call.spec.id === "primary" ? LIMITED : FIXED;
      },
    });
    await h.fixer.run(FABRIC.repo);
    expect(h.runs.map((r) => r.spec.id)).toEqual(["primary", "primary", "fallback"]);
  });

  it("probes the primary every 30 minutes while on the fallback and switches back when it answers", async () => {
    const h = harness({
      script: (call) => {
        if (call.key === "probe") return done("OK");
        return call.spec.id === "primary" ? FIXED : FIXED;
      },
    });
    const at = h.clock();
    h.state.update({ active: "fallback", switchedAt: at, lastProbeAt: at, consecutiveTransient: 0 });

    h.advance(10 * 60_000); // not due yet
    await h.fixer.run(FABRIC.repo);
    expect(h.runs.map((r) => `${r.spec.id}:${r.key}`)).toEqual(["fallback:g1"]);
    expect(h.group().worker?.id).toBe("fallback");

    h.ledger.enqueue({ key: "g2", target: FABRIC.repo, rule: "typescript:S7773", files: ["src/util/misc.ts"], issueKeys: ["g2-i1"], lines: 1 });
    h.advance(25 * 60_000); // 35 min since the switch: due
    await h.fixer.run(FABRIC.repo);
    expect(h.runs.map((r) => `${r.spec.id}:${r.key}`)).toEqual(["fallback:g1", "primary:probe", "primary:g2"]);
    expect(h.runs[1]!.timeoutMs).toBe(5 * 60_000);
    expect(h.ledger.get("g2")?.worker?.id).toBe("primary");
    expect(h.state.get().active).toBe("primary");
    const rows = h.rows();
    expect(rows.find((r) => r.step === "worker_probe")).toMatchObject({ outcome: "answered", worker: "primary" });
    expect(rows.find((r) => r.outcome === "switched_to_primary")).toMatchObject({ step: "worker_switch" });
  });

  it("stays on the fallback when the probe is still rate limited, and probes again 30 minutes later", async () => {
    const h = harness({ script: (call) => (call.key === "probe" ? LIMITED : FIXED) });
    const at = h.clock();
    h.state.update({ active: "fallback", switchedAt: at, lastProbeAt: at });
    h.advance(31 * 60_000);
    await h.fixer.run(FABRIC.repo);
    expect(h.runs.map((r) => `${r.spec.id}:${r.key}`)).toEqual(["primary:probe", "fallback:g1"]);
    expect(h.state.get().active).toBe("fallback");
    expect(h.rows().find((r) => r.step === "worker_probe")).toMatchObject({ outcome: "still_limited" });
    expect(h.state.get().lastProbeAt).toBe(h.clock());
  });

  it("counts a probe that throws as still limited", async () => {
    const h = harness({
      script: (call) => {
        if (call.key === "probe") throw new Error("spawn failed");
        return FIXED;
      },
    });
    h.state.update({ active: "fallback", switchedAt: 0, lastProbeAt: 0 });
    await h.fixer.run(FABRIC.repo);
    expect(h.rows().find((r) => r.step === "worker_probe")).toMatchObject({ outcome: "still_limited" });
  });

  it("goes back to the primary at once when Ollama is down while the fallback is active", async () => {
    const h = harness({ ollama: () => false, script: () => FIXED });
    h.state.update({ active: "fallback", switchedAt: h.clock(), lastProbeAt: h.clock() });
    await h.fixer.run(FABRIC.repo);
    expect(h.runs.map((r) => r.spec.id)).toEqual(["primary"]);
    expect(h.rows().find((r) => r.outcome === "switched_to_primary")!.detail).toMatch(/not available/);
  });

  it("goes back to the primary and waits when the fallback itself fails transiently and Ollama is gone", async () => {
    let up = true;
    const h = harness({
      ollama: () => up,
      script: (call) => {
        if (call.spec.id === "fallback") {
          up = false;
          return failed("connection reset");
        }
        return FIXED;
      },
    });
    h.state.update({ active: "fallback", switchedAt: h.clock(), lastProbeAt: h.clock() });
    await h.fixer.run(FABRIC.repo);
    expect(h.runs.map((r) => r.spec.id)).toEqual(["fallback", "primary"]);
    expect(h.sleeps).toEqual([60_000]);
    expect(h.rows().find((r) => r.outcome === "switched_to_primary")!.detail).toMatch(/Ollama is not reachable/);
  });

  it("falls back to the primary when the config no longer has a fallback", async () => {
    const h = harness({ fallback: false, script: () => FIXED });
    h.state.update({ active: "fallback", switchedAt: 0, lastProbeAt: 0 });
    await h.fixer.run(FABRIC.repo);
    expect(h.runs.map((r) => r.spec.id)).toEqual(["primary"]);
  });

  it("keeps the same caps on the fallback", async () => {
    const h = harness({ numstat: "50\t0\tsrc/util/misc.ts\n", script: () => FIXED });
    h.state.update({ active: "fallback", switchedAt: h.clock(), lastProbeAt: h.clock() });
    await h.fixer.run(FABRIC.repo);
    expect(h.runs[0]!.spec).toBe(FALLBACK);
    expect(h.group()).toMatchObject({ state: "rejected", reason: expect.stringContaining("over the cap of 40") });
  });
});

describe("Fixer: checkpoints and resume", () => {
  it("resumes at tirion_done after a kill and never runs the worker again", async () => {
    const first = harness({
      script: () => FIXED,
      gitOverrides: {
        commit: () => {
          throw new Error("killed before the commit");
        },
      },
    });
    await expect(first.fixer.run(FABRIC.repo)).rejects.toThrow("killed before the commit");
    expect(first.group()).toMatchObject({ state: "fixing", step: "tirion_done", answer: { result: "fixed" }, worker: { id: "primary" } });
    expect(first.runs).toHaveLength(1);

    const second = harness({
      restartOf: first,
      script: () => {
        throw new Error("the worker must not run again");
      },
    });
    expect(await second.fixer.run(FABRIC.repo)).toMatchObject({ processed: 1, verifying: 1 });
    expect(second.runs).toHaveLength(0);
    expect(second.group()).toMatchObject({ state: "verifying", step: "committed", commit: SHA });
  });

  it("resumes at committed: no worker, no second commit", async () => {
    const first = harness({
      script: () => FIXED,
      gitOverrides: {
        "rev-parse": ({ cwd }) => {
          if (cwd?.includes("worktrees")) throw new Error("killed after the commit");
          return `${SHA}\n`;
        },
      },
    });
    await expect(first.fixer.run(FABRIC.repo)).rejects.toThrow("killed after the commit");
    first.ledger.update("g1", { step: "committed", commit: SHA });

    const second = harness({ restartOf: first, script: () => failed("must not run") });
    await second.fixer.run(FABRIC.repo);
    expect(second.runs).toHaveLength(0);
    expect(second.commands().some((c) => c.startsWith("commit"))).toBe(false);
    expect(second.group().state).toBe("verifying");
    expect(second.rows().find((r) => r.outcome === "resumed")).toMatchObject({ step: "committed" });
  });

  it("never touches groups that are verifying or final", async () => {
    const h = harness({ script: () => failed("must not run") });
    for (const [key, state] of [["v", "verifying"], ["r", "rejected"], ["x", "gave_up"]] as const) {
      h.ledger.enqueue({ key, target: FABRIC.repo, rule: "typescript:S7773", files: ["a.ts"], issueKeys: [`${key}-i`], lines: 1 });
      h.ledger.transition(key, "fixing");
      h.ledger.transition(key, state === "verifying" ? "verifying" : state);
    }
    h.ledger.transition("g1", "skipped");
    expect(await h.fixer.run(FABRIC.repo)).toMatchObject({ processed: 0 });
    expect(h.runs).toHaveLength(0);
  });

  it("starts the group over when the worktree is gone after the answer was saved", async () => {
    const first = harness({
      script: () => FIXED,
      gitOverrides: {
        commit: () => {
          throw new Error("killed");
        },
      },
    });
    await expect(first.fixer.run(FABRIC.repo)).rejects.toThrow("killed");
    first.fake.registered.clear();
    await first.fake.git(["worktree", "remove", "--force", join(first.dir, "worktrees", "Atharva2026_fabric.js", "g1")]);

    const second = harness({ restartOf: first, script: () => FIXED });
    await second.fixer.run(FABRIC.repo);
    expect(second.runs).toHaveLength(1);
    expect(second.group().state).toBe("verifying");
    expect(second.rows().some((r) => r.step === "worktree_ready" && r.outcome === "lost")).toBe(true);
  });

  it("resumes groups left in fixing before the queue, and honours the limit", async () => {
    const h = harness({ script: () => FIXED });
    h.ledger.enqueue({ key: "g0", target: FABRIC.repo, rule: "typescript:S7773", files: ["src/util/misc.ts"], issueKeys: ["g0-i"], lines: 1 });
    h.ledger.transition("g0", "fixing");
    expect(await h.fixer.run(FABRIC.repo, 1)).toMatchObject({ processed: 1 });
    expect(h.runs.map((r) => r.key)).toEqual(["g0"]);
    expect(h.ledger.get("g1")!.state).toBe("queued");
  });

  it("falls back to the issue keys when a group has no saved issue details", async () => {
    const h = harness({ script: () => FIXED, groupExtra: { issues: undefined } });
    await h.fixer.run(FABRIC.repo);
    expect(h.runs[0]!.prompt).toContain("issue g1-i1 in src/util/misc.ts (details were not saved");
  });
});

describe("Fixer: the workflow tool", () => {
  it("rejects an unknown target", async () => {
    const h = harness({ script: () => FIXED });
    await expect(h.fixer.run("nobody/nothing")).rejects.toThrow(/unknown target/);
  });

  it("runs the Fixer for the target in its input", async () => {
    const h = harness({ script: () => FIXED });
    const t = createFixerTool(h.fixer);
    expect(t.name).toBe(FIXER_TOOL_NAME);
    const out = await t.execute({ target: FABRIC.repo } as never, {} as never);
    expect(out).toEqual({ processed: 1, verifying: 1, rejected: 0, gaveUp: 0 });
  });
});
