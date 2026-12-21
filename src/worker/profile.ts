import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type JsonObject,
} from "@future-agi/omega-core";
import { fixedPath, resolveToolBinary } from "../config/binaries.js";
import type { CliWorker, Config } from "../config/env.js";

/** One way to run a worker: a command, its model, and how long an attempt may take. */
export type WorkerSpec = {
  /** "primary" or "fallback"; the ledger and the logs name the worker by this. */
  id: string;
  kind: CliWorker;
  command: string;
  /** Arguments placed before everything else. Empty for a real worker; a fake command uses it for its script path. */
  baseArgs: string[];
  /** Arguments added after the standard ones and before the prompt. */
  extraArgs: string[];
  /** The model that answers, for the ledger and the morning report. */
  model: string;
  timeoutMs: number;
  /** True when the worker needs the local Ollama server, so it is skipped while Ollama is down. */
  needsOllama: boolean;
};

/** Ollama flags of the fallback. The 1800 is Tirion's own timeout in seconds. */
export const FALLBACK_ARGS = ["--build-provider-profile", "ollama", "--build-base-model", "gemma4:12b", "--no-memory-auto-save", "--timeout", "1800"];
export const FALLBACK_TIMEOUT_MS = 30 * 60_000;
export const PRIMARY_MODEL = "claude-subscription";

export type WorkerOverride = Partial<Pick<WorkerSpec, "kind" | "command" | "baseArgs" | "extraArgs" | "model" | "needsOllama">> & { timeoutMinutes?: number };

/** `workers.json`: overrides for the two profiles. `"fallback": null` turns the fallback off. */
export type WorkersFile = { primary?: WorkerOverride; fallback?: WorkerOverride | null };

export type WorkerList = { primary: WorkerSpec; fallback: WorkerSpec | undefined };

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new Error(`workers.json: ${field} must be an array of strings`);
  return value as string[];
}

function parseOverride(raw: unknown, name: string): WorkerOverride {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`workers.json: ${name} must be an object or null`);
  const r = raw as Record<string, unknown>;
  const out: WorkerOverride = {};
  if (r.kind !== undefined) {
    if (r.kind !== "tirion" && r.kind !== "claude-code") throw new Error(`workers.json: ${name}.kind must be tirion or claude-code`);
    out.kind = r.kind;
  }
  for (const field of ["command", "model"] as const) {
    if (r[field] === undefined) continue;
    if (typeof r[field] !== "string" || r[field] === "") throw new Error(`workers.json: ${name}.${field} must be a non-empty string`);
    out[field] = r[field];
  }
  if (r.baseArgs !== undefined) out.baseArgs = stringArray(r.baseArgs, `${name}.baseArgs`);
  if (r.extraArgs !== undefined) out.extraArgs = stringArray(r.extraArgs, `${name}.extraArgs`);
  if (r.needsOllama !== undefined) {
    if (typeof r.needsOllama !== "boolean") throw new Error(`workers.json: ${name}.needsOllama must be a boolean`);
    out.needsOllama = r.needsOllama;
  }
  if (r.timeoutMinutes !== undefined) {
    if (typeof r.timeoutMinutes !== "number" || !(r.timeoutMinutes > 0)) throw new Error(`workers.json: ${name}.timeoutMinutes must be a positive number`);
    out.timeoutMinutes = r.timeoutMinutes;
  }
  return out;
}

export function parseWorkersFile(json: string): WorkersFile {
  const data: unknown = JSON.parse(json);
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("workers.json must be an object");
  const d = data as Record<string, unknown>;
  return {
    ...(d.primary === undefined ? {} : { primary: parseOverride(d.primary, "primary") }),
    ...(d.fallback === undefined ? {} : { fallback: d.fallback === null ? null : parseOverride(d.fallback, "fallback") }),
  };
}

function applyOverride(base: WorkerSpec, override: WorkerOverride | undefined): WorkerSpec {
  if (override === undefined) return base;
  const { timeoutMinutes, ...rest } = override;
  return { ...base, ...rest, ...(timeoutMinutes === undefined ? {} : { timeoutMs: Math.round(timeoutMinutes * 60_000) }) };
}

/**
 * The ordered worker profiles. Primary: the CLI worker the provider switch picked (`CLI_WORKER`), on the
 * Claude subscription with no extra flags. Fallback: Tirion on local Ollama. With `MODEL_PROVIDER=ollama`
 * the Ollama profile is the primary and there is no fallback. `workers.json` may override either.
 */
export function resolveWorkers(config: Pick<Config, "provider" | "cliWorker" | "workerTimeoutMs" | "workersFile">): WorkerList {
  if (config.provider === "anthropic") throw new Error('model provider "anthropic" is reserved for a later phase; use MODEL_PROVIDER=cli or ollama');
  const file = existsSync(config.workersFile) ? parseWorkersFile(readFileSync(config.workersFile, "utf8")) : {};
  const fallbackBase: WorkerSpec = {
    id: "fallback",
    kind: "tirion",
    command: "tirion",
    baseArgs: [],
    extraArgs: FALLBACK_ARGS,
    model: "gemma4:12b",
    timeoutMs: FALLBACK_TIMEOUT_MS,
    needsOllama: true,
  };
  if (config.provider === "ollama") {
    return { primary: applyOverride({ ...fallbackBase, id: "primary", timeoutMs: config.workerTimeoutMs }, file.primary), fallback: undefined };
  }
  const primaryBase: WorkerSpec = {
    id: "primary",
    kind: config.cliWorker,
    command: config.cliWorker === "tirion" ? "tirion" : "claude",
    baseArgs: [],
    extraArgs: [],
    model: PRIMARY_MODEL,
    timeoutMs: config.workerTimeoutMs,
    needsOllama: false,
  };
  return {
    primary: applyOverride(primaryBase, file.primary),
    fallback: file.fallback === null ? undefined : applyOverride(fallbackBase, file.fallback),
  };
}

/** Where a worker's final answer goes: beside the worktree, at `<worktree>/../<key>.answer.md`. */
export function answerPath(worktree: string, key: string): string {
  return join(dirname(worktree), `${key}.answer.md`);
}

export type WorkerArgsInput = { worktree: string; prompt: string; answerPath: string; sessionId?: string | undefined };

/** The command line after the program name. Tirion: `--cd ... --mode build --access workspace ... --prompt <task> -o <answer>`. */
export function buildWorkerArgs(spec: WorkerSpec, input: WorkerArgsInput): string[] {
  if (spec.kind === "claude-code") {
    return [...spec.baseArgs, "-p", input.prompt, "--permission-mode", "acceptEdits", ...spec.extraArgs];
  }
  return [
    ...spec.baseArgs,
    "--cd",
    input.worktree,
    "--mode",
    "build",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "allow-and-record",
    ...spec.extraArgs,
    ...(input.sessionId === undefined ? [] : ["--session-id", input.sessionId, "--resume-existing"]),
    "--prompt",
    input.prompt,
    "-o",
    input.answerPath,
  ];
}

export type WorkerRunInput = {
  spec: WorkerSpec;
  /** Group key, or a label such as `probe`; names the answer file. */
  key: string;
  worktree: string;
  prompt: string;
  /** Overrides the spec's timeout (the probe uses a short one). */
  timeoutMs?: number;
  /** Names the worker session of a group, so a later call (a Verifier retry) resumes it. Used by Tirion only. */
  sessionId?: string;
};

export type WorkerOutcome = {
  status: "succeeded" | "failed" | "timed_out" | "cancelled";
  exitCode: number;
  stdout: string;
  stderr: string;
  /** The answer file when the worker wrote one, else its stdout. */
  answer: string;
  durationMs: number;
};

/** Runs one worker attempt. Tests inject a fake. */
export type WorkerRunner = (input: WorkerRunInput) => Promise<WorkerOutcome>;

/**
 * The only host variables a worker sees. Tirion signs in through the local Claude Code CLI; no API keys exist.
 * USER is required: without it Tirion reports "This Claude plan is unavailable". LOGNAME and TMPDIR are harmless.
 * Never add a secret here (no ANTHROPIC_API_KEY, SONAR_TOKEN or GitHub token).
 */
export const WORKER_ENV_NAMES = ["HOME", "USER", "LOGNAME", "TMPDIR"] as const;

/**
 * The worker's environment: the host variables above, plus a PATH of only `path` (see `fixedPath`). The
 * host PATH is never inherited. Without `path` it is the fixed system directories alone.
 */
export function workerEnv(source: NodeJS.ProcessEnv = process.env, path: string = fixedPath()): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of WORKER_ENV_NAMES) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  env.PATH = path;
  return env;
}

/** Optional absolute paths of the worker programs (TIRION_BIN, CLAUDE_BIN). */
export type WorkerBinaries = { tirion?: string | undefined; claude?: string | undefined };

function configuredBinary(command: string, binaries: WorkerBinaries): string | undefined {
  if (command === "tirion") return binaries.tirion;
  if (command === "claude") return binaries.claude;
  return undefined;
}

let supervisorCount = 0;

/** Extra time the watchdog gives the sandbox's own timeout before it cancels the session. */
const WATCHDOG_GRACE_MS = 30_000;

/**
 * Omega cookbook recipe 52: a shell subagent profile run by a `SubagentSupervisor` whose sessions live
 * in `FileSubagentSessionStore` (state/subagents), inside a `LocalSandbox` rooted at the worktree with
 * `inheritEnv: false`. A watchdog cancels a session that outlives its timeout.
 */
export function createSupervisedRunner(options: { stateDir: string; supervisor?: SubagentSupervisor; binaries?: WorkerBinaries }): WorkerRunner {
  const resolved = new Map<string, string>(); // command name -> absolute path, looked up once
  const binaryFor = (command: string): string => {
    let path = resolved.get(command);
    if (path === undefined) {
      path = resolveToolBinary(command, configuredBinary(command, options.binaries ?? {}));
      resolved.set(command, path);
    }
    return path;
  };
  const supervisor =
    options.supervisor ??
    new SubagentSupervisor({
      store: new FileSubagentSessionStore(join(options.stateDir, "subagents", "sessions.json")),
      supervisorId: `night-crew-${process.pid}-${++supervisorCount}`, // one id per live supervisor in a process
    });
  let swept = false;

  return async (input) => {
    if (!swept) {
      swept = true;
      await supervisor.sweepStaleSessions("night-crew restarted");
    }
    const { spec } = input;
    const timeoutMs = input.timeoutMs ?? spec.timeoutMs;
    const out = answerPath(input.worktree, input.key);
    let command: string;
    try {
      command = binaryFor(spec.command);
    } catch (error) {
      return { status: "failed", exitCode: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error), answer: "", durationMs: 0 };
    }
    // The worker finds only its own program, node and the system directories, never the host PATH.
    const env = workerEnv(process.env, fixedPath(command, process.execPath));
    const sandbox = new LocalSandbox({ mode: "local", root: input.worktree, inheritEnv: false, env, network: "full", timeoutMs });
    const metadata: JsonObject = { group: input.key, worker: spec.id, model: spec.model };
    const profile = createShellSubagentProfile({
      id: `night-crew-${spec.kind}-${spec.id}`,
      name: `night-crew ${spec.kind} ${spec.id}`,
      command,
      args: buildWorkerArgs(spec, { worktree: input.worktree, prompt: input.prompt, answerPath: out, sessionId: input.sessionId }),
      env,
      timeoutMs,
      metadata,
    });
    rmSync(out, { force: true }); // an answer left by an earlier attempt must not pass for this one
    const started = performance.now();
    let watchdog: NodeJS.Timeout | undefined;
    try {
      const session = await supervisor.start({ task: `night-crew ${input.key}`, profile, sandbox, stdin: "", timeoutMs, env, metadata });
      watchdog = setTimeout(() => void supervisor.cancel(session.id, "watchdog: attempt outlived its timeout").catch(() => undefined), timeoutMs + WATCHDOG_GRACE_MS);
      const done = await supervisor.wait(session.id);
      const result = done.result;
      const stdout = result?.stdout ?? "";
      const written = existsSync(out) ? readFileSync(out, "utf8") : "";
      return {
        status: result?.status ?? "failed",
        exitCode: result?.exitCode ?? 1,
        stdout,
        stderr: result?.stderr ?? done.message ?? done.error ?? "",
        answer: written.trim() === "" ? stdout : written,
        durationMs: result?.durationMs ?? Math.round(performance.now() - started),
      };
    } finally {
      if (watchdog !== undefined) clearTimeout(watchdog);
      await sandbox.dispose();
    }
  };
}
