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
