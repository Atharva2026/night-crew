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
};

export type LogRecord = Required<Omit<LogEntry, "detail">> & { time: string; detail?: string };

/** Writes every step to runs/<date>.log (human) and runs/<date>.jsonl (machine). */
export class RunLogger {
  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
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
    };
    const base = join(this.dir, at.toISOString().slice(0, 10));
    appendFileSync(`${base}.log`, `${formatLine(record)}\n`);
    appendFileSync(`${base}.jsonl`, `${JSON.stringify(record)}\n`);
    return record;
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
  return `${r.time} [${r.agent}] target=${r.target} issues=${keys} step=${r.step} outcome=${r.outcome} duration=${r.durationMs}ms cost=$${r.cost.toFixed(4)}${detail}`;
}
