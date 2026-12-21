import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RunLogger } from "../src/log/run-logger.js";
import { runShift } from "../src/shift.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import { ROOT, fakeWeb, readJsonl, rules, targets, tmpConfigIn } from "./helpers.js";

it("a killed shift resumes from its last saved step without redoing finished steps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nc-crash-"));
  const child = spawn(process.execPath, ["--import", "tsx", join(ROOT, "test", "fixtures", "crash-child.ts"), dir], {
    cwd: ROOT,
    stdio: "ignore",
  });
  const exited = new Promise<{ signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (_code, signal) => resolve({ signal })));

  for (const started = Date.now(); !existsSync(join(dir, "blocked")); ) {
    if (child.exitCode !== null || Date.now() - started > 25_000) throw new Error("the shift child never reached the Fixer");
    await new Promise((r) => setTimeout(r, 25));
  }
  child.kill("SIGKILL");
  expect((await exited).signal).toBe("SIGKILL");

  const effects = readFileSync(join(dir, "effects.jsonl"), "utf8").trim().split("\n");
  expect(effects.filter((h) => h === "sonarcloud.io")).toHaveLength(1);
  expect(effects.filter((h) => h === "raw.githubusercontent.com")).toHaveLength(2);

  // Restart in this process: same state dir, fresh fake web that counts calls.
  const config = tmpConfigIn(dir);
  const web = fakeWeb({ issues: {} });
  const summary = await runShift({ config, targets: [targets[0]!], rules, logger: new RunLogger(config.runsDir), date: "2026-12-21", fetch: web.fetch, dryRun: true });

  expect(web.calls.sonar).toEqual([]);
  expect(web.calls.github).toEqual([]);
  expect(summary.outcomes).toEqual([{ target: "Atharva2026/fabric.js", outcome: "no_progress", passes: 1, retried: false }]);
  expect(new FileGroupLedger(join(config.stateDir, "groups.json")).list({ state: "queued" })).toHaveLength(2);

  const steps = readJsonl(config.runsDir).map((r) => `${r.agent}:${r.step}:${r.outcome}`);
  for (const agent of ["guidelines", "scout", "triage"]) expect(steps.filter((s) => s.startsWith(`${agent}:`))).toHaveLength(1);
  // The Fixer step was in flight when the process died, so it runs again: 1 group logged before the kill, 2 after.
  expect(steps.filter((s) => s === "fixer:would_fix:dry_run")).toHaveLength(3);
}, 60_000);
