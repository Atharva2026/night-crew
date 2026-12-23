import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { parseLogFormats, type LogFormat } from "../log/formats.js";
import { resolveTimeZone } from "../report/zone.js";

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
  /** Optional absolute paths that override binary lookup (GIT_BIN, TIRION_BIN, CLAUDE_BIN, GH_BIN). */
  gitBin: string | undefined;
  tirionBin: string | undefined;
  claudeBin: string | undefined;
  ghBin: string | undefined;
  /** Wall-clock limit of each install, test and lint command the Verifier runs. */
  verifyTimeoutMs: number;
  /** How long the Verifier waits for SonarQube Cloud to analyse a pull request. */
  sonarAnalysisTimeoutMs: number;
  /** Waits (minutes) after consecutive GitHub or SonarQube network errors; the last value repeats. */
  networkBackoffMinutes: number[];
  /** Network waits in a row before a group is skipped as `network_unavailable`. */
  networkMaxWaits: number;
  /** The run stops cleanly when the disk has less free space than this. */
  minFreeDiskBytes: number;
  /** One shared dependency store (pnpm store, npm cache) for every worktree. */
  storeDir: string;
  /** The store is deleted after a target when it grows past this. */
  storeMaxBytes: number;
  /** The run stops cleanly once a night's notional worker cost reaches this (USD). */
  maxCostUsd: number;
  /** Tries per issue group in total: the first one plus the retries after a failure. */
  maxAttemptsPerIssue: number;
  /** Consecutive real failures (transient waits do not count) that trip the circuit breaker. */
  circuitBreakerFailures: number;
  /** A night's circuit breaker cools down this long (ms) before it tries again, at most twice; the third trip ends the night. */
  circuitBreakerCooldownMs: number;
  /** In a night, one pass lets the Fixer take at most this many groups before the Verifier opens their PRs. */
  fixBatchSize: number;
  /** The run stops cleanly this long after the night's first start. */
  maxWallClockMs: number;
  /** Where the Reporter posts its clock-out message. Optional: unset skips it. A secret; never logged or reported. */
  discordWebhookUrl: string | undefined;
  /** Where the report files are served from, for the link in the message. Unset links the local file. */
  reportBaseUrl: string | undefined;
  /** The learning playbook (an Omega memory file). Unset: `<OMEGA_HOME>/night-crew/playbook.memory.json`, so it persists between nights. */
  playbookFile: string | undefined;
  /** The fallback (local model) worker's preflight may take this long: a cold start of the local model is slow. */
  fallbackPreflightTimeoutMs: number;
  /** `shift` re-polls SonarQube this often once every queue is empty. */
  pollMs: number;
  /** `shift` waits this long before another round when a round ended in failures. */
  shiftRetryMs: number;
  /** The formats of the night's final log files (`LOG_FORMAT`). `runs/<date>.jsonl` is always kept as the working log. */
  logFormats: LogFormat[];
  /** The IANA zone the HTML and Markdown reports show times in (`REPORT_TIME_ZONE`). The logs and exports stay UTC. */
  reportTimeZone: string;
};

export type EnvMap = Record<string, string | undefined>;

const GIB = 1024 ** 3;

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

function positiveInteger(name: string, value: string | undefined, fallback: number): number {
  const n = positiveNumber(name, value, fallback);
  if (!Number.isInteger(n)) throw new Error(`${name} must be a positive integer (got "${nonEmpty(value)}")`);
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
  const workdirDir = path("WORKDIR_DIR", "workdir");
  return {
    sonarBaseUrl: stripTrailingSlashes(nonEmpty(env.SONAR_BASE_URL) ?? "https://sonarcloud.io"),
    sonarOrg: nonEmpty(env.SONAR_ORG) ?? "atharva2026",
    sonarToken: nonEmpty(env.SONAR_TOKEN),
    targetsFile: path("TARGETS_FILE", "targets.json"),
    rulesFile: path("RULES_FILE", "rules.json"),
    stateDir: path("STATE_DIR", "state"),
    runsDir: path("RUNS_DIR", "runs"),
    workdirDir,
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
    ghBin: nonEmpty(env.GH_BIN),
    verifyTimeoutMs: Math.round(positiveNumber("VERIFY_TIMEOUT_MINUTES", env.VERIFY_TIMEOUT_MINUTES, 20) * 60_000),
    sonarAnalysisTimeoutMs: Math.round(positiveNumber("SONAR_ANALYSIS_TIMEOUT_MINUTES", env.SONAR_ANALYSIS_TIMEOUT_MINUTES, 20) * 60_000),
    networkBackoffMinutes: positiveList("NETWORK_BACKOFF_MINUTES", env.NETWORK_BACKOFF_MINUTES, [1, 5, 15]),
    networkMaxWaits: Math.round(positiveNumber("NETWORK_MAX_WAITS", env.NETWORK_MAX_WAITS, 12)),
    minFreeDiskBytes: Math.round(positiveNumber("MIN_FREE_DISK_GIB", env.MIN_FREE_DISK_GIB, 4) * GIB),
    storeDir: path("STORE_DIR", join(workdirDir, "store")),
    storeMaxBytes: Math.round(positiveNumber("STORE_MAX_GIB", env.STORE_MAX_GIB, 8) * GIB),
    maxCostUsd: positiveNumber("MAX_COST_PER_NIGHT", env.MAX_COST_PER_NIGHT, 15),
    maxAttemptsPerIssue: Math.round(positiveNumber("MAX_ATTEMPTS_PER_ISSUE", env.MAX_ATTEMPTS_PER_ISSUE, 3)),
    circuitBreakerFailures: Math.round(positiveNumber("CIRCUIT_BREAKER_FAILURES", env.CIRCUIT_BREAKER_FAILURES, 5)),
    circuitBreakerCooldownMs: Math.round(positiveNumber("CIRCUIT_BREAKER_COOLDOWN_MINUTES", env.CIRCUIT_BREAKER_COOLDOWN_MINUTES, 15) * 60_000),
    fixBatchSize: positiveInteger("FIX_BATCH_SIZE", env.FIX_BATCH_SIZE, 10),
    maxWallClockMs: Math.round(positiveNumber("MAX_WALL_CLOCK_HOURS", env.MAX_WALL_CLOCK_HOURS, 9) * 3_600_000),
    discordWebhookUrl: nonEmpty(env.DISCORD_WEBHOOK_URL),
    reportBaseUrl: nonEmpty(env.REPORT_BASE_URL) === undefined ? undefined : stripTrailingSlashes(nonEmpty(env.REPORT_BASE_URL) as string),
    playbookFile: nonEmpty(env.PLAYBOOK_FILE) === undefined ? undefined : path("PLAYBOOK_FILE", ""),
    fallbackPreflightTimeoutMs: Math.round(positiveNumber("FALLBACK_PREFLIGHT_TIMEOUT_SECONDS", env.FALLBACK_PREFLIGHT_TIMEOUT_SECONDS, 600) * 1000),
    pollMs: Math.round(positiveNumber("SONAR_POLL_MINUTES", env.SONAR_POLL_MINUTES, 30) * 60_000),
    shiftRetryMs: Math.round(positiveNumber("SHIFT_RETRY_MINUTES", env.SHIFT_RETRY_MINUTES, 5) * 60_000),
    logFormats: parseLogFormats(env.LOG_FORMAT, "LOG_FORMAT"),
    reportTimeZone: resolveTimeZone(env.REPORT_TIME_ZONE),
  };
}
