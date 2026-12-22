import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureOmegaHome, formatSummary, parseArgs, runCli } from "../src/cli.js";
import { ROOT, fakeWeb, sonarIssue } from "./helpers.js";

const FABRIC = "Atharva2026_fabric.js";

function harness(env: Record<string, string> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "nc-cli-"));
  const out: string[] = [];
  const err: string[] = [];
  const web = fakeWeb({ issues: { [FABRIC]: [sonarIssue(FABRIC, 1)] } });
  const run = (argv: string[]) =>
    runCli(argv, {
      cwd,
      env: { TARGETS_FILE: join(ROOT, "test", "fixtures", "targets.json"), RULES_FILE: join(ROOT, "rules.json"), ...env },
      io: { out: (l) => out.push(l), err: (l) => err.push(l) },
      fetch: web.fetch,
      dryRun: true,
      now: () => new Date("2026-12-21T10:00:00Z"),
    });
  return { cwd, out, err, web, run };
}

describe("parseArgs", () => {
  it("parses flags", () => {
    expect(parseArgs(["shift"])).toEqual({ command: "shift", date: undefined, target: undefined, dryRun: false });
    expect(parseArgs(["shift", "--date", "2026-01-02", "--target", "a/b", "--dry-run"])).toEqual({
      command: "shift",
      date: "2026-01-02",
      target: "a/b",
      dryRun: true,
    });
  });

  it("parses --retry-gave-up for shift and fix-one", () => {
    expect(parseArgs(["fix-one", "--target", "a/b", "--retry-gave-up"])).toMatchObject({ retryGaveUp: true });
    expect(parseArgs(["shift", "--retry-gave-up", "--dry-run"])).toMatchObject({ retryGaveUp: true, dryRun: true });
  });

  it("parses --limit and rejects a bad one", () => {
    expect(parseArgs(["fix-one", "--target", "a/b", "--limit", "3"])).toMatchObject({ command: "fix-one", target: "a/b", limit: 3 });
    for (const bad of ["0", "-1", "two", "1.5"]) expect(() => parseArgs(["fix-one", "--limit", bad])).toThrow(/--limit/);
  });

  it.each([[["shift", "--bogus"]], [["shift", "--date"]], [["shift", "--date", "--target"]], [["shift", "--date", "tomorrow"]]])("rejects %j", (argv) => {
    expect(() => parseArgs(argv)).toThrow();
  });
});

describe("runCli", () => {
  it("runs a shift for one target and prints the summary", async () => {
    const h = harness({ SONAR_ORG: "custom" });
    expect(await h.run(["shift", "--target", "Atharva2026/fabric.js"])).toBe(0);
    expect(h.out).toEqual(["Atharva2026/fabric.js: no_progress after 1 pass(es)"]);
    expect(h.web.calls.sonar).toEqual([FABRIC]);
    expect(readdirSync(join(h.cwd, "runs")).sort()).toEqual(["2026-12-21.jsonl", "2026-12-21.log"]);
  });

  it("takes the organization from targets.json when SONAR_ORG is unset, and honours --date", async () => {
    const h = harness();
    expect(await h.run(["shift", "--target", "Atharva2026/fabric.js", "--date", "2026-12-25"])).toBe(0);
    expect(readdirSync(join(h.cwd, "state"))).toContain("health-2026-12-25.json");
  });

  it("fix-one needs a target and --limit belongs to fix-one", async () => {
    const h = harness();
    expect(await h.run(["fix-one"])).toBe(1);
    expect(h.err[0]).toMatch(/fix-one needs --target/);
    expect(await h.run(["shift", "--limit", "2"])).toBe(1);
    expect(h.err[1]).toMatch(/only applies to fix-one/);
  });

  it("prints usage for an unknown command", async () => {
    const h = harness();
    expect(await h.run(["nope"])).toBe(2);
    expect(h.err[0]).toMatch(/usage/);
  });

  it("fails on an unknown target, a bad flag and a non-Error throw", async () => {
    const h = harness();
    expect(await h.run(["shift", "--target", "x/y"])).toBe(1);
    expect(h.err[0]).toMatch(/no target named x\/y/);
    expect(await h.run(["shift", "--wat"])).toBe(1);
    const bad = await runCli(["shift"], {
      cwd: h.cwd,
      env: { TARGETS_FILE: join(h.cwd, "missing.json") },
      io: { out: () => {}, err: (l) => h.err.push(l) },
    });
    expect(bad).toBe(1);
  });

  it("formats a retried outcome", () => {
    expect(formatSummary({ outcomes: [{ target: "t", outcome: "unhealthy", passes: 1, retried: true }] })).toBe("t: unhealthy after 1 pass(es) (retry)");
  });
});

describe("ensureOmegaHome", () => {
  it("defaults to .omega in the checkout and respects a chosen home or key", () => {
    const saved = { home: process.env.OMEGA_HOME, key: process.env.OMEGA_STORE_KEY };
    try {
      delete process.env.OMEGA_HOME;
      delete process.env.OMEGA_STORE_KEY;
      ensureOmegaHome({}, "/w");
      expect(process.env.OMEGA_HOME).toBe("/w/.omega");
      delete process.env.OMEGA_HOME;
      ensureOmegaHome({ OMEGA_HOME: "/custom" }, "/w");
      expect(process.env.OMEGA_HOME).toBe("/custom");
      delete process.env.OMEGA_HOME;
      ensureOmegaHome({ OMEGA_STORE_KEY: "k" }, "/w");
      expect(process.env.OMEGA_HOME).toBeUndefined();
      expect(process.env.OMEGA_STORE_KEY).toBe("k");
    } finally {
      for (const [name, value] of [["OMEGA_HOME", saved.home], ["OMEGA_STORE_KEY", saved.key]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
