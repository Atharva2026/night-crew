/**
 * Catches fixes that only make a SonarQube warning go away without improving the code (see
 * docs/runs/2026-12-23-pr-review.md): a strict comparison turned loose, and a global `isNaN(x)` or `isFinite(x)`
 * turned into the `Number` method where `x` is not clearly a number, which changes the result for strings and
 * BigNumbers. It works on the lines the change added and removed, so code it did not touch is never judged.
 */

type Call = { fn: "isNaN" | "isFinite"; arg: string };

/** `text` without string literals and `//` comments, so an operator inside them is not counted. */
function codeOnly(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "/" && text[i + 1] === "/") break;
    if (c === '"' || c === "'" || c === "`") {
      const close = text.indexOf(c, i + 1);
      if (close === -1) break;
      out += `${c}${c}`;
      i = close;
      continue;
    }
    out += c;
  }
  return out;
}

/** How many loose `==` and `!=` operators the line holds. */
function looseOperators(line: string): number {
  const code = codeOnly(line);
  let count = 0;
  for (let i = 0; i < code.length; i++) {
    if (code.startsWith("===", i) || code.startsWith("!==", i)) i += 2;
    else if (code.startsWith("==", i) || code.startsWith("!=", i)) {
      count++;
      i += 1;
    }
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

/** The `isNaN(...)` / `isFinite(...)` calls on a line: the global ones (nothing in front) or the `Number.` ones. */
function callsIn(line: string, kind: "global" | "number"): Call[] {
  const code = codeOnly(line);
  const found: Call[] = [];
  for (const fn of ["isNaN", "isFinite"] as const) {
    const needle = `${fn}(`;
    for (let at = code.indexOf(needle); at !== -1; at = code.indexOf(needle, at + 1)) {
      const isNumberMethod = code.slice(Math.max(0, at - 7), at) === "Number.";
      const global = code[at - 1] !== "." && !isWordChar(code[at - 1]);
      if (kind === "number" ? !isNumberMethod : !global) continue;
      const arg = balanced(code, at + fn.length);
      if (arg !== undefined) found.push({ fn, arg: squash(arg) });
    }
  }
  return found;
}

/** The lines only in `before` and the lines only in `after`, as multisets (a repeated line is matched once per copy). */
function changedLines(before: string, after: string): { removed: string[]; added: string[] } {
  const left = new Map<string, number>();
  for (const line of before.split("\n")) left.set(line, (left.get(line) ?? 0) + 1);
  const added: string[] = [];
  for (const line of after.split("\n")) {
    const n = left.get(line) ?? 0;
    if (n > 0) left.set(line, n - 1);
    else added.push(line);
  }
  const removed: string[] = [];
  for (const [line, n] of left) for (let i = 0; i < n; i++) removed.push(line);
  return { removed, added };
}

/** True when one `Number(...)` call encloses the whole text. */
function wrappedInNumber(arg: string): boolean {
  if (!arg.startsWith("Number(")) return false;
  const inner = balanced(arg, "Number".length);
  return inner !== undefined && arg.length === "Number".length + inner.length + 2;
}

const NUMBER_EXPRESSION = /^(?:[-+]?(?:\d[\d_]*\.?\d*(?:e[-+]?\d+)?|\.\d+|Infinity)|\+[\w$.]+|Number\(.*\)|(?:Number\.)?parse(?:Int|Float)\(.*\)|Math\.\w+\(.*\))$/i;

const escapeRegExp = (text: string): string => text.replaceAll(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`);

/** Whether `arg` is clearly a number: a literal, a `Number(...)`/`parseInt(...)`/`Math.x(...)` call, or a variable declared as one (or typed `number`). */
function clearlyNumber(arg: string, source: string): boolean {
  if (NUMBER_EXPRESSION.test(arg)) return true;
  if (!/^[\w$]+$/.test(arg)) return false;
  const name = escapeRegExp(arg);
  if (new RegExp(String.raw`\b${name}\s*\??:\s*number\b`).test(source)) return true;
  for (const declaration of source.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+${name}\s*(?::\s*number\s*)?=\s*([^;\n]+)`, "g"))) {
    if (NUMBER_EXPRESSION.test(squash(declaration[1]!))) return true;
  }
  return false;
}

/** Why the change only silences a rule, one entry per problem, each telling the Fixer what to do instead. Empty when it does not. */
export function silencingProblems(before: string, after: string, path: string): string[] {
  const { removed, added } = changedLines(before, after);
  const problems: string[] = [];

  const loose = (lines: string[]): number => lines.reduce((sum, line) => sum + looseOperators(line), 0);
  if (loose(added) > loose(removed)) {
    problems.push(
      `${path}: a strict comparison (=== or !==) was turned into a loose one (== or !=). That only silences the rule and makes the code worse. ` +
        "Keep === and !==; fix the comparison itself (compare values of the same type, convert one side explicitly, or correct the wrong operand), or answer could_not_fix.",
    );
  }

  const wasGlobal = new Set(removed.flatMap((line) => callsIn(line, "global").map((c) => `${c.fn}(${c.arg})`)));
  for (const call of added.flatMap((line) => callsIn(line, "number"))) {
    if (wrappedInNumber(call.arg) || !wasGlobal.has(`${call.fn}(${call.arg})`) || clearlyNumber(call.arg, after)) continue;
    problems.push(
      `${path}: ${call.fn}(${call.arg}) became Number.${call.fn}(${call.arg}), but ${call.arg} is not clearly a number, so the result changes for strings and BigNumbers. ` +
        `Write Number.${call.fn}(Number(${call.arg})) to keep the old behaviour, or answer could_not_fix.`,
    );
  }
  return problems;
}
