import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fixedPath, resolveToolBinary } from "../config/binaries.js";

export type CommandRequest = {
  /** A shell command line from targets.json (install, test or lint). */
  command: string;
  cwd: string;
  timeoutMs: number;
  env: Record<string, string>;
};

export type CommandResult = {
  exitCode: number;
  /** The tail of stdout and stderr together. */
  output: string;
  durationMs: number;
  timedOut: boolean;
};

/** Runs one command in a worktree. Tests inject a fake. */
export type CommandRunner = (request: CommandRequest) => Promise<CommandResult>;

/** The most output kept per command. */
const OUTPUT_CAP = 400_000;

/** `/bin/sh` is the only program started by name; everything else is found through the fixed PATH in `env`. */
const SHELL = "/bin/sh";

/** The real runner: `/bin/sh -c`, its own process group, killed as a group when the timeout passes. */
export function createCommandRunner(): CommandRunner {
  return (request) =>
    new Promise((resolve) => {
      const started = performance.now();
      let output = "";
      let timedOut = false;
      const child = spawn(SHELL, ["-c", request.command], { cwd: request.cwd, env: request.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const keep = (chunk: Buffer) => {
        output += chunk.toString("utf8");
        if (output.length > OUTPUT_CAP * 2) output = output.slice(-OUTPUT_CAP);
      };
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, request.timeoutMs);
      const done = (exitCode: number, extra = "") => {
        clearTimeout(timer);
        resolve({ exitCode, output: `${output}${extra}`.slice(-OUTPUT_CAP), durationMs: Math.round(performance.now() - started), timedOut });
      };
      child.once("error", (error) => done(127, `\n${error.message}`));
      child.once("close", (code, signal) => done(code ?? (signal === null ? 1 : 128)));
    });
}

/** The first word of a command line: the program it starts. */
export function programOf(command: string): string {
  return command.trim().split(/\s+/)[0] ?? "";
}

/** Directories a command may search: those of its resolved program and of node, plus the fixed system ones. */
export function commandPath(commands: readonly string[], configured: Record<string, string | undefined> = {}): string {
  const programs = [...new Set(commands.map(programOf).filter((p) => p !== "" && !["sh", "cd", "echo", "true", "test"].includes(p)))];
  const resolved = programs.map((program) => resolveToolBinary(program, configured[program]));
  return fixedPath(...resolved, process.execPath);
}

/**
 * The environment of an install, test or lint run: host identity variables, the fixed PATH, no secrets,
 * CI mode, and every cache pointed at the one shared store so worktrees do not each download the world.
 */
export function commandEnv(storeDir: string, path: string, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["HOME", "USER", "LOGNAME", "TMPDIR"]) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    ...env,
    PATH: path,
    CI: "true",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    npm_config_cache: join(storeDir, "npm"),
    npm_config_store_dir: join(storeDir, "pnpm"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    COREPACK_HOME: join(storeDir, "corepack"),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    YARN_CACHE_FOLDER: join(storeDir, "yarn"),
  };
}

const FLAT_CONFIG_NAMES = ["eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts", "eslint.config.mts", "eslint.config.cts"];

/**
 * Extra environment for a target's lint command. ESLint looks for a config in the parent folders too, and a target's
 * worktree sits inside night-crew's own checkout, whose flat config ignores `worktrees/`. A target without an
 * `eslint.config.*` of its own is therefore linted with flat config turned off, so only its own eslintrc counts.
 * A target with its own flat config is left alone.
 */
export function lintEnv(cwd: string): Record<string, string> {
  return FLAT_CONFIG_NAMES.some((name) => existsSync(join(cwd, name))) ? {} : { ESLINT_USE_FLAT_CONFIG: "false" };
}
