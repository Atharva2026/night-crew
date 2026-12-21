import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

export type ProviderKind = "cli" | "anthropic" | "ollama";
export type CliWorker = "tirion" | "claude-code";

export type Config = {
  sonarBaseUrl: string;
  sonarOrg: string;
  sonarToken: string | undefined;
  targetsFile: string;
  rulesFile: string;
  stateDir: string;
  runsDir: string;
  /** One clone per target lives here, as <owner>__<repo>. */
  workdirDir: string;
  /** One git worktree per issue group lives here, as <target>/<key>. */
  worktreesDir: string;
  provider: ProviderKind;
  cliWorker: CliWorker;
  ollamaBaseUrl: string;
  anthropicApiKeyConfigured: boolean;
  /** Optional JSON that overrides the primary and fallback worker profiles. A missing file means the defaults. */
  workersFile: string;
  /** Wall-clock limit of one primary worker attempt. */
  workerTimeoutMs: number;
  /** Waits (minutes) after consecutive transient failures; the last value repeats. */
  backoffMinutes: number[];
  /** Consecutive transient failures of the primary worker before switching to the fallback. */
  fallbackAfterFailures: number;
  /** While on the fallback, how often (minutes) to probe the primary with a tiny prompt. */
  fallbackProbeMinutes: number;
  /** Optional absolute paths that override binary lookup (GIT_BIN, TIRION_BIN, CLAUDE_BIN). */
  gitBin: string | undefined;
  tirionBin: string | undefined;
  claudeBin: string | undefined;
};

export type EnvMap = Record<string, string | undefined>;

const PROVIDERS: readonly ProviderKind[] = ["cli", "anthropic", "ollama"];
const WORKERS: readonly CliWorker[] = ["tirion", "claude-code"];

/** Reads a dotenv file; a missing file is an empty map. */
export function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  return parseEnv(readFileSync(path, "utf8")) as Record<string, string>;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/** Drops trailing slashes with a linear scan (a `/\/+$/` regex backtracks super-linearly on long slash runs). */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[], fallback: T): T {
  const v = nonEmpty(value);
  if (v === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(v)) {
    throw new Error(`${name} must be one of ${allowed.join(", ")} (got "${v}")`);
  }
  return v as T;
}

function positiveNumber(name: string, value: string | undefined, fallback: number): number {
  const v = nonEmpty(value);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number (got "${v}")`);
  return n;
}

function positiveList(name: string, value: string | undefined, fallback: number[]): number[] {
  const v = nonEmpty(value);
  if (v === undefined) return fallback;
  return v.split(",").map((part) => positiveNumber(name, part, 0));
}

/** Builds the typed config from an env map. Process env wins over the .env file. */
export function loadConfig(env: EnvMap, cwd: string = process.cwd()): Config {
  const path = (name: string, fallback: string): string => resolve(cwd, nonEmpty(env[name]) ?? fallback);
  return {
    sonarBaseUrl: stripTrailingSlashes(nonEmpty(env.SONAR_BASE_URL) ?? "https://sonarcloud.io"),
    sonarOrg: nonEmpty(env.SONAR_ORG) ?? "atharva2026",
    sonarToken: nonEmpty(env.SONAR_TOKEN),
    targetsFile: path("TARGETS_FILE", "targets.json"),
    rulesFile: path("RULES_FILE", "rules.json"),
    stateDir: path("STATE_DIR", "state"),
    runsDir: path("RUNS_DIR", "runs"),
    workdirDir: path("WORKDIR_DIR", "workdir"),
    worktreesDir: path("WORKTREES_DIR", "worktrees"),
    provider: oneOf("MODEL_PROVIDER", env.MODEL_PROVIDER, PROVIDERS, "cli"),
    cliWorker: oneOf("CLI_WORKER", env.CLI_WORKER, WORKERS, "tirion"),
    ollamaBaseUrl: stripTrailingSlashes(nonEmpty(env.OLLAMA_BASE_URL) ?? "http://127.0.0.1:11434"),
    anthropicApiKeyConfigured: nonEmpty(env.ANTHROPIC_API_KEY) !== undefined,
    workersFile: path("WORKERS_FILE", "workers.json"),
    workerTimeoutMs: Math.round(positiveNumber("WORKER_TIMEOUT_MINUTES", env.WORKER_TIMEOUT_MINUTES, 15) * 60_000),
    backoffMinutes: positiveList("WORKER_BACKOFF_MINUTES", env.WORKER_BACKOFF_MINUTES, [1, 5, 15, 30]),
    fallbackAfterFailures: Math.round(positiveNumber("FALLBACK_AFTER_FAILURES", env.FALLBACK_AFTER_FAILURES, 2)),
    fallbackProbeMinutes: positiveNumber("FALLBACK_PROBE_MINUTES", env.FALLBACK_PROBE_MINUTES, 30),
    gitBin: nonEmpty(env.GIT_BIN),
    tirionBin: nonEmpty(env.TIRION_BIN),
    claudeBin: nonEmpty(env.CLAUDE_BIN),
  };
}
