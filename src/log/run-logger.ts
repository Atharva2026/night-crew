import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type LogEntry = {
  agent: string;
  target: string;
  issueKeys?: string[];
  step: string;
  outcome: string;
  durationMs?: number;
  /** Model cost in USD. Zero for deterministic steps. */
  cost?: number;
  detail?: string;
  /** The worker profile that ran the step (primary or fallback) and its model. Only set on worker steps. */
  worker?: string;
  model?: string;
  /** Tokens the worker reported on its final "tirion: completed" line, when it printed one. */
  tokensIn?: number;
  tokensOut?: number;
  /** Open SonarQube issues of the target, on `sonar_open_issues` lines (the Reporter's before and after). */
  openIssues?: number;
};

type OptionalField = "detail" | "worker" | "model" | "tokensIn" | "tokensOut" | "openIssues";

export type LogRecord = Required<Omit<LogEntry, OptionalField>> & { time: string } & Pick<LogEntry, OptionalField>;

/**
 * Writes every step to runs/<date>.log (human) and runs/<date>.jsonl (machine).
 *
 * `<date>` is the UTC day of the clock at each line, unless `night` fixes it: a night is named by its own date
 * (`--date`), which can differ from the clock (a night dated tomorrow that starts this evening) and runs past
 * midnight, so with `night` every line goes to runs/<night>.log and .jsonl. The record's `time` is always the real clock.
 */
export class RunLogger {
  private readonly listeners = new Set<(record: LogRecord) => void>();

  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
    /** The night's date (YYYY-MM-DD) that names the files. Unset: the UTC day of each line. */
    private readonly night?: string,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  log(entry: LogEntry): LogRecord {
    const at = this.now();
    const record: LogRecord = {
      time: at.toISOString(),
      agent: entry.agent,
      target: entry.target,
      issueKeys: entry.issueKeys ?? [],
      step: entry.step,
      outcome: entry.outcome,
      durationMs: entry.durationMs ?? 0,
      cost: entry.cost ?? 0,
      ...(entry.detail === undefined ? {} : { detail: entry.detail }),
      ...(entry.worker === undefined ? {} : { worker: entry.worker }),
      ...(entry.model === undefined ? {} : { model: entry.model }),
      ...(entry.tokensIn === undefined ? {} : { tokensIn: entry.tokensIn }),
      ...(entry.tokensOut === undefined ? {} : { tokensOut: entry.tokensOut }),
      ...(entry.openIssues === undefined ? {} : { openIssues: entry.openIssues }),
    };
    const base = join(this.dir, this.night ?? at.toISOString().slice(0, 10));
    appendFileSync(`${base}.log`, `${formatLine(record)}\n`);
    appendFileSync(`${base}.jsonl`, `${JSON.stringify(record)}\n`);
    for (const listener of this.listeners) listener(record);
    return record;
  }

  /** Calls `listener` with every record after it is written. Returns a function that stops it. */
  subscribe(listener: (record: LogRecord) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Runs `fn`, logs its outcome and duration ("ok" or "error: ..."), and rethrows errors. */
  async timed<T>(entry: Omit<LogEntry, "outcome" | "durationMs">, fn: () => Promise<T> | T, describe?: (value: T) => string): Promise<T> {
    const started = this.now().getTime();
    try {
      const value = await fn();
      this.log({ ...entry, outcome: "ok", durationMs: this.now().getTime() - started, ...(describe ? { detail: describe(value) } : {}) });
      return value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log({ ...entry, outcome: "error", durationMs: this.now().getTime() - started, detail: message });
      throw error;
    }
  }
}

export function formatLine(r: LogRecord): string {
  const keys = r.issueKeys.length === 0 ? "-" : r.issueKeys.join(",");
  const detail = r.detail === undefined ? "" : ` | ${r.detail}`;
  const worker = r.worker === undefined ? "" : ` worker=${r.worker}${r.model === undefined ? "" : `/${r.model}`}`;
  const tokens = r.tokensIn === undefined && r.tokensOut === undefined ? "" : ` tokens=${r.tokensIn ?? 0}/${r.tokensOut ?? 0}`;
  const open = r.openIssues === undefined ? "" : ` open_issues=${r.openIssues}`;
  return `${r.time} [${r.agent}] target=${r.target} issues=${keys} step=${r.step} outcome=${r.outcome} duration=${r.durationMs}ms cost=$${r.cost.toFixed(4)}${worker}${tokens}${open}${detail}`;
}
