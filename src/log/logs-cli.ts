import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Config } from "../config/env.js";
import { exportLogs } from "./export.js";
import type { LogFormat } from "./formats.js";

/**
 * `night-crew logs --date YYYY-MM-DD --format parquet[,csv...] [--out dir]`: writes a past night's log in the chosen
 * formats, into `--out` (default the runs directory). The night's JSONL is only read, never changed. Returns the exit code.
 */
export function runLogs(args: { date?: string | undefined; format?: LogFormat[] | undefined; out?: string | undefined }, config: Config, cwd: string, io: { out: (line: string) => void; err: (line: string) => void }): number {
  if (args.date === undefined) throw new Error("logs needs --date YYYY-MM-DD");
  if (args.format === undefined) throw new Error("logs needs --format text,jsonl,json,csv,parquet (one or more, comma separated)");
  const source = join(config.runsDir, `${args.date}.jsonl`);
  if (!existsSync(source)) throw new Error(`no log for ${args.date}: ${source} does not exist`);
  const outDir = args.out === undefined ? config.runsDir : resolve(cwd, args.out);
  const result = exportLogs({ runsDir: config.runsDir, date: args.date, formats: args.format, outDir, secrets: [config.sonarToken, config.discordWebhookUrl] });
  let failed = false;
  for (const file of result.files) {
    if (file.state === "error") {
      failed = true;
      io.err(`${file.format}: ${file.path} was not written: ${file.error ?? "unknown error"}`);
    } else {
      io.out(`${file.format}: ${file.path} (${file.records} records${file.state === "working" ? ", the working log, unchanged" : ""})`);
    }
  }
  if (result.unreadable > 0) io.out(`${result.unreadable} unreadable line(s) of ${source} were skipped`);
  io.out("Times in the exports are UTC.");
  return failed ? 1 : 0;
}
