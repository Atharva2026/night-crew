import { DEFAULT_PAUSE_MS, runDemo, runDemoReset, type DemoOptions } from "./run.js";

export const DEMO_USAGE = "usage: night-crew demo [--live] [--pause-ms N]\n       night-crew demo-reset";

export type DemoArgs = { live: boolean; pauseMs: number };

/** `--live` and `--pause-ms N` (a whole number of milliseconds, 0 or more). Anything else is an error. */
export function parseDemoArgs(argv: readonly string[]): DemoArgs {
  let live = false;
  let pauseMs = DEFAULT_PAUSE_MS;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--live") {
      live = true;
    } else if (flag === "--pause-ms") {
      const value = argv[i + 1];
      if (value === undefined || !/^\d{1,7}$/.test(value)) throw new Error(`--pause-ms needs a whole number of milliseconds (got ${value ?? "nothing"})`);
      pauseMs = Number(value);
      i++;
    } else {
      throw new Error(`unknown argument: ${flag}`);
    }
  }
  return { live, pauseMs };
}

export type DemoCliOptions = Pick<DemoOptions, "cwd" | "root" | "out" | "env" | "proc" | "sleep" | "stopAfter" | "now"> & { err?: (line: string) => void };

/** `night-crew demo [--live] [--pause-ms N]` and `night-crew demo-reset`. Returns the exit code. */
export async function runDemoCli(command: "demo" | "demo-reset", argv: readonly string[], options: DemoCliOptions = {}): Promise<number> {
  const err = options.err ?? ((line: string) => console.error(line));
  try {
    if (command === "demo-reset") {
      if (argv.length > 0) throw new Error(`demo-reset takes no arguments (got ${argv.join(" ")})`);
      return runDemoReset({ ...(options.cwd ? { cwd: options.cwd } : {}), ...(options.root ? { root: options.root } : {}), ...(options.out ? { out: options.out } : {}) });
    }
    const { live, pauseMs } = parseDemoArgs(argv);
    const { cwd, root, out, env, proc, sleep, stopAfter, now } = options;
    const seams = { ...(cwd ? { cwd } : {}), ...(root ? { root } : {}), ...(out ? { out } : {}), ...(env ? { env } : {}), ...(proc ? { proc } : {}), ...(sleep ? { sleep } : {}), ...(stopAfter === undefined ? {} : { stopAfter }), ...(now ? { now } : {}) };
    return (await runDemo({ ...seams, live, pauseMs })).exitCode;
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n${DEMO_USAGE}`);
    return 2;
  }
}
