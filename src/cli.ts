import { join } from "node:path";
import { loadConfig, readEnvFile, type Config, type EnvMap } from "./config/env.js";
import { activeNightDate } from "./state/night.js";
import { loadRules } from "./config/rules.js";
import { loadTargets } from "./config/targets.js";
import { RunLogger } from "./log/run-logger.js";
import { installSignalReporter, type SignalProcess } from "./report/signals.js";
import { reportNight, runShift, type ShiftControl, type ShiftOptions, type ShiftSummary } from "./shift.js";
import { reportPaths, writeReport } from "./report/reporter.js";
import { removeShiftLock, shiftIsRunning, type KillFn } from "./state/lock.js";
import type { FetchLike } from "./sonar/client.js";
import { runDemoCli, type DemoCliOptions } from "./demo/cli.js";

export type CliIo = { out: (line: string) => void; err: (line: string) => void };

export type CliOptions = {
  env?: EnvMap;
  cwd?: string;
  io?: CliIo;
  fetch?: FetchLike;
  now?: () => Date;
  /** Same as `--dry-run`. */
  dryRun?: boolean;
  /** Receives SIGINT and SIGTERM during a shift. Defaults to the real process. */
  proc?: SignalProcess;
  /** Checks whether a pid is alive for `report`'s running-shift check. Defaults to `process.kill(pid, 0)`. */
  kill?: KillFn;
  /** Seams of `demo` and `demo-reset`: where `.demo/` goes, the output and the pacing. */
  demo?: DemoCliOptions;
  /** Seams for git, the worker, gh, the commands, the disk and waiting; tests inject fakes. */
  shift?: Partial<Pick<ShiftOptions, "git" | "worker" | "sleep" | "now" | "gh" | "commands" | "commandPath" | "freeBytes">>;
};

const USAGE =
  "usage: night-crew shift [--date YYYY-MM-DD] [--only-target owner/name] [--max-hours N] [--dry-run] [--no-verify] [--retry-gave-up]\n" +
  "       night-crew fix-one --target owner/name [--limit N] [--dry-run] [--no-verify] [--retry-gave-up]\n" +
  "       night-crew report [--date YYYY-MM-DD] [--no-discord]\n" +
  "       night-crew demo [--live] [--pause-ms N]\n" +
  "       night-crew demo-reset";

export type CliArgs = {
  command: string | undefined;
  date: string | undefined;
  target: string | undefined;
  dryRun: boolean;
  limit?: number | undefined;
  /** Present (true) with `--retry-gave-up`. */
  retryGaveUp?: boolean;
  /** Present (true) with `--no-verify`: the Verifier does not run, fixed groups stay in `verifying`. */
  noVerify?: boolean;
  /** Present (true) with `--no-discord`: `report` writes the files and posts nothing. */
  noDiscord?: boolean;
  /** `--max-hours N`: the wall-clock budget of the night, overriding MAX_WALL_CLOCK_HOURS. */
  maxHours?: number;
};

function positiveHours(value: string): number {
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) throw new Error(`--max-hours must be a positive number (got ${value})`);
  return hours;
}

export function parseArgs(argv: string[]): CliArgs {
  const [command, ...rest] = argv;
  let date: string | undefined;
  let target: string | undefined;
  let dryRun = false;
  let limit: number | undefined;
  let retryGaveUp = false;
  let noVerify = false;
  let noDiscord = false;
  let maxHours: number | undefined;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (flag === "--dry-run") {
      dryRun = true;
    } else if (flag === "--retry-gave-up") {
      retryGaveUp = true;
    } else if (flag === "--no-verify") {
      noVerify = true;
    } else if (flag === "--no-discord") {
      noDiscord = true;
    } else if ((flag === "--date" || flag === "--target" || flag === "--only-target" || flag === "--limit" || flag === "--max-hours") && value !== undefined && !value.startsWith("--")) {
      if (flag === "--date") date = value;
      else if (flag === "--target" || flag === "--only-target") target = value;
      else if (flag === "--max-hours") maxHours = positiveHours(value);
      else {
        if (!/^[1-9]\d*$/.test(value)) throw new Error(`--limit must be a positive integer (got ${value})`);
        limit = Number(value);
      }
      i++;
    } else {
      throw new Error(`unknown or incomplete argument: ${flag}`);
    }
  }
  if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`--date must be YYYY-MM-DD (got ${date})`);
  return { command, date, target, dryRun, ...(limit === undefined ? {} : { limit }), ...(retryGaveUp ? { retryGaveUp } : {}), ...(noVerify ? { noVerify } : {}), ...(noDiscord ? { noDiscord } : {}), ...(maxHours === undefined ? {} : { maxHours }) };
}

/**
 * Omega encrypts its run store and tool journal with a key kept under OMEGA_HOME (default ~/.omega).
 * Unless the caller chose a key or a home, keep it in the project's gitignored .omega/ so an
 * unattended shift needs nothing outside the checkout.
 */
export function ensureOmegaHome(env: EnvMap, cwd: string): void {
  for (const name of ["OMEGA_HOME", "OMEGA_STORE_KEY"]) {
    const value = env[name]?.trim();
    if (value && !process.env[name]) process.env[name] = value;
  }
  if (!process.env.OMEGA_HOME && !process.env.OMEGA_STORE_KEY) process.env.OMEGA_HOME = join(cwd, ".omega");
}

/** Runs the CLI and returns the process exit code. */
export async function runCli(argv: string[], options: CliOptions = {}): Promise<number> {
  const io: CliIo = options.io ?? { out: (l) => console.log(l), err: (l) => console.error(l) };
  const cwd = options.cwd ?? process.cwd();
  // The offline demo has its own flags and its own work dir (.demo/); it never reads the shift's config.
  if (argv[0] === "demo" || argv[0] === "demo-reset") return runDemoCli(argv[0], argv.slice(1), { cwd, out: io.out, err: io.err, ...options.demo });
  try {
    const args = parseArgs(argv);
    if (args.command === "report") return await runReport(args, options, io, cwd);
    const fixOne = args.command === "fix-one";
    if (args.command !== "shift" && !fixOne) {
      io.err(USAGE);
      return 2;
    }
    if (fixOne && args.target === undefined) throw new Error("fix-one needs --target owner/name");
    if (!fixOne && args.limit !== undefined) throw new Error("--limit only applies to fix-one");
    if (fixOne && args.maxHours !== undefined) throw new Error("--max-hours only applies to shift");
    const env = options.env ?? { ...readEnvFile(join(cwd, ".env")), ...process.env };
    const loaded = loadConfig(env, cwd);
    const config = args.maxHours === undefined ? loaded : { ...loaded, maxWallClockMs: Math.round(args.maxHours * 3_600_000) };
    ensureOmegaHome(env, cwd);
    const { targets, organization } = loadTargets(config.targetsFile);
    const selected = args.target === undefined ? targets : targets.filter((t) => t.repo === args.target);
    if (selected.length === 0) throw new Error(`no target named ${args.target} in ${config.targetsFile}`);
    const now = options.now ?? (() => new Date());
    const dry = args.dryRun || options.dryRun === true;
    const night = !fixOne && !dry;
    // Only an unattended night continues a running one; fix-one and dry runs take --date or today's UTC date.
    const day = resolveNightDate(args.date, night, config, options);
    // The log files are named by the night's date, not by the clock of each line, so a night dated tomorrow that starts
    // this evening, or one that runs past midnight UTC, never writes into another night's runs/<date>.jsonl.
    // fix-one and dry runs use the same rule (their own `day`): they leave the files of the clock's day alone, and
    // the report that follows a fix-one reads the very file it wrote to.
    const logger = new RunLogger(config.runsDir, now, day);
    // A finished pass of one date is reused by design; every manual fix-one run is its own pass.
    const date = fixOne ? `${day}-fix-one-${now().getTime()}` : day;
    const control: ShiftControl = {};
    const stopListening = dry
      ? undefined
      : installSignalReporter({
          proc: options.proc ?? process,
          logger,
          control,
          report: () => reportNight({ config, logger, ...(options.fetch ? { fetch: options.fetch } : {}) }, day),
          unlock: () => removeShiftLock(config.stateDir),
        });
    let summary: ShiftSummary;
    try {
      summary = await runShift({
      config: { ...config, sonarOrg: env.SONAR_ORG ? config.sonarOrg : organization },
      targets: selected,
      knownTargets: targets,
      rules: loadRules(config.rulesFile),
      logger,
      date,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      dryRun: dry,
      control,
      ...(args.retryGaveUp ? { retryGaveUp: true } : {}),
      ...(args.noVerify ? { noVerify: true } : {}),
      ...(night ? { night: { announce: io.out } } : {}),
      ...(fixOne ? { maxPasses: 1, fixLimit: args.limit ?? 1 } : {}),
      ...options.shift,
      });
    } finally {
      stopListening?.();
    }
    io.out(formatSummary(summary));
    return 0;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/**
 * The date of the night this invocation works on: `--date`, else the night that is still running (a restart without
 * --date continues it; its date is the one it began on, even past midnight UTC), else today's UTC date.
 */
function resolveNightDate(date: string | undefined, resume: boolean, config: Config, options: CliOptions): string {
  if (date !== undefined) return date;
  const now = options.now ?? (() => new Date());
  const resumable = resume ? activeNightDate(config.stateDir, (options.shift?.now ?? (() => now().getTime()))(), config.maxWallClockMs) : undefined;
  return resumable ?? now().toISOString().slice(0, 10);
}

/** `night-crew report`: rebuilds the night's report files from the log and the ledger, and posts the Discord message. */
async function runReport(args: CliArgs, options: CliOptions, io: CliIo, cwd: string): Promise<number> {
  if (args.target !== undefined || args.limit !== undefined || args.dryRun || args.maxHours !== undefined) throw new Error("report only takes --date and --no-discord");
  const env = options.env ?? { ...readEnvFile(join(cwd, ".env")), ...process.env };
  const config = loadConfig(env, cwd);
  const now = options.now ?? (() => new Date());
  // Without --date the report is of the night still running (it may have begun the day before), else of today.
  const date = resolveNightDate(args.date, true, config, options);
  const logger = new RunLogger(config.runsDir, now, date);
  const result = await writeReport({
    date,
    runsDir: config.runsDir,
    stateDir: config.stateDir,
    webhookUrl: config.discordWebhookUrl,
    baseUrl: config.reportBaseUrl,
    logger,
    secrets: [config.sonarToken],
    discord: args.noDiscord !== true,
    running: shiftIsRunning(config.stateDir, date, options.kill),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const paths = reportPaths(config.runsDir, date);
  io.out(`report for ${date}: ${paths.markdown} and ${paths.html} (discord: ${result.discord.state}${result.discord.detail === "" ? "" : `, ${result.discord.detail}`})`);
  return 0;
}

export function formatSummary(summary: ShiftSummary): string {
  const lines = summary.outcomes.map((o) => `${o.target}: ${o.outcome} after ${o.passes} pass(es)${o.retried ? " (retry)" : ""}`);
  if (summary.stopped !== undefined) lines.push(`stopped cleanly: the disk is nearly full; see ${summary.stopped.report}`);
  return lines.join("\n");
}
