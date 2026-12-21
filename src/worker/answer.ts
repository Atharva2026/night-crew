import type { WorkerAnswer } from "../state/ledger.js";

/** The last `RESULT: fixed | could_not_fix — <reason>` line of an answer. Any dash style is accepted. */
const RESULT_LINE = /^[\s>*_`-]*RESULT:\s*(fixed|could_not_fix)\b[\s*_`]*(?:[—–:-]+\s*(.*?))?[\s*_`]*$/gim;

export function parseResult(answer: string): WorkerAnswer {
  let last: RegExpExecArray | undefined;
  for (const match of answer.matchAll(RESULT_LINE)) last = match;
  if (last === undefined) {
    return { result: "unknown", explanation: answer.trim().replaceAll(/\s+/g, " ").slice(0, 300) };
  }
  return { result: last[1]!.toLowerCase() as "fixed" | "could_not_fix", explanation: (last[2] ?? "").trim() };
}

export type TirionUsage = { tokensIn?: number; tokensOut?: number; cost?: number };

const COMPLETED_LINE = /^tirion: completed\b(.*)$/gim;

function toNumber(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const n = Number(text.replaceAll(",", ""));
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Tokens and cost from Tirion's final `tirion: completed ...` stderr line, when there is one. The
 * line is free text, so this reads what it can: "<n> input", "<n> output" (or "in"/"out") and a
 * dollar amount or `cost=<n>`. Missing pieces stay out of the result.
 */
export function parseTirionUsage(stderr: string): TirionUsage {
  let line: string | undefined;
  for (const match of stderr.matchAll(COMPLETED_LINE)) line = match[1];
  if (line === undefined) return {};
  const tokensIn = toNumber(/\bin(?:put)?[=:]\s*([\d,]+)/i.exec(line)?.[1]) ?? toNumber(/([\d,]+)\s*(?:input|in)\b/i.exec(line)?.[1]);
  const tokensOut = toNumber(/\bout(?:put)?[=:]\s*([\d,]+)/i.exec(line)?.[1]) ?? toNumber(/([\d,]+)\s*(?:output|out)\b/i.exec(line)?.[1]);
  const cost = toNumber(/\$\s*([\d,.]+)/.exec(line)?.[1]) ?? toNumber(/\bcost[=:\s]+\$?\s*([\d,.]+)/i.exec(line)?.[1]);
  return {
    ...(tokensIn === undefined ? {} : { tokensIn }),
    ...(tokensOut === undefined ? {} : { tokensOut }),
    ...(cost === undefined ? {} : { cost }),
  };
}

export type FailureClass = "transient" | "permanent";

/** Text a subscription or provider prints when the model is briefly unavailable. */
const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /plan is unavailable/i,
  /quota exhausted/i,
  /provider stream failed/i,
  /claude code stopped before it answered/i,
  /rate[ _-]?limit/i,
  /usage[ _-]?limit/i,
  /limit (?:reached|exceeded)/i,
  /(?:5-hour|weekly|daily) limit/i,
  /too many requests/i,
  /\b429\b/,
  /overloaded/i,
  /service unavailable|temporarily unavailable|bad gateway|gateway time-?out/i,
  /\bHTTP[ /]?(?:502|503|504|529)\b/i,
  /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/,
  /socket hang up|network error|connection (?:reset|closed|lost)/i,
  /stream (?:ended|closed) unexpectedly/i,
];

/** Transient (retry later, never counted against the group) or permanent, from what the worker printed. */
export function classifyFailure(...texts: string[]): FailureClass {
  const text = texts.join("\n");
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(text)) ? "transient" : "permanent";
}

/** Extra wait after a quota's announced reset, and the longest wait a reset may cause. */
export const QUOTA_GRACE_MS = 2 * 60_000;
export const QUOTA_MAX_WAIT_MS = 6 * 3_600_000;

const RESET_AT = /resets?\b[^\n]*?(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/i;
const RESET_IN = /resets?\s+in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i;

/**
 * How long to wait for a quota that says when it resets, for example
 * "quota exhausted; resets in 2h 25m (2026-12-21 12:50)": until that moment (local time) plus two minutes,
 * never more than six hours. Without a clock time, "resets in 2h 25m" counts from `now`. Undefined when the
 * text names no reset.
 */
export function quotaWaitMs(text: string, now: number): number | undefined {
  let resetAt: number | undefined;
  const at = RESET_AT.exec(text);
  if (at !== null) {
    const [, y, mo, d, h, mi] = at.map(Number);
    const date = new Date(y!, mo! - 1, d!, h!, mi!);
    const valid = mo! >= 1 && mo! <= 12 && d! >= 1 && d! <= 31 && h! < 24 && mi! < 60 && date.getMonth() === mo! - 1;
    if (valid) resetAt = date.getTime();
  }
  if (resetAt === undefined) {
    const within = RESET_IN.exec(text);
    if (within !== null && (within[1] !== undefined || within[2] !== undefined)) {
      resetAt = now + (Number(within[1] ?? 0) * 60 + Number(within[2] ?? 0)) * 60_000;
    }
  }
  if (resetAt === undefined) return undefined;
  return Math.min(Math.max(resetAt + QUOTA_GRACE_MS - now, 0), QUOTA_MAX_WAIT_MS);
}

/** The first line of the text that explains a failure, for logs. */
export function failureSummary(text: string, max = 300): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const hit = lines.find((l) => TRANSIENT_PATTERNS.some((p) => p.test(l))) ?? lines.at(-1) ?? "no output";
  return hit.slice(0, max);
}
