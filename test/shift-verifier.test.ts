import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { VERIFIER_TOOL_NAME, createVerifierTool } from "../src/agents/verifier.js";
import { createVerifierStubTool } from "../src/agents/verifier-stub.js";
import { parseArgs, runCli } from "../src/cli.js";
import { loadConfig } from "../src/config/env.js";
import { RunLogger } from "../src/log/run-logger.js";
import { runShift } from "../src/shift.js";
import type { FetchLike } from "../src/sonar/client.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import type { WorkerRunInput } from "../src/worker/profile.js";
import { FIXED, done } from "./fixer-helpers.js";
import { group } from "./git-helpers.js";
import { ROOT, fakeWeb, readJsonl, rules, sonarIssue, targets, tmpConfig } from "./helpers.js";
import { Crasher, FakeGithub, FakeSonar, newRepo, repoGit, PASS_OUTPUT, ok } from "./verifier-helpers.js";

const FABRIC = "Atharva2026_fabric.js";
const OK = done("OK");
const GIB = 1024 ** 3;

/** The Sonar fakes: issues of the project, and the pull request analysis API. */
function webWith(sonar: FakeSonar) {
  const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)] } });
  const fetchFn: FetchLike = (url, init) => (url.includes("pullRequest") || url.includes("project_pull_requests") ? sonar.fetch(url, init) : web.fetch(url, init));
  return { web, fetch: fetchFn };
}

function setup() {
  const sonar = new FakeSonar();
  const gh = new FakeGithub();
  const repo = newRepo();
  repo.numstat = "1\t1\tsrc/file1.ts\n";
  repo.cachedNumstat = "1\t1\tsrc/file1.ts\n";
  repo.files = { "src/file1.ts": { base: "export function a(x: string) {\n  return parseInt(x);\n}\n", head: "export function a(x: string) {\n  return Number.parseInt(x);\n}\n" } };
  repo.subject = "fix(sonar): resolve typescript:S7773 in src/file1.ts";
  const git = repoGit(repo, new Crasher());
  const commandsSeen: string[] = [];
  return {
    sonar,
    gh,
    repo,
    git,
    commandsSeen,
    options: {
      git: git.git,
      gh: gh.runner,
      commands: async (r: { command: string; cwd: string }) => {
        commandsSeen.push(`${r.command} @ ${r.cwd.split("/").slice(-1)[0]}`);
        return ok(r.command === targets[0]!.test ? PASS_OUTPUT : "");
      },
      commandPath: () => "/usr/bin:/bin",
      sleep: async () => undefined,
    },
  };
}

describe("parseArgs: --no-verify", () => {
  it("is parsed for shift and fix-one", () => {
    expect(parseArgs(["fix-one", "--target", "a/b", "--no-verify"])).toMatchObject({ noVerify: true });
    expect(parseArgs(["shift", "--no-verify", "--dry-run"])).toMatchObject({ noVerify: true, dryRun: true });
    expect(parseArgs(["shift"])).not.toHaveProperty("noVerify");
  });
});

describe("fix-one with the Verifier", () => {
  it("runs Scout, Triage, the Fixer and the Verifier for N groups and opens a ready PR", async () => {
    const s = setup();
    s.sonar.set(1, { gate: "OK", open: [], newIssues: [] });
    const { fetch } = webWith(s.sonar);
    const cwd = mkdtempSync(join(tmpdir(), "nc-fix-verify-"));
    const out: string[] = [];
    const code = await runCli(["fix-one", "--target", "Atharva2026/fabric.js", "--limit", "1"], {
      cwd,
      env: { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json") },
      io: { out: (l) => out.push(l), err: (l) => out.push(`err: ${l}`) },
      fetch,
      shift: { ...s.options, worker: async ({ key }) => (key === "preflight" ? OK : FIXED), freeBytes: () => 50 * GIB },
    });
    expect(code).toBe(0);
    expect(out).toEqual(["Atharva2026/fabric.js: drained after 1 pass(es)"]);
    const ledger = new FileGroupLedger(join(cwd, "state", "groups.json"));
    expect(ledger.list().map((g) => g.state).sort()).toEqual(["pr_open"]);
    expect(ledger.list({ state: "pr_open" })[0]).toMatchObject({ pr: { number: 1 }, worker: { id: "primary" } });
    expect(s.gh.prs[0]).toMatchObject({ draft: false, labels: ["night-shift"] });
    expect(s.commandsSeen.slice(0, 3)).toEqual([expect.stringContaining("_baseline"), expect.stringContaining("_baseline"), expect.stringContaining("_baseline")]);
    expect(s.gh.calls[0]).toEqual(["auth", "status"]); // verifier preflight, before any target is touched
    const rows = readJsonl(join(cwd, "runs")).map((r) => `${r.agent}:${r.step}:${r.outcome}`);
    expect(rows).toEqual(expect.arrayContaining(["fixer:committed:ok", "verifier:pr_ready:ok", "verifier:group_final:pr_open"]));
  });

  it("--no-verify leaves the group in verifying and never calls gh", async () => {
    const s = setup();
    const { fetch } = webWith(s.sonar);
    const cwd = mkdtempSync(join(tmpdir(), "nc-no-verify-"));
    const code = await runCli(["fix-one", "--target", "Atharva2026/fabric.js", "--no-verify"], {
      cwd,
      env: { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json") },
      io: { out: () => undefined, err: () => undefined },
      fetch,
      shift: { ...s.options, worker: async ({ key }) => (key === "preflight" ? OK : FIXED) },
    });
    expect(code).toBe(0);
    expect(new FileGroupLedger(join(cwd, "state", "groups.json")).list().map((g) => g.state)).toEqual(["verifying"]);
    expect(s.gh.calls).toEqual([]);
    expect(s.commandsSeen).toEqual([]);
  });

  it("--dry-run uses the stubs: it logs what the Verifier would do and opens, pushes and runs nothing", async () => {
    const s = setup();
    const { config } = tmpConfig();
    const ledger = new FileGroupLedger(join(config.stateDir, "groups.json"));
    ledger.enqueue({ key: "old", target: "Atharva2026/fabric.js", rule: "typescript:S7773", files: ["src/x.ts"], issueKeys: ["o1"], lines: 1 });
    ledger.transition("old", "fixing");
    ledger.update("old", { branch: "night-crew/x/old", commit: "abc" });
    ledger.transition("old", "verifying");
    const { fetch } = webWith(s.sonar);
    const summary = await runShift({ config, targets: [targets[0]!], rules, logger: new RunLogger(config.runsDir), date: "2026-12-21", fetch, dryRun: true, ...s.options });
    expect(summary.outcomes[0]!.outcome).toBe("no_progress");
    expect(readJsonl(config.runsDir).map((r) => `${r.agent}:${r.step}:${r.outcome}`)).toContain("verifier:would_verify:dry_run");
    expect(new FileGroupLedger(join(config.stateDir, "groups.json")).get("old")!.state).toBe("verifying");
    expect(s.gh.calls).toEqual([]);
    expect(s.commandsSeen).toEqual([]);
    expect(s.repo.pushes).toEqual([]);
  });
});

describe("disk safety in a shift", () => {
  it("stops cleanly before anything starts when the disk is nearly full, with a report", async () => {
    const s = setup();
    const { config } = tmpConfig();
    const { fetch } = webWith(s.sonar);
    const summary = await runShift({ config, targets: [targets[0]!], rules, logger: new RunLogger(config.runsDir), date: "2026-12-21", fetch, freeBytes: () => 1 * GIB, worker: async () => OK, ...s.options });
    expect(summary.outcomes).toEqual([]);
    expect(summary.stopped?.reason).toBe("disk_low");
    expect(readFileSync(summary.stopped!.report, "utf8")).toContain("low disk space");
    expect(readJsonl(config.runsDir).map((r) => `${r.step}:${r.outcome}`)).toEqual(expect.arrayContaining(["disk_check:low", "disk_stop:stopped"]));
    expect(s.gh.calls.length).toBe(1); // only the preflight
  });

  it("stops after the Fixer's group when the disk fills up, keeping the group in verifying for the next run", async () => {
    const s = setup();
    s.sonar.set(1, { gate: "OK", open: [], newIssues: [] });
    const { config } = tmpConfig();
    const { fetch } = webWith(s.sonar);
    let free = 50 * GIB;
    const summary = await runShift({
      config,
      targets: [targets[0]!],
      rules,
      logger: new RunLogger(config.runsDir),
      date: "2026-12-21",
      fetch,
      freeBytes: () => free,
      worker: async (input: WorkerRunInput) => {
        if (input.key !== "preflight") free = 1 * GIB;
        return input.key === "preflight" ? OK : FIXED;
      },
      ...s.options,
    });
    expect(summary.outcomes).toEqual([{ target: "Atharva2026/fabric.js", outcome: "disk_low", passes: 1, retried: false }]);
    expect(summary.stopped).toBeDefined();
    expect(readFileSync(summary.stopped!.report, "utf8")).toContain("(Atharva2026/fabric.js, verifying)");
    expect(new FileGroupLedger(join(config.stateDir, "groups.json")).list()[0]!.state).toBe("verifying");
    expect(existsSync(summary.stopped!.report)).toBe(true);
    expect(s.gh.count("pr create")).toBe(0);
  });
});

describe("Verifier tools", () => {
  it("the tool adds the Fixer's count to its own and passes the stop flag on", async () => {
    const tool = createVerifierTool({ run: async () => ({ processed: 2, prOpen: 1, gaveUp: 1, skipped: 0, stopped: "disk_low" }) });
    expect(tool.name).toBe(VERIFIER_TOOL_NAME);
    const run = (input: unknown) => tool.execute(input as never, {} as never) as Promise<Record<string, unknown>>;
    expect(await run({ target: "a/b", fixed: 3 })).toMatchObject({ processed: 5, stopped: "disk_low" });
    expect(await run({ target: "a/b", fixed: "2" })).toMatchObject({ processed: 4 });
    expect(await run({ target: "a/b" })).toMatchObject({ processed: 2 });
  });

  it("the stub only logs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-stub-"));
    const logger = new RunLogger(join(dir, "runs"));
    const ledger = new FileGroupLedger(join(dir, "g.json"));
    ledger.enqueue({ ...group("a"), lines: 1 });
    ledger.transition("a", "fixing");
    ledger.transition("a", "verifying");
    const tool = createVerifierStubTool(logger, ledger);
    expect(await tool.execute({ target: "Atharva2026/fabric.js" } as never, {} as never)).toEqual({ wouldVerify: 1, processed: 0 });
    expect(ledger.get("a")!.state).toBe("verifying");
    expect(readJsonl(join(dir, "runs"))).toHaveLength(1);
  });
});

describe("Phase 2 configuration", () => {
  it("has defaults: 20 minute commands and Sonar wait, 1/5/15 backoff, 4 GiB floor, a shared store under workdir", () => {
    const c = loadConfig({}, "/repo");
    expect(c).toMatchObject({
      verifyTimeoutMs: 20 * 60_000,
      sonarAnalysisTimeoutMs: 20 * 60_000,
      networkBackoffMinutes: [1, 5, 15],
      networkMaxWaits: 12,
      minFreeDiskBytes: 4 * GIB,
      storeDir: "/repo/workdir/store",
      storeMaxBytes: 8 * GIB,
      ghBin: undefined,
    });
  });

  it("reads overrides, puts the store beside a moved workdir, and rejects bad values", () => {
    const c = loadConfig({ VERIFY_TIMEOUT_MINUTES: "5", SONAR_ANALYSIS_TIMEOUT_MINUTES: "2", NETWORK_BACKOFF_MINUTES: "2,4", NETWORK_MAX_WAITS: "3", MIN_FREE_DISK_GIB: "0.5", STORE_MAX_GIB: "1", GH_BIN: "/opt/gh", WORKDIR_DIR: "wd" }, "/repo");
    expect(c).toMatchObject({ verifyTimeoutMs: 300_000, sonarAnalysisTimeoutMs: 120_000, networkBackoffMinutes: [2, 4], networkMaxWaits: 3, minFreeDiskBytes: GIB / 2, storeMaxBytes: GIB, ghBin: "/opt/gh", storeDir: "/repo/wd/store" });
    expect(loadConfig({ STORE_DIR: "elsewhere" }, "/repo").storeDir).toBe("/repo/elsewhere");
    expect(() => loadConfig({ VERIFY_TIMEOUT_MINUTES: "0" }, "/repo")).toThrow(/VERIFY_TIMEOUT_MINUTES/);
    expect(() => loadConfig({ MIN_FREE_DISK_GIB: "lots" }, "/repo")).toThrow(/MIN_FREE_DISK_GIB/);
  });
});
