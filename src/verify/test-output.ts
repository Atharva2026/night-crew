/** Reads what vitest, jest, mocha and TAP print: which tests failed, how many passed, and which lint lines are problems. */

const ESC = 27;

/** Removes ANSI colour and cursor sequences (`ESC [ ... letter`) with a linear scan. */
export function stripAnsi(text: string): string {
  let out = "";
  let skipUntil = -1; // the end of an escape sequence already dropped
  for (let i = 0; i < text.length; i++) {
    if (i <= skipUntil) continue;
    if (text.charCodeAt(i) === ESC && text[i + 1] === "[") {
      let end = i + 2;
      while (end < text.length && !/[A-Za-z]/.test(text[end]!)) end++;
      skipUntil = end;
      continue;
    }
    out += text[i];
  }
  return out;
}

const FAIL_MARKS = ["FAIL ", "× ", "✗ ", "✕ ", "✖ ", "not ok "];

/** `12ms` or `(12 ms)` at the end of a test line: the part that changes from run to run. */
function dropTiming(line: string): string {
  let text = line.trim();
  if (text.endsWith(")")) {
    const open = text.lastIndexOf("(");
    const inner = text.slice(open + 1, -1).trim();
    if (open > 0 && inner.endsWith("ms")) text = text.slice(0, open).trim();
  }
  const space = text.lastIndexOf(" ");
  const last = text.slice(space + 1);
  if (space > 0 && last.endsWith("ms") && !Number.isNaN(Number(last.slice(0, -2)))) text = text.slice(0, space).trim();
  return text;
}

/** The name in a TAP line after `not ok`: the test number and the dash are dropped. */
function tapName(text: string): string {
  let i = 0;
  while (i < text.length && text[i]! >= "0" && text[i]! <= "9") i++;
  const rest = text.slice(i).trimStart();
  return (rest.startsWith("-") ? rest.slice(1) : rest).trim();
}

/** Ids of failing tests (`file > suite > name`), deduplicated, in the order they first appear. */
export function parseFailingTests(output: string): string[] {
  const ids = new Set<string>();
  for (const raw of stripAnsi(output).split("\n")) {
    const line = raw.trim();
    const mark = FAIL_MARKS.find((m) => line.startsWith(m));
    let id: string | undefined;
    if (mark !== undefined) {
      id = line.slice(mark.length);
      if (mark === "not ok ") id = tapName(id); // `not ok 3 - name`
    } else if (line.startsWith("● ") && line.includes(" › ")) {
      id = line.slice(2); // jest
    }
    if (id === undefined) continue;
    id = dropTiming(id).replaceAll(/\s+/g, " ");
    if (id !== "" && !id.startsWith("Tests") && !/^\d+ (?:tests?|problems?)\b/.test(id)) ids.add(id);
  }
  return [...ids];
}

export type TestCounts = { passed?: number; failed?: number; total?: number };

const COUNT_WORDS = new Set(["failed", "passed", "skipped", "total", "todo"]);

/** Counts from the last `Tests ...` summary (vitest, jest) or the `# pass` / `# fail` lines of TAP. */
export function parseCounts(output: string): TestCounts {
  const lines = stripAnsi(output).split("\n").map((l) => l.trim());
  const summary = lines.findLast((l) => l.startsWith("Tests ") || l.startsWith("Tests:"));
  const counts: TestCounts = {};
  if (summary !== undefined) {
    const tokens = summary.replaceAll(/[|,():]/g, " ").split(/\s+/).filter((t) => t !== "");
    for (let i = 0; i < tokens.length; i++) {
      const n = Number(tokens[i]);
      if (Number.isNaN(n)) continue;
      const word = tokens[i + 1];
      if (word === "failed") counts.failed = n;
      else if (word === "passed") counts.passed = n;
      else if (word === "total") counts.total = n;
      else if (word === undefined || !COUNT_WORDS.has(word)) counts.total ??= n; // vitest's trailing `(13)`
    }
    return counts;
  }
  for (const line of lines) {
    const [, key, value] = /^# (pass|fail|tests) (\d+)$/.exec(line) ?? [];
    if (key === undefined) continue;
    counts[key === "pass" ? "passed" : key === "fail" ? "failed" : "total"] = Number(value);
  }
  return counts;
}

/** One-line description of the counts for logs and the PR body. */
export function describeCounts(counts: TestCounts): string {
  const parts = [
    counts.passed === undefined ? undefined : `${counts.passed} passed`,
    counts.failed === undefined ? undefined : `${counts.failed} failed`,
    counts.total === undefined ? undefined : `${counts.total} total`,
  ].filter((p): p is string => p !== undefined);
  return parts.length === 0 ? "counts not reported" : parts.join(", ");
}

const POSITION = /:\d+(?::\d+)?/g;

function isFileHeader(line: string): boolean {
  return !line.startsWith(" ") && !line.includes(" ") && (line.includes("/") || line.includes("."));
}

/** `✖ 3 problems (2 errors, 1 warning)` and its relatives: a count that changes whenever a problem does. */
function isLintSummary(line: string): boolean {
  return line.startsWith("✖") || line.startsWith("Found ") || /^\d+ (?:problems?|errors?|warnings?)\b/.test(line);
}

const ROOT_TOKEN = "<root>";
const CACHE_MARK = "?cache=";

/** Node's runtime warning (`(node:123) [CODE] Warning: ...`) and the two lines that follow it: not lint findings. */
function isNodeWarningLine(text: string): boolean {
  return (text.includes("(node:") && text.includes("Warning:")) || text.includes("To eliminate this warning") || text.includes("(Use `node --");
}

/** Removes every `?cache=<digits>` suffix (a cache-buster that differs on every run) with a linear scan. */
function stripCacheBusters(text: string): string {
  let out = "";
  let from = 0;
  for (let at = text.indexOf(CACHE_MARK); at !== -1; at = text.indexOf(CACHE_MARK, from)) {
    let end = at + CACHE_MARK.length;
    while (end < text.length && text[end]! >= "0" && text[end]! <= "9") end++;
    out += text.slice(from, at);
    from = end;
  }
  return out + text.slice(from);
}

/**
 * Makes a lint line comparable between two checkouts: the directory the lint ran in (and its `file://` form)
 * becomes `<root>` and cache-busters are dropped. Safe to apply twice.
 */
export function normalizeLintText(text: string, root?: string): string {
  let out = text;
  let base = root ?? "";
  while (base.endsWith("/")) base = base.slice(0, -1);
  if (base !== "") out = out.replaceAll(`file://${base}`, ROOT_TOKEN).replaceAll(base, ROOT_TOKEN);
  return stripCacheBusters(out);
}

/** Problems recorded by an earlier version (which kept runtime warnings and absolute paths), brought to the current form. */
export function normalizeLintProblems(problems: readonly string[], root?: string): string[] {
  return problems.filter((p) => !isNodeWarningLine(p)).map((p) => normalizeLintText(p, root));
}

/**
 * The problem lines of a lint run (anything naming an error or a warning), without line numbers, each prefixed by its
 * file header. Node runtime warnings are not findings and are dropped; `root`, the directory the lint ran in, and
 * cache-busters are normalised so two runs in different worktrees compare equal.
 */
export function lintProblems(output: string, root?: string): string[] {
  const problems: string[] = [];
  let file = "";
  for (const rawLine of stripAnsi(output).split("\n")) {
    if (isNodeWarningLine(rawLine)) continue;
    const raw = normalizeLintText(rawLine, root);
    const line = raw.trimEnd();
    if (line.trim() === "") continue;
    if (isFileHeader(line.trim()) && !/\b(?:error|warning)\b/i.test(line)) {
      file = line.trim().replaceAll(POSITION, "");
      continue;
    }
    if (!/\b(?:error|warning)s?\b/i.test(line) || isLintSummary(line.trim()) || line.trim().startsWith("npm ")) continue;
    const tokens = line.trim().split(/\s+/).map((t) => (/^\d+:\d+$/.test(t) ? "#" : t.replaceAll(POSITION, ":#")));
    problems.push(`${file} ${tokens.join(" ")}`.trim());
  }
  return problems;
}

/** The lint command did not lint anything: exit 2 or higher (a fatal error, an ignored file list, a broken config) and no problem line. */
export function lintDidNotRun(exitCode: number, problems: readonly string[]): boolean {
  return exitCode >= 2 && problems.length === 0;
}

/** Why a lint run says nothing: the first line of its output that is not a runtime warning or an npm banner, else its exit code. */
export function lintNotRunReason(output: string, exitCode: number, max = 200): string {
  for (const raw of stripAnsi(output).split("\n")) {
    const line = raw.trim();
    if (line === "" || isNodeWarningLine(line) || line.startsWith(">") || line.startsWith("npm ")) continue;
    return line.slice(0, max);
  }
  return `exit ${exitCode}`;
}

/** The log detail of a lint step before "not checked" existed: `<command>: exit 2, 0 new problem(s)`, logged as ok. Says whether it is one. */
export function isHistoricNotChecked(step: string, outcome: string, detail: string | undefined): boolean {
  if (step !== "lint" || outcome !== "ok" || detail === undefined) return false;
  const marker = detail.indexOf(": exit ");
  if (marker === -1) return false;
  let end = marker + ": exit ".length;
  const start = end;
  while (end < detail.length && detail[end]! >= "0" && detail[end]! <= "9") end++;
  return end > start && Number(detail.slice(start, end)) >= 2 && detail.startsWith(", 0 new problem(s)", end);
}

/** Items of `current` beyond what `baseline` already had (compared as multisets). */
export function newItems(baseline: readonly string[], current: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const item of baseline) left.set(item, (left.get(item) ?? 0) + 1);
  const extra: string[] = [];
  for (const item of current) {
    const n = left.get(item) ?? 0;
    if (n > 0) left.set(item, n - 1);
    else extra.push(item);
  }
  return extra;
}

/** The last `max` characters of command output, cut at a line start, for a failure reason. */
export function tailOf(output: string, max = 3000): string {
  const text = stripAnsi(output).trim();
  if (text.length <= max) return text;
  const cut = text.slice(-max);
  const newline = cut.indexOf("\n");
  return `...${newline === -1 ? cut : cut.slice(newline + 1)}`;
}
