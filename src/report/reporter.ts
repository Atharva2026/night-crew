import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { RunLogger } from "../log/run-logger.js";
import type { FetchLike } from "../sonar/client.js";
import { Playbook, type PlaybookSnapshot } from "../playbook/playbook.js";
import { compare, loadPrevious, snapshotOf, snapshotPath, type Comparison } from "./compare.js";
import { computeReport, type ReportData } from "./compute.js";
import { buildMessage, postToDiscord, redact } from "./discord.js";
import { loadGroups, loadNight } from "./load.js";
import { renderHtml } from "./render-html.js";
import { renderMarkdown, type DiscordStatus } from "./render-md.js";

export type ReporterOptions = {
  date: string;
  runsDir: string;
  stateDir: string;
  webhookUrl?: string | undefined;
  /** Where `runs/<date>-report.html` is served from; unset links the local file. */
  baseUrl?: string | undefined;
  fetch?: FetchLike;
  /** Logs one `reporter` line. The Reporter never reads its own lines. */
  logger?: RunLogger;
  /** Values that must never appear in the report or the message (tokens). The webhook URL is always one. */
  secrets?: readonly (string | undefined)[];
  /** False for `--no-discord`. */
  discord?: boolean;
  /** The playbook file, for the "Tonight vs last night" block. Without it the block compares counts only. */
  playbookPath?: string | undefined;
  /** True when the shift is alive (see `shiftIsRunning`): a log that ends without a shift_end is then an interim report, not a crash. */
  running?: boolean;
  /** Names the report files `<stem>-report.md` and `.html` instead of `<date>-report.md` (the offline demo writes `demo-report.md`). */
  stem?: string;
};

export type ReportResult = { markdown: string; html: string; data: ReportData; discord: DiscordStatus; message: string; comparison: Comparison };

const EMPTY_PLAYBOOK: PlaybookSnapshot = { rules: [], files: [] };

async function playbookSnapshot(path: string | undefined): Promise<PlaybookSnapshot> {
  if (path === undefined) return EMPTY_PLAYBOOK;
  try {
    return (await Playbook.open(path)).snapshot();
  } catch {
    return EMPTY_PLAYBOOK; // an unreadable playbook costs the comparison, not the report
  }
}

export const reportPaths = (runsDir: string, date: string): { markdown: string; html: string } => ({ markdown: join(runsDir, `${date}-report.md`), html: join(runsDir, `${date}-report.html`) });

/** The link the message carries: `<baseUrl>/<date>-report.html`, or the local file. */
export function reportLink(options: Pick<ReporterOptions, "baseUrl" | "runsDir" | "date">): string {
  const file = `${options.date}-report.html`;
  return options.baseUrl === undefined ? pathToFileURL(resolve(options.runsDir, file)).href : `${options.baseUrl}/${file}`;
}

/**
 * The Reporter. It reads only the night's JSONL log and the ledger, computes the numbers from them, posts the
 * optional Discord message, then writes `runs/<date>-report.md` and `.html`. It never throws for a delivery
 * problem: a failed webhook is reported in the report.
 */
export async function writeReport(options: ReporterOptions): Promise<ReportResult> {
  const { records, unreadable } = loadNight(options.runsDir, options.date);
  const data = computeReport({ date: options.date, records, ledger: loadGroups(options.stateDir), unreadable, running: options.running === true });
  const snapshot = snapshotOf(data, await playbookSnapshot(options.playbookPath));
  const comparison = compare(snapshot, loadPrevious(options.runsDir, options.date));
  const secrets = [options.webhookUrl, ...(options.secrets ?? [])];
  const message = redact(buildMessage(data, reportLink(options)), secrets);
  const discord: DiscordStatus =
    options.discord === false
      ? { state: "skipped", detail: "--no-discord" }
      : await postToDiscord({ webhookUrl: options.webhookUrl, message, ...(options.fetch ? { fetch: options.fetch } : {}), secrets });
  const markdown = redact(renderMarkdown(data, discord, comparison), secrets);
  const html = redact(renderHtml(data, discord, comparison), secrets);
  const paths = reportPaths(options.runsDir, options.stem ?? options.date);
  mkdirSync(options.runsDir, { recursive: true });
  writeFileSync(paths.markdown, markdown);
  writeFileSync(paths.html, html);
  writeFileSync(snapshotPath(options.runsDir, options.date), JSON.stringify(snapshot, null, 2));
  options.logger?.log({ agent: "reporter", target: "-", step: "report_written", outcome: "ok", detail: `${paths.markdown} and ${paths.html}; discord ${discord.state}${discord.detail === "" ? "" : ` (${discord.detail})`}` });
  return { markdown, html, data, discord, message, comparison };
}
