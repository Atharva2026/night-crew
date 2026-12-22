/**
 * A small, conservative check for changes to exported or declared signatures in TS/JS source.
 *
 * It scans a whole file (so multi-line signatures count), collects the "head" of every declaration it can
 * recognise (exports, functions, classes, interfaces, enums, type aliases, methods, class properties and
 * top-level function-valued constants) and compares the heads before and after a change. Bodies are not
 * part of a head, so a fix inside a function is fine; a change to a name, a parameter or a type is not.
 * Whatever the scanner cannot read makes the caller reject the change.
 */

const MODIFIERS = new Set(["export", "default", "declare", "abstract", "async", "public", "private", "protected", "static", "readonly", "override", "get", "set", "accessor"]);
const MEMBER_MODIFIERS = new Set(["public", "private", "protected", "static", "readonly", "abstract", "override", "accessor"]);
const CONTROL = new Set(["if", "for", "while", "switch", "catch", "return", "await", "new", "typeof", "void", "delete", "throw", "yield", "super", "import", "require", "function", "with", "else", "do", "try", "finally", "case", "in", "of", "this"]);
const BLOCK_KEYWORDS = new Set(["interface", "enum", "namespace", "module", "type"]);
const MAX_HEAD_LINES = 300;
const LOOKAHEAD_CHARS = 200;

type Kind = "sig" | "block" | "method" | "var";

export class SignatureScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignatureScanError";
  }
}

const isIdentChar = (c: string | undefined): boolean => c !== undefined && ((c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c === "_" || c === "$" || c === "#");
const isSpace = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\r" || c === "\n";

function leadingWord(text: string): string {
  let end = 0;
  while (end < text.length && isIdentChar(text[end])) end++;
  return text.slice(0, end);
}

/** Collapses whitespace, keeping a single space only between two identifier characters; drops a trailing comma before a closer. */
export function normalizeSignature(text: string): string {
  let out = "";
  let pendingSpace = false;
  for (const c of text) {
    if (isSpace(c)) {
      pendingSpace = out !== "";
      continue;
    }
    if (pendingSpace && isIdentChar(out.at(-1)) && isIdentChar(c)) out += " ";
    pendingSpace = false;
    if ((c === ")" || c === "]" || c === ">") && out.endsWith(",")) out = out.slice(0, -1);
    out += c;
  }
  return out;
}

type Start = { kind: Kind; exported: boolean; memberModifier: boolean };

/** Decides whether a line begins a declaration whose head matters. */
function classifyStart(line: string): Start | undefined {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return undefined;
  const column0 = line === line.trimStart();
  let rest = trimmed;
  let exported = false;
  let memberModifier = false;
  for (;;) {
    const word = leadingWord(rest);
    if (!MODIFIERS.has(word) || rest[word.length] !== " ") break;
    if (word === "export") exported = true;
    if (MEMBER_MODIFIERS.has(word)) memberModifier = true;
    rest = rest.slice(word.length + 1).trimStart();
  }
  const word = leadingWord(rest);
  const after = rest[word.length];
  if (exported && (rest.startsWith("{") || rest.startsWith("*") || rest.startsWith("type {"))) return { kind: "block", exported, memberModifier };
  if (word === "const" && rest.startsWith("const enum ")) return { kind: "block", exported, memberModifier };
  if (BLOCK_KEYWORDS.has(word) && after === " ") return { kind: "block", exported, memberModifier };
  if ((word === "function" && (after === " " || after === "*" || after === "(")) || (word === "class" && after === " ")) return { kind: "sig", exported, memberModifier };
  if (word === "const" || word === "let" || word === "var") return exported || column0 ? { kind: "var", exported, memberModifier } : undefined;
  if (trimmed.startsWith("export")) return { kind: "sig", exported: true, memberModifier };
  if (word !== "" && !CONTROL.has(word)) {
    if (after === "(" || after === "<" || (after === "?" && rest[word.length + 1] === "(")) return { kind: "method", exported, memberModifier };
    if (memberModifier && (after === undefined || ":?=;!".includes(after) || after === " ")) return { kind: "var", exported: true, memberModifier }; // a class property: its value is not part of the signature
  }
  return undefined;
}

type Head = { text: string; terminator: "{" | ";" | "=>" | "=" | "end"; fn: boolean };

/** Whether the text after an `=` starts a function: `(`, `<`, `async`, `function` or `name =>`. */
function functionLike(rhs: string): boolean {
  const text = rhs.trimStart().slice(0, LOOKAHEAD_CHARS);
  if (text.startsWith("(") || text.startsWith("<") || text.startsWith("function")) return true;
  const word = leadingWord(text);
  if (word === "async") return true;
  return word !== "" && text.slice(word.length).trimStart().startsWith("=>");
}

/**
 * Reads the head of the declaration that starts on `lines[start]`. In `block` mode the whole `{...}` body is
 * part of the head (interfaces, enums, type aliases, export lists); otherwise it ends at the first `{`, `;`,
 * `=>` or (for constants that are not functions) `=` outside any bracket.
 */
function readHead(lines: readonly string[], start: number, kind: Kind): Head {
  let text = "";
  let depth = 0; // (), [] and <>
  let braces = 0; // only counted in block mode or inside a type literal
  let typeLiteral = 0;
  let sawBrace = false;
  let functionConst = false;
  const last = Math.min(lines.length, start + MAX_HEAD_LINES);
  for (let row = start; row < last; row++) {
    const line = lines[row]!;
    let skipUntil = -1; // the end of a string literal already copied into `text`
    for (let col = 0; col < line.length; col++) {
      if (col <= skipUntil) continue;
      const c = line[col]!;
      if (c === "/" && line[col + 1] === "/") break;
      if (c === '"' || c === "'" || c === "`") {
        const close = line.indexOf(c, col + 1);
        const end = close === -1 ? line.length - 1 : close;
        text += line.slice(col, end + 1);
        skipUntil = end;
        continue;
      }
      if ("([".includes(c)) depth++;
      else if (")]".includes(c)) depth--;
      else if (c === "<") depth++;
      else if (c === ">" && line[col - 1] !== "=" && depth > 0) depth--;
      if (depth < 0) throw new SignatureScanError("unbalanced brackets");
      if (c === "{" || c === "}") {
        const before = text.trimEnd().at(-1);
        if (c === "{") {
          if (depth === 0 && braces === 0 && typeLiteral === 0 && kind !== "block" && !(before !== undefined && ":|&".includes(before))) return { text, terminator: "{", fn: functionConst };
          if (kind === "block" || depth > 0) braces++;
          else typeLiteral++;
          sawBrace = true;
        } else if (kind === "block" || depth > 0) {
          braces--;
        } else {
          typeLiteral--;
        }
        text += c;
        if (kind === "block" && sawBrace && braces === 0 && depth === 0) return { text, terminator: "end", fn: functionConst };
        continue;
      }
      const flat = depth === 0 && braces === 0 && typeLiteral === 0;
      if (flat && c === ";") return { text, terminator: ";", fn: functionConst };
      if (flat && c === "=" && line[col + 1] === ">") return { text: `${text}=>`, terminator: "=>", fn: functionConst };
      if (flat && c === "=" && kind === "var" && !functionConst && line[col + 1] !== "=") {
        const rhs = `${line.slice(col + 1)}\n${lines.slice(row + 1, row + 3).join("\n")}`;
        if (!functionLike(rhs)) return { text, terminator: "=", fn: false };
        functionConst = true;
      }
      text += c;
    }
    const trimmed = text.trimEnd();
    const nextLine = lines[row + 1]?.trimStart() ?? "";
    const open = depth > 0 || braces > 0 || typeLiteral > 0;
    const continues = /[,(<:=|&?]$/.test(trimmed) || /^(?:\{|:|=>|extends\b|implements\b|\||&)/.test(nextLine);
    if (!open && !continues && !(kind === "block" && !sawBrace && nextLine.startsWith("|"))) return { text, terminator: "end", fn: functionConst };
    text += "\n";
  }
  throw new SignatureScanError(`a declaration starting on line ${start + 1} is too long to read`);
}

/** The normalised heads of every declaration found in `source`. */
export function extractSignatures(source: string): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const start = classifyStart(lines[i]!);
    if (start === undefined) continue;
    const lenient = start.kind === "method" && !start.memberModifier; // may well be a call, which is not a signature
    let head: Head;
    try {
      head = readHead(lines, i, start.kind);
    } catch (error) {
      if (lenient) continue;
      throw error;
    }
    if (lenient && head.terminator !== "{") continue;
    if (start.kind === "var" && !start.exported && !head.fn) continue; // a plain top-level constant
    found.push(normalizeSignature(head.text));
  }
  return found;
}

function counts(items: readonly string[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of items) map.set(item, (map.get(item) ?? 0) + 1);
  return map;
}

/** Heads that exist only before (`-`) or only after (`+`) the change. Empty when the signatures are unchanged. */
export function signatureChanges(before: string, after: string): string[] {
  const was = counts(extractSignatures(before));
  const now = counts(extractSignatures(after));
  const changes: string[] = [];
  for (const [head, n] of was) if ((now.get(head) ?? 0) < n) changes.push(`- ${head}`);
  for (const [head, n] of now) if ((was.get(head) ?? 0) < n) changes.push(`+ ${head}`);
  return changes;
}

const SCRIPT_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export const isScriptFile = (path: string): boolean => SCRIPT_EXTENSIONS.some((ext) => path.endsWith(ext));
