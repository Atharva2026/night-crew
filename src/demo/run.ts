import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { Fixer, PreflightError } from "../agents/fixer.js";
import { createScoutTool, type ScoutResult } from "../agents/scout.js";
import { createTriageTool, type TriageToolOutput } from "../agents/triage.js";
import { loadConfig, readEnvFile, type Config, type EnvMap } from "../config/env.js";
import { loadRules } from "../config/rules.js";
import { CheckoutManager } from "../git/checkouts.js";
import { createGitRunner, type GitRunner } from "../git/runner.js";
import { WorktreeManager } from "../git/worktrees.js";
import { RunLogger } from "../log/run-logger.js";
import { writeReport } from "../report/reporter.js";
import { installSignalReporter, type SignalProcess } from "../report/signals.js";
import { SonarClient } from "../sonar/client.js";
import { readJsonOr } from "../state/json-file.js";
import { FileGroupLedger, type GroupRecord } from "../state/ledger.js";
import { createSupervisedRunner, resolveWorkers, type WorkerList, type WorkerRunner } from "../worker/profile.js";
import { WorkerStateStore } from "../worker/state.js";
import { logSkipped } from "../workflow/night-shift.js";
import { instrument } from "../workflow/instrument.js";
import { DEMO_TARGET, assertConfined, defaultRoot, demoLayout, type DemoLayout } from "./layout.js";
import { DemoInterrupted, Narrator } from "./narrator.js";
import { PullRequestStore } from "./pull-requests.js";
import { localOnlyFetch, offlineFetch, isRecordedWorker, RECORDED_FIX_NOTE, RECORDED_WORKER, recordedPatchRunner, recordedSonarFetch } from "./recorded.js";
import { prepareDemo, resetDemo, type DemoMeta } from "./setup.js";
import { isFinal, resumedLine, resumePoint, type ResumePoint } from "./steps.js";
import { LocalVerifier } from "./verifier.js";

/** The identity used for the demo's commits when git has none configured. Never applied over a real one. */
export const FALLBACK_IDENTITY = { name: "night-crew demo", email: "demo@night-crew.invalid" };

export const DEFAULT_PAUSE_MS = 700;

export type DemoOptions = {
  /** Where `.demo/` goes. Default: the current directory. */
  cwd?: string;
  /** The repository root with `demo/` and `rules.json`. Default: this checkout. */
  root?: string;
  /** Use the real worker instead of the recorded patches. */
  live?: boolean;
  /** Pause after every step line. Default 700 ms; tests use 0. */
  pauseMs?: number;
  /** Tests: act as if the process was killed after this many step lines. */
  stopAfter?: number;
  out?: (line: string) => void;
  env?: EnvMap;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Receives SIGINT and SIGTERM. Defaults to the real process. */
  proc?: SignalProcess;
  /** Tests: the worker of `--live`. */
  worker?: WorkerRunner;
  /** Tests: the worker list of `--live` (skips `workers.json`). */
  workers?: WorkerList;
  /** Tests: another directory of recorded patches. */
  patchesDir?: string;
  git?: GitRunner;
};

export type DemoSummary = {
  issues: number;
  fixed: number;
  /** Issues the Verifier rejected at least once and that then passed. */
  rejectedThenRetried: number;
  gaveUp: number;
  prsRecorded: number;
  elapsedMs: number;
  report: string;
};

export type DemoResult = {
  exitCode: number;
  /** True when the run was cut short (a simulated kill, a signal) and can be resumed. */
  interrupted: boolean;
  resumed?: ResumePoint;
  /** True when every issue was already complete when the demo started. */
  alreadyComplete?: boolean;
  summary?: DemoSummary;
};

type Call = { execute: (input: never, context: never) => unknown };
const call = async <T>(tool: Call, input: unknown): Promise<T> => (await tool.execute(input as never, {} as never)) as T;

/** Commits need an identity. A configured one is used as is; without one this run commits as a demo-only identity. */
export async function demoGit(base: GitRunner): Promise<{ git: GitRunner; borrowedIdentity: boolean }> {
  const read = async (key: string) => (await base(["config", key], { cwd: tmpdir() }).catch(() => "")).trim();
  if ((await read("user.name")) !== "" && (await read("user.email")) !== "") return { git: base, borrowedIdentity: false };
  const git: GitRunner = (args, options) => base(["-c", `user.name=${FALLBACK_IDENTITY.name}`, "-c", `user.email=${FALLBACK_IDENTITY.email}`, ...args], options);
  return { git, borrowedIdentity: true };
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

function summarize(groups: readonly GroupRecord[], prs: number, started: number, report: string): DemoSummary {
  return {
    issues: groups.length,
    fixed: groups.filter((g) => g.state === "pr_open").length,
    rejectedThenRetried: groups.filter((g) => g.state === "pr_open" && (g.retries ?? 0) > 0).length,
    gaveUp: groups.filter((g) => g.state === "gave_up" || g.state === "rejected").length,
    prsRecorded: prs,
    elapsedMs: Math.round(performance.now() - started),
    report,
  };
}

/** What made the fixes, from the ledger: never claims more than the ledger knows. */
function fixedBy(groups: readonly GroupRecord[]): string {
  const counts = new Map<string, number>();
  for (const g of groups) {
    if (g.commit === undefined) continue;
    const who = g.worker === undefined || isRecordedWorker(g.worker) ? "recorded patches (no model)" : `live worker ${g.worker.id} (${g.worker.model})`;
    counts.set(who, (counts.get(who) ?? 0) + 1);
  }
  return [...counts].map(([who, n]) => `${n} by ${who}`).join(", ") || "nothing yet";
}

function printSummary(out: (line: string) => void, groups: readonly GroupRecord[], summary: DemoSummary, retried: readonly GroupRecord[], reportRel: string, prFileRel: string): void {
  out("");
  out("==== demo summary ====");
  out(`issues:              ${summary.issues} (recorded Sonar issues, grouped by Triage)`);
  out(`fixed + verified:    ${summary.fixed}`);
  out(`rejected, retried:   ${summary.rejectedThenRetried}${retried.length === 0 ? "" : ` (${retried.map((g) => `${g.files.join(",")} ${g.rule}: ${plural(g.retries ?? 0, "retry")}`).join("; ")})`}`);
  out(`gave up:             ${summary.gaveUp}`);
  out(`PRs recorded:        ${summary.prsRecorded} (local records in ${prFileRel}; nothing on GitHub)`);
  out(`fixes made by:       ${fixedBy(groups)}`);
  out(`time:                ${(summary.elapsedMs / 1000).toFixed(1)}s (this run)`);
  out(`report:              ${reportRel}`);
}

/** `--live`: the real worker, configured from `.env` like the night shift, with every directory moved under `.demo/`. */
function liveConfig(layout: DemoLayout, cwd: string, env: EnvMap): Config {
  return loadConfig({ ...env, STATE_DIR: layout.stateDir, RUNS_DIR: layout.runsDir, WORKDIR_DIR: layout.workdirDir, WORKTREES_DIR: layout.worktreesDir, STORE_DIR: join(layout.dir, "store") }, cwd);
}

/** The whole offline demo: the real crew pipeline on the bundled fixture. Exit code 0 when it finished, 1 on an error, 130 when cut short. */
export async function runDemo(options: DemoOptions = {}): Promise<DemoResult> {
  const out = options.out ?? ((line: string) => console.log(line));
  const started = performance.now();
  const now = options.now ?? (() => new Date());
  const cwd = options.cwd ?? process.cwd();
  const layout = demoLayout({ root: options.root ?? defaultRoot(), cwd });
  assertConfined(layout);
  const pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
  const live = options.live === true;
  const target = DEMO_TARGET;
  const rel = (path: string) => relative(cwd, path) || ".";

  const { git, borrowedIdentity } = await demoGit(options.git ?? createGitRunner());
  const made = await prepareDemo(layout, git, now().toISOString().slice(0, 10));
  const meta = readJsonOr<DemoMeta>(layout.metaFile, () => ({ date: now().toISOString().slice(0, 10) })).value;
  const logger = new RunLogger(layout.runsDir, now);
  const ledger = new FileGroupLedger(join(layout.stateDir, "groups.json"), now);
  const rules = loadRules(layout.rulesFile);
  const prs = new PullRequestStore(layout.prFile, target.repo, now);

  out(`night-crew demo (${live ? "LIVE worker" : "offline: recorded Sonar issues, recorded patches, no model, no network"})`);
  out(`work dir ${rel(layout.dir)} (state, runs, clones, worktrees and the local fork all live here; the main state/ and runs/ are never touched)`);
  if (borrowedIdentity) out(`note: git has no user.name/user.email, so this demo commits as "${FALLBACK_IDENTITY.name}"`);
  out(made ? `SETUP    copied demo/fixture-repo into ${rel(layout.seedDir)}, made the bare local fork ${rel(layout.forkDir)} and pushed ${target.branch}` : `SETUP    reusing ${rel(layout.dir)} from an earlier run`);

  const before = ledger.list({ target: target.repo });
  const point = resumePoint(before);
  const alreadyComplete = before.length > 0 && point === undefined;
  logger.log({ agent: "shift", target: "-", step: "shift_start", outcome: "start", detail: `date=${meta.date} run=demo${live ? " live" : ""}` });
  if (point !== undefined) {
    out(resumedLine(point));
    logger.log({ agent: "shift", target: "-", step: "shift_resumed", outcome: "resumed", detail: resumedLine(point) });
  } else if (alreadyComplete) {
    out(`ALREADY COMPLETE: all ${before.length} issues were finished in an earlier run, so nothing is redone (npm run demo:reset starts over)`);
  }

  const position = (key: string) => {
    const all = ledger.list({ target: target.repo });
    const index = all.findIndex((g) => g.key === key);
    return index < 0 ? undefined : { issue: index + 1, total: all.length };
  };
  const narrator = new Narrator({ out, position, pauseMs, ...(options.sleep ? { sleep: options.sleep } : {}), ...(options.stopAfter === undefined ? {} : { stopAfter: options.stopAfter }) });

  const reportRel = rel(join(layout.runsDir, "demo-report.md"));
  const makeReport = () => writeReport({ date: meta.date, runsDir: layout.runsDir, stateDir: layout.stateDir, logger, discord: false, stem: "demo" });
  const announceStop = logger.subscribe((r) => {
    if (r.agent === "shift" && r.step === "shift_end" && r.outcome === "signal") out(`\ninterrupted (${r.detail ?? "signal"}): everything finished so far is saved. Run npm run demo again to resume.`);
  });
  const stopSignals = installSignalReporter({ proc: options.proc ?? process, logger, control: {}, report: makeReport });
  const cleanup = () => {
    stopSignals();
    announceStop();
  };

  try {
    // Fixer, Verifier and the worker. The default worker applies recorded patches; --live uses the real one.
    const env: EnvMap = options.env ?? { ...readEnvFile(join(cwd, ".env")), ...process.env };
    const config = live ? liveConfig(layout, cwd, env) : loadConfig({}, layout.dir);
    if (live && !process.env.OMEGA_HOME && !process.env.OMEGA_STORE_KEY) process.env.OMEGA_HOME = join(layout.dir, "omega");
    const worktrees = new WorktreeManager({ git, logger, worktreesDir: layout.worktreesDir, checkouts: new CheckoutManager({ git, logger, workdirDir: layout.workdirDir, remoteUrl: () => layout.forkDir }) });
    const runner = live ? (options.worker ?? createSupervisedRunner({ stateDir: layout.stateDir, binaries: { tirion: config.tirionBin, claude: config.claudeBin } })) : recordedPatchRunner({ patchesDir: options.patchesDir ?? layout.patchesDir, ledger, git });
    const workers: WorkerList = live ? (options.workers ?? resolveWorkers(config)) : { primary: RECORDED_WORKER, fallback: undefined };
    const fixer = new Fixer({
      logger,
      ledger,
      worktrees,
      git,
      runner,
      state: new WorkerStateStore(join(layout.stateDir, "worker.json")),
      workers,
      rules,
      fetch: live ? localOnlyFetch(config.ollamaBaseUrl) : offlineFetch,
      targets: [target],
      config,
      afterStep: async (step, record, info) => {
        const amended = info.retry ? `retry ${record.retries ?? 1}, amended: ` : "";
        const where = record.files.join(", ");
        if (step === "worktree_ready") {
          await narrator.report(record.key, "WORKTREE", "ok", `${record.branch ?? "?"} from origin/${target.branch} (git worktree)`);
        } else if (step === "tirion_done") {
          const worker = record.worker;
          const usage = record.usage;
          const spent = usage?.tokensIn === undefined && usage?.cost === undefined ? "" : ` [tokens ${usage.tokensIn ?? 0}/${usage.tokensOut ?? 0}, cost $${(usage.cost ?? 0).toFixed(4)}]`;
          const who = worker === undefined || isRecordedWorker(worker) ? RECORDED_FIX_NOTE : `fix: live worker ${worker.id} (${worker.model})${spent}`;
          await narrator.report(record.key, "FIX", info.retry ? "retry" : "ok", `${who} - ${record.rule} in ${where}${info.retry ? ` (retry ${record.retries ?? 1}, with the Verifier's reason)` : ""}`);
        } else {
          await narrator.report(record.key, "COMMIT", "ok", `${amended}${(record.commit ?? "").slice(0, 7)} fix(sonar): resolve ${record.rule} in ${where}; diff within the caps (${plural(record.diff?.files.length ?? 0, "file")}, ${plural(record.diff?.lines ?? 0, "changed line")})`);
        }
      },
    });
    if (live) {
      try {
        await fixer.preflight();
      } catch (error) {
        if (!(error instanceof PreflightError)) throw error;
        out(`LIVE mode is not available: ${error.message}`);
        out("No model was asked to do anything. Run npm run demo (without --live) for the offline demo.");
        logger.log({ agent: "shift", target: "-", step: "shift_end", outcome: "error", detail: error.message });
        cleanup();
        return { exitCode: 1, interrupted: false };
      }
      out("PREFLIGHT the live worker answered");
    } else {
      out("PREFLIGHT offline: fixes come from recorded patches (no model); no GitHub, no SonarQube, no network");
    }
    const verifier = new LocalVerifier({ logger, ledger, worktrees, git, rules, targets: [target], fixer, prs, forkDir: layout.forkDir, stage: narrator });
    const orphans = await worktrees.cleanupOrphans(ledger, [target]);
    logger.log({ agent: "shift", target: "-", step: "worktree_cleanup", outcome: "ok", detail: `${orphans.length} orphaned worktree(s) removed` });

    // Scout and Triage, the real ones. The recorded response goes through the same client code as a live fetch.
    const ctx = { target: target.repo };
    const source = new SonarClient({ baseUrl: "https://recorded.invalid", organization: "demo", fetch: recordedSonarFetch(layout.issuesFile) });
    const scout = instrument(createScoutTool(source), {
      logger,
      ctx,
      agent: "scout",
      describe: (o) => ({ openIssues: (o as ScoutResult).total, detail: `${(o as ScoutResult).issues.length} open issues with a file (total ${(o as ScoutResult).total}, recorded response)` }),
    });
    const triage = instrument(createTriageTool(rules, ledger), {
      logger,
      ctx,
      agent: "triage",
      describe: (o) => ({ issueKeys: (o as TriageToolOutput).groups.flatMap((g) => g.issueKeys), detail: `${(o as TriageToolOutput).groups.length} safe groups (${(o as TriageToolOutput).enqueued} newly queued), ${(o as TriageToolOutput).rejected.length} rejections` }),
      after: (o) => logSkipped(logger, target.repo, (o as TriageToolOutput).rejected),
    });
    const scouted = await call<ScoutResult>(scout, { projectKey: target.sonarProjectKey });
    out(`SCOUT    ${scouted.issues.length} open issues read from demo/sonar-issues.json (recorded, not live) through the real SonarClient`);
    const triaged = await call<TriageToolOutput>(triage, { target: target.repo, projectKey: target.sonarProjectKey, issues: scouted.issues });
    const allowed = triaged.groups.length + triaged.rejected.filter((r) => r.reason === "group already handled").length;
    out(`TRIAGE   ${plural(allowed, "group")} on the allowlist within the caps (rules.json), ${triaged.enqueued} newly queued, ${triaged.rejected.filter((r) => r.reason !== "group already handled").length} rejected`);

    // One issue at a time, six steps each; the next one starts when the last is final.
    const total = ledger.list({ target: target.repo }).length;
    for (let guard = 0; guard < total * 4 + 8; guard++) {
      const next = ledger.list({ target: target.repo }).find((g) => !isFinal(g));
      if (next === undefined) break;
      if (next.state === "queued" || next.state === "fixing") {
        await fixer.run(target.repo, 1);
        const after = ledger.get(next.key)!;
        if (isFinal(after)) {
          await narrator.report(next.key, after.state === "rejected" ? "COMMIT" : "FIX", after.state === "rejected" ? "REJECTED" : "GAVE UP", after.reason ?? after.state);
          continue;
        }
      }
      await verifier.run(target.repo, 1);
    }

    const groups = ledger.list({ target: target.repo });
    const openLeft = groups.filter((g) => !isFinal(g));
    if (openLeft.length > 0) throw new Error(`${openLeft.length} issue(s) did not finish`);
    logger.log({ agent: "shift", target: "-", step: "shift_end", outcome: "ok", detail: `${plural(groups.length, "issue")} finished` });
    await makeReport();
    const summary = summarize(groups, prs.list().length, started, reportRel);
    printSummary(out, groups, summary, groups.filter((g) => (g.retries ?? 0) > 0), reportRel, rel(layout.prFile));
    cleanup();
    return { exitCode: 0, interrupted: false, ...(point === undefined ? {} : { resumed: point }), ...(alreadyComplete ? { alreadyComplete } : {}), summary };
  } catch (error) {
    cleanup();
    if (error instanceof DemoInterrupted) {
      out(`(simulated kill after step line ${error.after}: the process stops here, as if killed; run the demo again to resume)`);
      return { exitCode: 130, interrupted: true, ...(point === undefined ? {} : { resumed: point }) };
    }
    const message = error instanceof Error ? error.message : String(error);
    logger.log({ agent: "shift", target: "-", step: "shift_end", outcome: "error", detail: message });
    out(`demo failed: ${message}`);
    return { exitCode: 1, interrupted: false };
  }
}

/** `npm run demo:reset`: deletes `.demo/` and nothing else. */
export function runDemoReset(options: { cwd?: string; root?: string; out?: (line: string) => void } = {}): number {
  const out = options.out ?? ((line: string) => console.log(line));
  const layout = demoLayout({ root: options.root ?? defaultRoot(), cwd: options.cwd ?? process.cwd() });
  out(resetDemo(layout) ? `deleted ${layout.dir}` : `nothing to delete: ${layout.dir} does not exist`);
  return 0;
}
