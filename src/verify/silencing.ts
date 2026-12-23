/**
 * Catches fixes that only make a SonarQube warning go away without improving the code (see
 * docs/runs/2026-12-23-pr-review.md): a strict comparison turned loose, and a global `isNaN(x)` or `isFinite(x)`
 * turned into the `Number` method where `x` is not clearly a number, which changes the result for strings and
 * BigNumbers. It works on the lines the change added and removed, so code it did not touch is never judged.
 */

type Call = { fn: "isNaN" | "isFinite"; arg: string };

/** `text` without string literals and comments, so an operator inside them is not counted. */
function codeOnly(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "/" && text[i + 1] === "/") break;
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) break;
      i = end + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      const close = text.indexOf(c, i + 1);
      if (close === -1) break;
      out += `${c}${c}`;
      i = close + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** How many loose `==` and `!=` operators the line holds. */
function looseOperators(line: string): number {
  const code = codeOnly(line);
  let count = 0;
  let i = 0;
  while (i < code.length) {
    if (code.startsWith("===", i) || code.startsWith("!==", i)) i += 3;
    else if (code.startsWith("==", i) || code.startsWith("!=", i)) {
      count++;
      i += 2;
    } else i++;
  }
  return count;
}

const isWordChar = (c: string | undefined): boolean => c !== undefined && /[\w$]/.test(c);

/** The text between the parenthesis at `open` and its partner, or undefined when it is not closed in `code`. */
function balanced(code: string, open: number): string | undefined {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")" && --depth === 0) return code.slice(open + 1, i);
  }
  return undefined;
}

const squash = (text: string): string => text.replaceAll(/\s+/g, "");

/** An argument without spaces, a trailing comma and parentheses around the whole of it, so two spellings of it compare equal. */
function plainArg(text: string): string {
  let arg = squash(text).replace(/,$/, "");
  while (arg.startsWith("(") && balanced(arg, 0) === arg.slice(1, -1)) arg = arg.slice(1, -1);
  return arg;
}

/** A changed line, and the same line with the ones below it, because a formatter may split a call over several lines. */
type Line = { text: string; below: string };

const MAX_CALL_LINES = 12;

/** The `isNaN(...)` / `isFinite(...)` calls that start on a line: the global ones (nothing in front) or the `Number.` ones. */
function callsIn(line: Line, kind: "global" | "number"): Call[] {
  const start = codeOnly(line.text);
  const code = start + line.below;
  const found: Call[] = [];
  for (const fn of ["isNaN", "isFinite"] as const) {
    const needle = `${fn}(`;
    for (let at = code.indexOf(needle); at !== -1 && at < start.length; at = code.indexOf(needle, at + 1)) {
      const isNumberMethod = code.slice(Math.max(0, at - 7), at) === "Number.";
      const global = code[at - 1] !== "." && !isWordChar(code[at - 1]);
      if (kind === "number" ? !isNumberMethod : !global) continue;
      const arg = balanced(code, at + fn.length);
      if (arg !== undefined) found.push({ fn, arg: plainArg(arg) });
    }
  }
  return found;
}

/** The lines only in `before` and the lines only in `after`, as multisets (a repeated line is matched once per copy). */
function changedLines(before: string, after: string): { removed: Line[]; added: Line[] } {
  return { removed: linesOnlyIn(before, after), added: linesOnlyIn(after, before) };
}

function linesOnlyIn(source: string, other: string): Line[] {
  const left = new Map<string, number>();
  for (const line of other.split("\n")) left.set(line, (left.get(line) ?? 0) + 1);
  const lines = source.split("\n");
  const only: Line[] = [];
  for (const [i, text] of lines.entries()) {
    const n = left.get(text) ?? 0;
    if (n > 0) left.set(text, n - 1);
    else only.push({ text, below: lines.slice(i + 1, i + MAX_CALL_LINES).map(codeOnly).join("") });
  }
  return only;
}

/** True when one `Number(...)` call encloses the whole text. */
function wrappedInNumber(arg: string): boolean {
  if (!arg.startsWith("Number(")) return false;
  const inner = balanced(arg, "Number".length);
  return inner !== undefined && arg.length === "Number".length + inner.length + 2;
}

/** A number literal such as `-1.5`, `1_000`, `.5`, `2e10` or `Infinity`, with an optional sign. */
function isNumberLiteral(text: string): boolean {
  const body = text.startsWith("-") || text.startsWith("+") ? text.slice(1) : text;
  if (body === "Infinity") return true;
  return /^[\d.][\d_.e+-]*$/i.test(body) && !Number.isNaN(Number(body.replaceAll("_", "")));
}

/** True when `text` is one call to `name` whose parentheses enclose the rest of the text. */
function isCallTo(text: string, name: string): boolean {
  if (!text.startsWith(`${name}(`)) return false;
  const inner = balanced(text, name.length);
  return inner !== undefined && text.length === name.length + inner.length + 2;
}

const NUMBER_FUNCTIONS = ["Number", "Number.parseFloat", "Number.parseInt", "parseFloat", "parseInt"];

/** Whether the (whitespace-free) expression is a number literal, a unary plus, a number-returning call or a `.getTime()` call. */
function isNumberExpression(text: string): boolean {
  if (isNumberLiteral(text)) return true;
  if (text.startsWith("+")) return /^[\w$.]+$/.test(text.slice(1));
  if (NUMBER_FUNCTIONS.some((name) => isCallTo(text, name))) return true;
  if (text.startsWith("Math.")) return /^Math\.\w+$/.test(text.slice(0, text.indexOf("("))) && isCallTo(text, text.slice(0, text.indexOf("(")));
  const getTime = ".getTime()";
  return text.length > getTime.length && text.endsWith(getTime) && /^[^+\-*/%&|?:<>=!;]+$/.test(text.slice(0, -getTime.length));
}

const escapeRegExp = (text: string): string => text.replaceAll(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`);

/**
 * Whether `arg` is clearly a number: a literal, a `Number(...)`/`parseInt(...)`/`Math.x(...)`/`.getTime()` call, a value the changed
 * `line` guards with `typeof`, or a variable typed `number` or last assigned (declared or not) from such an expression.
 */
function clearlyNumber(arg: string, source: string, line: string): boolean {
  if (isNumberExpression(arg)) return true;
  const name = escapeRegExp(arg);
  if (new RegExp(String.raw`typeof\s+${name}\s*[!=]==?\s*["']number["']`).test(line)) return true;
  if (!/^[\w$]+$/.test(arg)) return false;
  if (new RegExp(String.raw`\b${name}\s*\??:\s*number\b`).test(source)) return true;
  const assignments = [...source.matchAll(new RegExp(String.raw`(?<![\w$.])${name}\s*(?::\s*number\s*)?=(?![=>])\s*([^;\n]+)`, "g"))];
  const last = assignments.at(-1);
  return last !== undefined && isNumberExpression(squash(last[1]!));
}

/** Why the change only silences a rule, one entry per problem, each telling the Fixer what to do instead. Empty when it does not. */
export function silencingProblems(before: string, after: string, path: string): string[] {
  const { removed, added } = changedLines(before, after);
  const problems: string[] = [];

  const loose = (lines: Line[]): number => lines.reduce((sum, line) => sum + looseOperators(line.text), 0);
  if (loose(added) > loose(removed)) {
    problems.push(
      `${path}: a strict comparison (=== or !==) was turned into a loose one (== or !=). That only silences the rule and makes the code worse. ` +
        "Keep === and !==; fix the comparison itself (compare values of the same type, convert one side explicitly, or correct the wrong operand), or answer could_not_fix.",
    );
  }

  const wasGlobal = new Set(removed.flatMap((line) => callsIn(line, "global").map((c) => `${c.fn}(${c.arg})`)));
  for (const line of added) {
    for (const call of callsIn(line, "number")) {
      if (wrappedInNumber(call.arg) || !wasGlobal.has(`${call.fn}(${call.arg})`) || clearlyNumber(call.arg, after, line.text)) continue;
      problems.push(
        `${path}: ${call.fn}(${call.arg}) became Number.${call.fn}(${call.arg}), but ${call.arg} is not clearly a number, so the result changes for strings and BigNumbers. ` +
          `Write Number.${call.fn}(Number(${call.arg})) to keep the old behaviour, or answer could_not_fix.`,
      );
    }
  }
  return problems;
}
