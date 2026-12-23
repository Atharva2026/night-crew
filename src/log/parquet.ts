import { parquetWriteBuffer } from "hyparquet-writer";
import type { LogRecord } from "./run-logger.js";

/**
 * The records as a Parquet file (`hyparquet-writer`, pure JavaScript).
 *
 * Columns, in the field order of every format:
 * - `time`: TIMESTAMP_MILLIS in UTC (null if a line carries a time that is not a date);
 * - `agent`, `target`, `step`, `outcome`: strings;
 * - `issueKeys`: the list of keys as JSON text (`["A","B"]`, `[]` for none), a JSON string rather than a nested list so
 *   that every reader sees one flat column;
 * - `durationMs`: INT64; `cost`: DOUBLE (USD);
 * - `detail`, `worker`, `model`: strings, null when the record has none;
 * - `tokensIn`, `tokensOut`, `openIssues`: INT64, null when the record has none.
 */
export function renderParquet(records: readonly LogRecord[]): Uint8Array {
  const times = records.map((r) => {
    const at = new Date(r.time);
    return Number.isNaN(at.getTime()) ? null : at;
  });
  const text = (pick: (r: LogRecord) => string | undefined): (string | null)[] => records.map((r) => pick(r) ?? null);
  const whole = (pick: (r: LogRecord) => number | undefined): (bigint | null)[] =>
    records.map((r) => {
      const n = pick(r);
      return n === undefined || !Number.isFinite(n) ? null : BigInt(Math.trunc(n));
    });
  const buffer = parquetWriteBuffer({
    columnData: [
      { name: "time", type: "TIMESTAMP", data: times },
      { name: "agent", type: "STRING", data: text((r) => r.agent) },
      { name: "target", type: "STRING", data: text((r) => r.target) },
      { name: "issueKeys", type: "STRING", data: records.map((r) => JSON.stringify(r.issueKeys)) },
      { name: "step", type: "STRING", data: text((r) => r.step) },
      { name: "outcome", type: "STRING", data: text((r) => r.outcome) },
      { name: "durationMs", type: "INT64", data: whole((r) => r.durationMs) },
      { name: "cost", type: "DOUBLE", data: records.map((r) => r.cost) },
      { name: "detail", type: "STRING", data: text((r) => r.detail) },
      { name: "worker", type: "STRING", data: text((r) => r.worker) },
      { name: "model", type: "STRING", data: text((r) => r.model) },
      { name: "tokensIn", type: "INT64", data: whole((r) => r.tokensIn) },
      { name: "tokensOut", type: "INT64", data: whole((r) => r.tokensOut) },
      { name: "openIssues", type: "INT64", data: whole((r) => r.openIssues) },
    ],
    createdBy: "night-crew",
  });
  return new Uint8Array(buffer);
}
