import { describe, expect, it } from "vitest";
import { SignatureScanError, extractSignatures, isScriptFile, normalizeSignature, signatureChanges } from "../src/verify/signatures.js";

const changed = (before: string, after: string) => signatureChanges(before, after);

describe("normalizeSignature", () => {
  it("collapses whitespace and keeps a space only between identifiers", () => {
    expect(normalizeSignature("export  function f ( a :  number ,\n  b : string , ) : void")).toBe("export function f(a:number,b:string):void");
  });
});

describe("extractSignatures", () => {
  it("reads exports, functions, classes, methods, interfaces, types and enums", () => {
    const source = [
      "export function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "export const PI = Math.PI;",
      "export const twice = (n: number): number => n * 2;",
      "export default class Box extends Base {",
      "  private readonly size: number;",
      "  constructor(size: number) {",
      "    super();",
      "  }",
      "  public grow(by: number): Box {",
      "    return this;",
      "  }",
      "}",
      "export interface Shape { area(): number }",
      "export type Id = string | number;",
      "export enum Color { Red, Green }",
      "export { add as plus };",
      "export * from './other';",
    ].join("\n");
    expect(extractSignatures(source)).toEqual([
      "export function add(a:number,b:number):number",
      "export const PI",
      "export const twice=(n:number):number=>",
      "export default class Box extends Base",
      "private readonly size:number",
      "constructor(size:number)",
      "public grow(by:number):Box",
      "export interface Shape{area():number}",
      "export type Id=string|number",
      "export enum Color{Red,Green}",
      "export{add as plus}",
      "export*from'./other'",
    ]);
  });

  it("reads multi-line signatures and type literals in return types", () => {
    const source = ["export async function load(", "  id: string,", "  options?: { retries: number },", "): Promise<{ ok: boolean }> {", "  return { ok: true };", "}"].join("\n");
    expect(extractSignatures(source)).toEqual(["export async function load(id:string,options?:{retries:number}):Promise<{ok:boolean}>"]);
  });

  it("ignores calls, control flow, plain constants and comments", () => {
    const source = [
      "// export function hidden() {}",
      "/* function nope() {} */",
      "const answer = parseInt(text, 10);",
      "if (answer > 1) {",
      "  run(answer, () => {",
      "    console.log(answer);",
      "  });",
      "}",
      "for (const x of xs) {",
      "} else {",
      "  items.forEach((item) => {",
      "    save(item);",
      "  });",
      "}",
    ].join("\n");
    expect(extractSignatures(source)).toEqual([]);
  });

  it("keeps arrow functions held in constants and object methods", () => {
    const source = ["const helper = async (a: string) => {", "  return a;", "};", "const config = {", "  run(x) {", "    return x;", "  },", "};"].join("\n");
    expect(extractSignatures(source)).toEqual(["const helper=async(a:string)=>", "run(x)"]);
  });

  it("throws when a head cannot be read", () => {
    expect(() => extractSignatures("export function broken(a: number {\n" + "x\n".repeat(400))).toThrow(SignatureScanError);
    expect(() => extractSignatures("export function f()) {")).toThrow(/unbalanced/);
  });

  it("does not fail on a long callback that only looks like a method", () => {
    const source = `describe("suite", () => {\n${"  it('x', () => {});\n".repeat(400)}});`;
    expect(extractSignatures(source)).toEqual([]);
  });
});

describe("signatureChanges", () => {
  const before = ["export function parse(text: string): number {", "  return parseInt(text, 10);", "}"].join("\n");

  it("accepts a fix inside a function body", () => {
    expect(changed(before, before.replace("parseInt(text", "Number.parseInt(text"))).toEqual([]);
  });

  it("accepts a fix inside an exported constant's value and ignores formatting", () => {
    expect(changed("export const n = parseInt(x);", "export const n = Number.parseInt(x);")).toEqual([]);
    expect(changed("export function f(a:number,b:number){}", "export function f(\n  a: number,\n  b: number,\n) {}")).toEqual([]);
  });

  it.each([
    ["a renamed export", "export function parse(text: string): number {", "export function parseNumber(text: string): number {"],
    ["a changed parameter", "export function parse(text: string): number {", "export function parse(text: string, radix: number): number {"],
    ["a changed return type", "export function parse(text: string): number {", "export function parse(text: string): bigint {"],
    ["a dropped export", "export function parse(text: string): number {", "function parse(text: string): number {"],
  ])("rejects %s", (_name, from, to) => {
    const changes = changed(before, before.replace(from, to));
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.some((c) => c.startsWith("- "))).toBe(true);
  });

  it("rejects a changed method, class property, interface member and type alias", () => {
    expect(changed("class A {\n  public run(a: number) {}\n}", "class A {\n  public run(a: string) {}\n}")).toHaveLength(2);
    expect(changed("class A {\n  public size = 1;\n}", "class A {\n  public size = 1;\n  public extra = 2;\n}")).toEqual(["+ public extra"]);
    expect(changed("export interface P { a: number }", "export interface P { a: number; b: string }")).toHaveLength(2);
    expect(changed("export type T = { a: number };", "export type T = { a: string };")).toHaveLength(2);
    expect(changed("export const f = (a: number) => a;", "export const f = (a: string) => a;")).toHaveLength(2);
  });

  it("rejects an added or removed declaration", () => {
    expect(changed("const a = 1;", "const a = 1;\nexport function extra() {}")).toEqual(["+ export function extra()"]);
    expect(changed("export function gone() {}", "")).toEqual(["- export function gone()"]);
  });
});

describe("isScriptFile", () => {
  it("knows TS and JS", () => {
    expect(["a.ts", "a.tsx", "a.mjs", "a.js", "a.cjs"].every(isScriptFile)).toBe(true);
    expect(["a.md", "a.css", "a.vue"].some(isScriptFile)).toBe(false);
  });
});
