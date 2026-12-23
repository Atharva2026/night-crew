import { describe, expect, it } from "vitest";
import { checkDiff, type DiffCheckInput } from "../src/verify/diff-check.js";
import { silencingProblems } from "../src/verify/silencing.js";
import { rules } from "./helpers.js";

// The examples are the bad fixes listed in docs/runs/2026-12-23-pr-review.md (mathjs #4 and #5, tabulator #6).

const ME = { name: "Ada", email: "ada@example.com" };
const PATH = "src/util/misc.ts";

const diff = (before: string, after: string): Promise<string[]> =>
  checkDiff({
    record: { files: [PATH] },
    rules,
    numstat: [{ path: PATH, added: 1, deleted: 1, binary: false }],
    commit: { count: 1, message: "fix(sonar): resolve a rule in src/util/misc.ts\n", author: ME, committer: ME },
    identity: ME,
    readFile: async (side) => (side === "base" ? before : after),
  } satisfies DiffCheckInput);

describe("a strict comparison turned loose (tabulator #6)", () => {
  const before = 'export function isCopy(a: unknown) {\n  if (a === "copy") {\n    return true;\n  }\n  return a !== undefined && a !== null;\n}\n';

  it("rejects === becoming ==, and tells the Fixer to keep === or answer could_not_fix", async () => {
    const problems = await diff(before, before.replace('a === "copy"', 'a == "copy"'));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(PATH);
    expect(problems[0]).toContain("=== or !==");
    expect(problems[0]).toContain("Keep === and !==");
    expect(problems[0]).toContain("could_not_fix");
  });

  it("rejects !== becoming !=", async () => {
    expect(await diff(before, before.replace("a !== null", "a != null"))).toEqual([expect.stringContaining("loose one")]);
  });

  it("does not mind operators in strings or comments, or code it did not touch", () => {
    expect(silencingProblems("const a = x === 1;\n", 'const a = x === 1; // a == b\nconst s = "a != b";\n', PATH)).toEqual([]);
    expect(silencingProblems("if (a == b) {}\nreturn 1;\n", "if (a == b) {}\nreturn 2;\n", PATH)).toEqual([]);
  });

  it("lets a loose operator go when the change removes another one", () => {
    expect(silencingProblems("if (a == b) {}\n", "if (a === b) {}\n", PATH)).toEqual([]);
  });

  it("accepts a real fix of the comparison (the demo's S3403 fix)", async () => {
    expect(await diff('if (count === "none") {\n', "if (count === 0) {\n")).toEqual([]);
  });
});

describe("isNaN and isFinite turned into the Number methods (mathjs #4 and #5)", () => {
  it("rejects isNaN(x) becoming Number.isNaN(x) when x may be a BigNumber or a string, naming Number(x)", async () => {
    const problems = await diff("export function bad(x: unknown) {\n  return isNaN(x);\n}\n", "export function bad(x: unknown) {\n  return Number.isNaN(x);\n}\n");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("isNaN(x) became Number.isNaN(x)");
    expect(problems[0]).toContain("Number.isNaN(Number(x))");
    expect(problems[0]).toContain("could_not_fix");
  });

  it("accepts the same change wrapped as Number(x) (mathjs #5)", async () => {
    expect(await diff("export function ok(x: unknown) {\n  return isNaN(x);\n}\n", "export function ok(x: unknown) {\n  return Number.isNaN(Number(x));\n}\n")).toEqual([]);
  });

  it("does the same for isFinite", async () => {
    const before = "export function f(value: unknown) {\n  return isFinite(value);\n}\n";
    expect(await diff(before, before.replace("isFinite", "Number.isFinite"))).toEqual([expect.stringContaining("isFinite(value) became Number.isFinite(value)")]);
    expect(await diff(before, before.replace("isFinite(value)", "Number.isFinite(Number(value))"))).toEqual([]);
  });

  it("accepts it when the argument is clearly a number", () => {
    const cases = [
      ["export function f(n: number) {\n  return isNaN(n);\n}\n", "n"],
      ["const q = parseInt(text, 10);\nreturn isNaN(q);\n", "q"],
      ["const q: number = read();\nreturn isFinite(q);\n", "q"],
      ["return isNaN(1.5);\n", "1.5"],
      ["return isNaN(+text);\n", "+text"],
      ["return isNaN(parseFloat(text));\n", "parseFloat(text)"],
      ["return isNaN(Math.sqrt(a));\n", "Math.sqrt(a)"],
    ] as const;
    for (const [before] of cases) {
      const after = before.replace(/isNaN\(/, "Number.isNaN(").replace(/isFinite\(/, "Number.isFinite(");
      expect(silencingProblems(before, after, PATH), before).toEqual([]);
    }
  });

  it("accepts it when the changed line guards the argument with typeof", () => {
    const cases = [
      ["return typeof p === 'number' && !isNaN(p);\n"],
      ['if (typeof x !== "number" || !isFinite(x)) throw new Error("bad");\n'],
    ] as const;
    for (const [before] of cases) {
      const after = before.replace(/isNaN\(/, "Number.isNaN(").replace(/isFinite\(/, "Number.isFinite(");
      expect(silencingProblems(before, after, PATH), before).toEqual([]);
    }
    // a typeof on another line, or on another variable, does not vouch for it
    expect(silencingProblems("if (typeof q === 'number') {}\nreturn isNaN(p);\n", "if (typeof q === 'number') {}\nreturn Number.isNaN(p);\n", PATH)).toHaveLength(1);
    expect(silencingProblems("return typeof q === 'number' && isNaN(p);\n", "return typeof q === 'number' && Number.isNaN(p);\n", PATH)).toHaveLength(1);
  });

  it("accepts it when the variable was last assigned from a number-returning call, declared or not", () => {
    const cases = [
      "a = Number.parseFloat(a);\nreturn isNaN(a);\n",
      "a = Number(a);\nreturn isNaN(a);\n",
      "a = Number.parseInt(a, 10);\nreturn isFinite(a);\n",
      "a = parseFloat(a);\nreturn isNaN(a);\n",
      "a = parseInt(a, 10);\nreturn isNaN(a);\n",
      "a = Math.max(a, 0);\nreturn isFinite(a);\n",
      "let a = read();\na = Math.round(a);\nreturn isNaN(a);\n",
    ];
    for (const before of cases) {
      const after = before.replace(/isNaN\(/, "Number.isNaN(").replace(/isFinite\(/, "Number.isFinite(");
      expect(silencingProblems(before, after, PATH), before).toEqual([]);
    }
    // only the last assignment counts
    expect(silencingProblems("a = Number(a);\na = read();\nreturn isNaN(a);\n", "a = Number(a);\na = read();\nreturn Number.isNaN(a);\n", PATH)).toHaveLength(1);
  });

  it("accepts a .getTime() call", () => {
    for (const arg of ["date.getTime()", "new Date(text).getTime()"]) {
      expect(silencingProblems(`return isNaN(${arg});\n`, `return Number.isNaN(${arg});\n`, PATH), arg).toEqual([]);
    }
    expect(silencingProblems("return isNaN(a + b.getTime());\n", "return Number.isNaN(a + b.getTime());\n", PATH)).toHaveLength(1);
  });

  it("still rejects an argument from evaluate(scope) (mathjs #4)", () => {
    const before = "const condition1 = evaluate(scope);\nreturn isNaN(condition1);\n";
    expect(silencingProblems(before, before.replace("isNaN", "Number.isNaN"), PATH)).toEqual([expect.stringContaining("isNaN(condition1) became Number.isNaN(condition1)")]);
  });

  it("rejects a variable whose type is unknown, and a call it cannot vouch for", () => {
    expect(silencingProblems("const v = read();\nreturn isNaN(v);\n", "const v = read();\nreturn Number.isNaN(v);\n", PATH)).toHaveLength(1);
    expect(silencingProblems("return isNaN(parse(a, b));\n", "return Number.isNaN(parse(a, b));\n", PATH)).toHaveLength(1);
  });

  it("leaves a Number.isNaN that was already there, or that replaces nothing, alone", () => {
    expect(silencingProblems("return Number.isNaN(v);\n", "return Number.isNaN(v) || x;\n", PATH)).toEqual([]);
    expect(silencingProblems("return a;\n", "return Number.isNaN(v);\n", PATH)).toEqual([]);
    expect(silencingProblems("return obj.isNaN(v);\n", "return obj.isNaN(v) && Number.isNaN(Number(v));\n", PATH)).toEqual([]);
  });
});

describe("a call the formatter split over several lines (openlayers #65)", () => {
  const before = "const rotation = isNaN(/** @type {number} */ (viewState.nextRotation))\n  ? viewState.rotation\n  : viewState.nextRotation;\n";
  const split = (arg: string): string => `const rotation = Number.isNaN(\n  ${arg},\n)\n  ? viewState.rotation\n  : viewState.nextRotation;\n`;

  it("rejects it, although a type comment claims a number", () => {
    const problems = silencingProblems(before, split("/** @type {number} */ (viewState.nextRotation)"), PATH);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("Number(viewState.nextRotation)");
  });

  it("accepts it when the value is wrapped as Number(x)", () => {
    expect(silencingProblems(before, split("Number(/** @type {number} */ (viewState.nextRotation))"), PATH)).toEqual([]);
  });

  it("finds a call that was split before the change, too", () => {
    expect(silencingProblems("if (\n  isNaN(\n    a.b,\n  )\n) {}\n", "if (Number.isNaN(a.b)) {}\n", PATH)).toHaveLength(1);
  });

  it("ignores a call that is never closed, and an unclosed comment", () => {
    expect(silencingProblems("x = isNaN(a.b\n", "x = Number.isNaN(a.b\n", PATH)).toEqual([]);
    expect(silencingProblems("x = 1; /* isNaN(a.b)\n", "x = 1; /* Number.isNaN(a.b)\n", PATH)).toEqual([]);
  });
});
