import type { WorkerAnswer } from "../state/ledger.js";

/**
 * The start of a `RESULT: fixed | could_not_fix` line: markdown decoration, the keyword and the verdict.
 * The rest of the line (an optional dash and reason) is read by `readReason`, because one regular
 * expression for both would backtrack super-linearly on long runs of whitespace and decoration.
 */
const RESULT_HEAD = /^(?:[^\S\r\n\u2028\u2029]|[>*_`-])*RESULT:\s*(fixed|could_not_fix)\b/gim;

const DECORATION = new Set(["*", "_", "`"]);
const SEPARATORS = new Set(["—", "–", ":", "-"]);
const LINE_BREAKS = new Set(["\n", "\r", "\u2028", "\u2029"]);
const WHITESPACE = /\s/;

const isFiller = (char: string): boolean => DECORATION.has(char) || WHITESPACE.test(char);

/**
 * What follows the verdict: filler (whitespace, `*`, `_`, backtick), then optionally dashes or colons and the
 * reason up to the end of the line, without its trailing filler. Returns undefined when the line carries
 * anything else (the line is not a RESULT line), and an empty reason when there is none. `end` is where
 * the line ends, so the next search starts after it.
 */
function readReason(text: string, from: number): { reason: string; end: number } | undefined {
  let i = from;
  while (i < text.length && isFiller(text[i]!)) i++;
  if (i < text.length && SEPARATORS.has(text[i]!)) {
    while (i < text.length && SEPARATORS.has(text[i]!)) i++;
    while (i < text.length && WHITESPACE.test(text[i]!)) i++;
    let lineEnd = i;
    while (lineEnd < text.length && !LINE_BREAKS.has(text[lineEnd]!)) lineEnd++;
    let reasonEnd = lineEnd;
    while (reasonEnd > i && isFiller(text[reasonEnd - 1]!)) reasonEnd--;
    return { reason: text.slice(i, reasonEnd), end: lineEnd };
  }
  // No reason: the verdict may only be followed by filler up to the end of its line.
  let j = from;
  while (j < text.length && !LINE_BREAKS.has(text[j]!)) {
    if (!isFiller(text[j]!)) return undefined;
    j++;
  }
  return { reason: "", end: j };
}

/** The last `RESULT: fixed | could_not_fix — <reason>` line of an answer. Any dash style is accepted. */
export function parseResult(answer: string): WorkerAnswer {
  let last: { result: "fixed" | "could_not_fix"; explanation: string } | undefined;
  let consumed = 0;
  for (const match of answer.matchAll(RESULT_HEAD)) {
    if (match.index < consumed) continue;
    const read = readReason(answer, match.index + match[0].length);
    if (read === undefined) continue;
    last = { result: match[1]!.toLowerCase() as "fixed" | "could_not_fix", explanation: read.reason.trim() };
    consumed = read.end;
  }
  if (last === undefined) {
    return { result: "unknown", explanation: answer.trim().replaceAll(/\s+/g, " ").slice(0, 300) };
  }
  return last;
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
  const tokensIn = toNumber(/\bin(?:put)?[=:]\s*([\d,]+)/i.exec(line)?.[1]) ?? toNumber(/(?<![\d,])([\d,]+)\s*(?:input|in)\b/i.exec(line)?.[1]);
  const tokensOut = toNumber(/\bout(?:put)?[=:]\s*([\d,]+)/i.exec(line)?.[1]) ?? toNumber(/(?<![\d,])([\d,]+)\s*(?:output|out)\b/i.exec(line)?.[1]);
  const cost = toNumber(/\$\s*([\d,.]+)/.exec(line)?.[1]) ?? toNumber(/\bcost[=:\s]+(?:\$\s*)?([\d,.]+)/i.exec(line)?.[1]);
  return {
    ...(tokensIn === undefined ? {} : { tokensIn }),
    ...(tokensOut === undefined ? {} : { tokensOut }),
    ...(cost === undefined ? {} : { cost }),
  };
}

export type FailureClass = "transient" | "permanent";

/** Text a subscription or provider prints when the model is briefly unavailable. */
const PROVIDER_PATTERNS: readonly RegExp[] = [
  /plan is unavailable/i,
  /quota exhausted/i,
  /provider stream failed/i,
  /claude code stopped before it answered/i,
  /rate[ _-]?limit/i,
  /usage[ _-]?limit/i,
  /limit (?:reached|exceeded)/i,
  /(?:5-hour|weekly|daily) limit/i,
  /too many requests/i,
  /overloaded/i,
];

/** Network and gateway failures. A command the worker ran can print these too, so they count only in the worker's own error output. */
const NETWORK_PATTERNS: readonly RegExp[] = [
  /\b429\b/,
  /service unavailable|temporarily unavailable|bad gateway|gateway time-?out/i,
  /\bHTTP[ /]?(?:502|503|504|529)\b/i,
  /\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)\b/,
  /socket hang up|network error|connection (?:reset|closed|lost)/i,
  /stream (?:ended|closed) unexpectedly/i,
];

const TRANSIENT_PATTERNS: readonly RegExp[] = [...PROVIDER_PATTERNS, ...NETWORK_PATTERNS];

/** Transient (retry later, never counted against the group) or permanent, from what the worker printed. */
export function classifyFailure(...texts: string[]): FailureClass {
  const text = texts.join("\n");
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(text)) ? "transient" : "permanent";
}

/** The longest answer that can still be a bare error message from the provider rather than the worker's own report. */
const ERROR_ANSWER_MAX = 200;

/**
 * Whether a failed or answer-less run was a lost model, decided by the worker's own error output (stderr, which
 * also carries the process result when no process ran), not by its prose. An answer or stdout may quote a failing
 * command, for example `npx mocha` ending in `ENOTFOUND registry.npmjs.org`, and that says nothing about the model.
 * The one exception is a clean exit whose whole answer is a short provider error such as "Claude Code stopped
 * before it answered"; network error codes never count from an answer. `text` is what explains the verdict, for logs.
 */
export function classifyOutcome(outcome: { stderr: string; answer: string }): { failure: FailureClass; text: string } {
  if (classifyFailure(outcome.stderr) === "transient") return { failure: "transient", text: outcome.stderr };
  const answer = outcome.answer.trim();
  if (answer !== "" && answer.length <= ERROR_ANSWER_MAX && PROVIDER_PATTERNS.some((pattern) => pattern.test(answer))) {
    return { failure: "transient", text: `${outcome.stderr}\n${answer}` };
  }
  return { failure: "permanent", text: outcome.stderr };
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

const QUESTION_PHRASES = /\b(?:should i|do you want|would you like|could you (?:clarify|confirm)|can you (?:clarify|confirm)|please (?:confirm|clarify|let me know)|which (?:one|option|approach) (?:do you|would you))\b/i;

/** The last non-empty line, without markdown decoration. */
function lastLine(text: string): string {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  let line = lines.at(-1) ?? "";
  while (line.length > 0 && (DECORATION.has(line.at(-1)!) || WHITESPACE.test(line.at(-1)!))) line = line.slice(0, -1);
  return line;
}

/**
 * The question a worker asked instead of answering (no RESULT line, the answer ends in a question, or in a plea for
 * a decision), or undefined. Nobody is there to answer it, so the Fixer logs it and answers it itself.
 */
export function detectQuestion(answer: string): string | undefined {
  const text = answer.trim();
  if (text === "") return undefined;
  const last = lastLine(text);
  if (last.endsWith("?") || QUESTION_PHRASES.test(text.slice(-400))) return text.slice(-300).replaceAll(/\s+/g, " ").trim();
  return undefined;
}
