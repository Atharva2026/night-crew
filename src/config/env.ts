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
    ollamaBaseUrl: nonEmpty(env.OLLAMA_BASE_URL) ?? "http://localhost:11434",
    anthropicApiKeyConfigured: nonEmpty(env.ANTHROPIC_API_KEY) !== undefined,
  };
}
