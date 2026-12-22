import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { RunLogger } from "../src/log/run-logger.js";
import { runShift } from "../src/shift.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import type { WorkerRunInput } from "../src/worker/profile.js";
import { FIXED, LIMITED, done, failed } from "./fixer-helpers.js";
import { fakeClock } from "./night-helpers.js";

/** The preflight asks for "OK"; every other prompt goes to the test's own script. */
const OK = done("OK");
const isPreflight = (input: WorkerRunInput) => input.key === "preflight";
import { SHA, fakeGit } from "./git-helpers.js";
import { ROOT, fakeWeb, readJsonl, rules, sonarIssue, targets, tmpConfig } from "./helpers.js";

const FABRIC = "Atharva2026_fabric.js";

describe("runShift with the real Fixer", () => {
  it("queues a group, fixes it with the worker in a worktree, commits and stops at verifying", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)] } });
    const { config } = tmpConfig();
    const git = fakeGit({ "-c": () => "1\t1\tsrc/file1.ts\n" });
    const seen: WorkerRunInput[] = [];
    const summary = await runShift({
      noVerify: true,
      config,
      targets: [targets[0]!],
      rules,
      logger: new RunLogger(config.runsDir),
      date: "2026-12-21",
      fetch: web.fetch,
      git: git.git,
      worker: async (input) => {
        if (isPreflight(input)) return OK;
        seen.push(input);
        return FIXED;
      },
    });

    expect(summary.outcomes).toEqual([{ target: "Atharva2026/fabric.js", outcome: "drained", passes: 1, retried: false }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.prompt).toContain("src/file1.ts:10 — issue 1");
    const [group] = new FileGroupLedger(join(config.stateDir, "groups.json")).list();
    expect(group).toMatchObject({ state: "verifying", step: "committed", commit: SHA, worker: { id: "primary" } });
    const steps = readJsonl(config.runsDir).map((r) => `${r.agent}:${r.step}:${r.outcome}`);
    expect(steps).toEqual(expect.arrayContaining(["fixer:worktree_ready:created", "fixer:tirion_run:ok", "fixer:committed:ok", "shift:target_end:drained"]));
    expect(steps).not.toContain("fixer:would_fix:dry_run");
  });

  it("waits out a rate limit through the injected sleep, then finishes the same group", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)] } });
    const { config } = tmpConfig();
    const sleeps: number[] = [];
    let n = 0;
    await runShift({
      noVerify: true,
      config: { ...config, workersFile: join(config.stateDir, "none.json"), ollamaBaseUrl: "http://127.0.0.1:1" },
      targets: [targets[0]!],
      rules,
      logger: new RunLogger(config.runsDir),
      date: "2026-12-21",
      fetch: web.fetch,
      git: fakeGit({ "-c": () => "1\t1\tsrc/file1.ts\n" }).git,
      worker: async (input) => (isPreflight(input) ? OK : n++ === 0 ? LIMITED : FIXED),
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(59_000); // one minute, less the few ms of real clock since it was set
    expect(sleeps[0]).toBeLessThanOrEqual(60_000);
    expect(new FileGroupLedger(join(config.stateDir, "groups.json")).list()[0]!.state).toBe("verifying");
    expect(readJsonl(config.runsDir).some((r) => r.outcome === "waiting_for_model")).toBe(true);
  });

  it("fix-one runs Scout, Triage and the Fixer for at most N groups of one target, and again on the same day", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1), sonarIssue(FABRIC, 2), sonarIssue(FABRIC, 3)] } });
    const cwd = mkdtempSync(join(tmpdir(), "nc-fix-one-"));
    let changed = "src/file1.ts";
    const git = fakeGit({ "-c": () => `1\t1\t${changed}\n` });
    let calls = 0;
    const out: string[] = [];
    const run = (argv: string[]) =>
      runCli([...argv, "--no-verify"], {
        cwd,
        env: { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json") },
        io: { out: (l) => out.push(l), err: (l) => out.push(`err: ${l}`) },
        fetch: web.fetch,
        now: () => new Date(Date.now()),
        shift: {
          git: git.git,
          worker: async ({ prompt, key }) => {
            if (key === "preflight") return OK;
            calls++;
            changed = /src\/file\d\.ts/.exec(prompt)![0];
            return FIXED;
          },
        },
      });
    const states = () => new FileGroupLedger(join(cwd, "state", "groups.json")).list().map((g) => g.state).sort();

    expect(await run(["fix-one", "--target", "Atharva2026/fabric.js"])).toBe(0);
    expect(calls).toBe(1);
    expect(states()).toEqual(["queued", "verifying"]);
    expect(out).toEqual(["Atharva2026/fabric.js: pass_limit after 1 pass(es)"]);

    expect(await run(["fix-one", "--target", "Atharva2026/fabric.js", "--limit", "5"])).toBe(0);
    expect(calls).toBe(2);
    expect(states()).toEqual(["verifying", "verifying"]);
  });

  it("--retry-gave-up requeues a worker failure but not a real could_not_fix", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1), sonarIssue(FABRIC, 2)] } });
    const cwd = mkdtempSync(join(tmpdir(), "nc-retry-"));
    const git = fakeGit({ "-c": () => "1\t1\tsrc/file1.ts\n" });
    let mode: "broken" | "fixed" = "broken";
    const out: string[] = [];
    const run = (argv: string[]) =>
      runCli([...argv, "--no-verify"], {
        cwd,
        env: { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json") },
        io: { out: (l) => out.push(l), err: (l) => out.push(`err: ${l}`) },
        fetch: web.fetch,
        now: () => new Date(Date.now()),
        shift: {
          git: git.git,
          worker: async ({ key, prompt }) => {
            if (key === "preflight") return OK;
            if (mode === "fixed") return FIXED;
            return prompt.includes("src/file1.ts") ? done("I looked but did not finish.") : done("RESULT: could_not_fix — needs an API change");
          },
        },
      });
    const ledger = () => new FileGroupLedger(join(cwd, "state", "groups.json"));

    expect(await run(["fix-one", "--target", "Atharva2026/fabric.js", "--limit", "5"])).toBe(0);
    const gaveUp = () => ledger().list().map((g) => g.reason ?? "").sort();
    expect(gaveUp()).toEqual([expect.stringMatching(/^could not fix: /), expect.stringMatching(/^worker failed: .* after 3 attempts$/)]);

    mode = "fixed";
    expect(await run(["fix-one", "--target", "Atharva2026/fabric.js", "--limit", "5", "--retry-gave-up"])).toBe(0);
    expect(ledger().list().map((g) => g.state).sort()).toEqual(["gave_up", "verifying"]);
    expect(ledger().list().find((g) => g.state === "gave_up")!.reason).toMatch(/^could not fix/);
    expect(readJsonl(join(cwd, "runs")).find((r) => r.step === "retry_gave_up")).toMatchObject({ outcome: "requeued", detail: expect.stringContaining("1 group(s)") });
  });

  describe("--retry-gave-up and Sonar analysis timeouts", () => {
    const setup = () => {
      const web = fakeWeb({ issues: { [FABRIC]: [] } });
      const cwd = mkdtempSync(join(tmpdir(), "nc-retry-sonar-"));
      const git = fakeGit();
      const ledger = () => new FileGroupLedger(join(cwd, "state", "groups.json"));
      const seed = ledger();
      for (const [key, reason] of [["timeout", "sonar_analysis_timeout: SonarQube Cloud did not analyse pull request #3 within 30 minutes"], ["other", "install_failed: boom"]] as const) {
        seed.enqueue({ key, target: "Atharva2026/fabric.js", rule: "typescript:S7773", files: ["src/a.ts"], issueKeys: [`${key}-i`], lines: 2 });
        seed.transition(key, "fixing");
        seed.update(key, { branch: `night-crew/s7773/a-${key}`, commit: SHA, pr: { number: 3, url: "https://github.com/Atharva2026/fabric.js/pull/3" }, verify: { sha: SHA, pushed: true, sonar: { gate: "ERROR", stillOpen: [], newIssues: [] } } });
        seed.transition(key, "verifying");
        seed.transition(key, "skipped", reason);
      }
      const run = (argv: string[]) =>
        runCli([...argv, "--no-verify"], {
          cwd,
          env: { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json") },
          io: { out: () => {}, err: () => {} },
          fetch: web.fetch,
          now: () => new Date(Date.now()),
          shift: { git: git.git, worker: async () => OK },
        });
      return { cwd, ledger, run };
    };

    it("requeues skipped sonar_analysis_timeout groups to verifying and logs it", async () => {
      const { cwd, ledger, run } = setup();
      expect(await run(["fix-one", "--target", "Atharva2026/fabric.js", "--retry-gave-up"])).toBe(0);
      expect(ledger().get("timeout")).toMatchObject({ state: "verifying", commit: SHA, pr: { number: 3 }, verify: { sha: SHA, pushed: true } });
      expect(ledger().get("timeout")).not.toHaveProperty("reason");
      expect(ledger().get("timeout")!.verify).not.toHaveProperty("sonar");
      expect(ledger().get("other")!.state).toBe("skipped");
      expect(readJsonl(join(cwd, "runs")).find((r) => r.step === "retry_sonar_timeouts")).toMatchObject({ outcome: "requeued", detail: expect.stringContaining("1 group(s)") });
    });

    it("does nothing without the flag, and only logs on a dry run", async () => {
      const plain = setup();
      expect(await plain.run(["fix-one", "--target", "Atharva2026/fabric.js"])).toBe(0);
      expect(plain.ledger().get("timeout")!.state).toBe("skipped");
      expect(readJsonl(join(plain.cwd, "runs")).find((r) => r.step === "retry_sonar_timeouts")).toBeUndefined();

      const dry = setup();
      expect(await dry.run(["fix-one", "--target", "Atharva2026/fabric.js", "--retry-gave-up", "--dry-run"])).toBe(0);
      expect(dry.ledger().get("timeout")!.state).toBe("skipped");
      expect(readJsonl(join(dry.cwd, "runs")).find((r) => r.step === "retry_sonar_timeouts")).toMatchObject({ outcome: "dry_run" });
    });
  });

  it("exits non-zero without touching the ledger when the preflight fails for fix-one; the unattended shift backs off and retries instead", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)] } });
    const cwd = mkdtempSync(join(tmpdir(), "nc-preflight-"));
    const git = fakeGit();
    const err: string[] = [];
    const clock = fakeClock();
    const run = (argv: string[]) =>
      runCli([...argv, "--no-verify"], {
        cwd,
        env: { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json"), OLLAMA_BASE_URL: "http://127.0.0.1:1" },
        io: { out: () => {}, err: (l) => err.push(l) },
        fetch: web.fetch,
        now: clock.date,
        shift: { git: git.git, worker: async () => failed("error: the worker is broken"), now: clock.now, sleep: clock.sleep },
      });
    expect(await run(["fix-one", "--target", "Atharva2026/fabric.js"])).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/preflight failed/);
    // The unattended shift never exits on it: it logs every attempt and waits, until the night's clock runs out (exit 0, report written).
    expect(await run(["shift", "--target", "Atharva2026/fabric.js", "--max-hours", "2"])).toBe(0);
    expect(err).toHaveLength(1);
    const retries = readJsonl(join(cwd, "runs")).filter((r) => r.step === "preflight_retry");
    expect(retries.length).toBeGreaterThanOrEqual(3);
    expect(retries[0]).toMatchObject({ outcome: "waiting", detail: expect.stringContaining("worker preflight attempt 1 failed") });
    expect(clock.sleeps.length).toBe(retries.length);
    expect(web.calls.sonar).not.toContain(FABRIC); // only the Ollama reachability checks reached the fake fetch
    expect(git.calls).toEqual([]);
    expect(new FileGroupLedger(join(cwd, "state", "groups.json")).list()).toEqual([]);
    expect(readJsonl(join(cwd, "runs")).some((r) => r.outcome === "preflight_failed")).toBe(true);
  });

  it("is wired through the CLI: --dry-run keeps the stub, otherwise the Fixer runs", async () => {
    const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)] } });
    const cwd = mkdtempSync(join(tmpdir(), "nc-cli-fix-"));
    const git = fakeGit({ "-c": () => "1\t1\tsrc/file1.ts\n" });
    const io = { out: () => {}, err: () => {} };
    const clock = fakeClock();
    const common = {
      cwd,
      env: { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json"), MAX_WALL_CLOCK_HOURS: "1" },
      io,
      fetch: web.fetch,
      now: clock.date,
    };
    expect(await runCli(["shift", "--target", "Atharva2026/fabric.js", "--dry-run"], common)).toBe(0);
    expect(new FileGroupLedger(join(cwd, "state", "groups.json")).list()[0]!.state).toBe("queued");

    // A finished pass of the same date is reused by design, so the real run takes another date.
    expect(await runCli(["shift", "--target", "Atharva2026/fabric.js", "--date", "2026-12-22", "--no-verify"], { ...common, shift: { git: git.git, worker: async () => FIXED, now: clock.now, sleep: clock.sleep } })).toBe(0);
    expect(new FileGroupLedger(join(cwd, "state", "groups.json")).list()[0]!.state).toBe("verifying");
  });
});
