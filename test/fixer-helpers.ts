import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fixer, type FixerDeps } from "../src/agents/fixer.js";
import { CheckoutManager } from "../src/git/checkouts.js";
import { WorktreeManager } from "../src/git/worktrees.js";
import { RunLogger } from "../src/log/run-logger.js";
import type { FetchLike } from "../src/sonar/client.js";
import { FileGroupLedger, type NewGroup } from "../src/state/ledger.js";
import type { WorkerOutcome, WorkerRunInput, WorkerSpec } from "../src/worker/profile.js";
import { WorkerStateStore } from "../src/worker/state.js";
import { FABRIC, fakeGit, type Handler } from "./git-helpers.js";
import { readJsonl, rules } from "./helpers.js";

export const NUMSTAT_OK = "1\t1\tsrc/util/misc.ts\n";

export function spec(id: "primary" | "fallback", model: string, extra: Partial<WorkerSpec> = {}): WorkerSpec {
  return { id, kind: "tirion", command: "tirion", baseArgs: [], extraArgs: [], model, timeoutMs: 900_000, needsOllama: id === "fallback", ...extra };
}

export const PRIMARY = spec("primary", "claude-sonnet");
export const FALLBACK = spec("fallback", "gemma4:12b");

export const done = (answer: string, extra: Partial<WorkerOutcome> = {}): WorkerOutcome => ({
  status: "succeeded",
  exitCode: 0,
  stdout: "",
  stderr: "",
  answer,
  durationMs: 1200,
  ...extra,
});

export const failed = (stderr: string, extra: Partial<WorkerOutcome> = {}): WorkerOutcome => ({
  status: "failed",
  exitCode: 1,
  stdout: "",
  stderr,
  answer: "",
  durationMs: 50,
  ...extra,
});

export const FIXED = done("Edited the file.\nRESULT: fixed — used Number.parseInt");
export const LIMITED = failed("Claude Code stopped before it answered: provider stream failed");

export type Script = (call: WorkerRunInput, n: number) => WorkerOutcome | Promise<WorkerOutcome>;

export type HarnessOptions = {
  script: Script;
  /** Output of `git diff --cached --numstat`. */
  numstat?: string;
  /** Fallback profile on (default) or off. */
  fallback?: boolean;
  ollama?: () => boolean;
  gitOverrides?: Record<string, Handler>;
  groupExtra?: Partial<NewGroup>;
  backoffMinutes?: number[];
  /** Reuse the directory, ledger and state of an earlier harness: a restart. */
  restartOf?: { dir: string; fake: { registered: Set<string> } };
  sleep?: (ms: number) => Promise<void>;
  rulesExtra?: Partial<FixerDeps["rules"]>;
};

export function harness(options: HarnessOptions) {
  const dir = options.restartOf?.dir ?? mkdtempSync(join(tmpdir(), "nc-fixer-"));
  const numstat = { value: options.numstat ?? NUMSTAT_OK };
  const fake = fakeGit({ "-c": () => numstat.value, ...options.gitOverrides });
  for (const path of options.restartOf?.fake.registered ?? []) fake.registered.add(path);
  const logger = new RunLogger(join(dir, "runs"));
  const checkouts = new CheckoutManager({ git: fake.git, logger, workdirDir: join(dir, "workdir") });
  const worktrees = new WorktreeManager({ git: fake.git, logger, checkouts, worktreesDir: join(dir, "worktrees") });
  const ledger = new FileGroupLedger(join(dir, "groups.json"));
  const key = "g1";
  if (options.restartOf === undefined) {
    ledger.enqueue({
      key,
      target: FABRIC.repo,
      rule: "typescript:S7773",
      files: ["src/util/misc.ts"],
      issueKeys: ["g1-i1"],
      lines: 3,
      issues: [{ key: "g1-i1", startLine: 10, endLine: 12, message: "Use Number.parseInt instead of the global" }],
      ...options.groupExtra,
    });
  }
  const state = new WorkerStateStore(join(dir, "worker.json"));
  const runs: WorkerRunInput[] = [];
  let calls = 0;
  const runner = async (input: WorkerRunInput) => {
    runs.push(input);
    return options.script(input, calls++);
  };
  let clock = Date.parse("2026-12-21T00:00:00Z");
  const sleeps: number[] = [];
  const sleep = options.sleep ?? (async (ms: number) => {
    sleeps.push(ms);
    clock += ms;
  });
  const fetchFn: FetchLike = async (url) => {
    if (url === "http://ollama/api/tags" && (options.ollama?.() ?? true)) return { ok: true, status: 200, json: async () => ({ models: [] }) };
    throw new Error("connect ECONNREFUSED");
  };
  const fixer = new Fixer({
    logger,
    ledger,
    worktrees,
    git: fake.git,
    runner,
    state,
    workers: { primary: PRIMARY, fallback: options.fallback === false ? undefined : FALLBACK },
    rules: { ...rules, ruleNames: { "typescript:S7773": "Prefer Number static properties" }, ...options.rulesExtra },
    fetch: fetchFn,
    targets: [FABRIC],
    config: { backoffMinutes: options.backoffMinutes ?? [1, 5, 15, 30], fallbackAfterFailures: 2, fallbackProbeMinutes: 30, ollamaBaseUrl: "http://ollama" },
    sleep,
    now: () => clock,
  });
  return {
    dir,
    fixer,
    fake,
    ledger,
    state,
    runs,
    sleeps,
    numstat,
    key,
    advance: (ms: number) => {
      clock += ms;
    },
    clock: () => clock,
    rows: () => readJsonl(join(dir, "runs")),
    group: () => ledger.get(key)!,
    commands: () => fake.commands(),
  };
}
