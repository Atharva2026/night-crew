import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runFixerStub, createFixerStubTool } from "../src/agents/fixer-stub.js";
import { createGuidelinesTool, readGuidelines } from "../src/agents/guidelines.js";
import { RunLogger } from "../src/log/run-logger.js";
import type { FetchLike } from "../src/sonar/client.js";
import { instrument } from "../src/workflow/instrument.js";
import { threadIdFor } from "../src/workflow/runner.js";
import { fakeWeb } from "./helpers.js";

const res = (status: number) => ({ ok: status === 200, status, json: async () => ({}) });

describe("readGuidelines", () => {
  it("detects both files", async () => {
    const web = fakeWeb({ issues: {}, github: { "AGENTS.md": 200, "CONTRIBUTING.md": 200 } });
    expect(await readGuidelines(web.fetch, "o/r", "master")).toEqual({ agentsMd: true, contributingMd: true });
    expect(web.calls.github).toEqual(["/o/r/master/AGENTS.md", "/o/r/master/CONTRIBUTING.md"]);
  });

  it("treats 404 as absent and reports other failures", async () => {
    const fetchFn: FetchLike = async (url) => {
      if (url.endsWith("AGENTS.md")) return res(500);
      throw "boom";
    };
    const g = await readGuidelines(fetchFn, "o/r", "b");
    expect(g).toEqual({ agentsMd: false, contributingMd: false, error: "AGENTS.md: HTTP 500; CONTRIBUTING.md: boom" });
    const g2 = await readGuidelines(async () => { throw new Error("net"); }, "o/r", "b");
    expect(g2.error).toContain("AGENTS.md: net");
  });

  it("is exposed as a tool", async () => {
    const t = createGuidelinesTool(async () => res(404));
    expect(await t.execute({ repo: "o/r", branch: "b" }, {} as never)).toEqual({ agentsMd: false, contributingMd: false });
  });
});

describe("fixer stub", () => {
  const logger = () => new RunLogger(join(mkdtempSync(join(tmpdir(), "nc-fix-")), "runs"), () => new Date("2026-12-21T00:00:00Z"));
  const group = { key: "k", rule: "r", files: ["a.ts"], issueKeys: ["i1"], lines: 3, issues: [] };
  const input = { target: "t", groups: [group], install: "i", test: "t", lint: "l", agentsMd: false, contributingMd: false };

  it("only logs, with and without repo guidelines", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-fix2-"));
    const l = new RunLogger(dir, () => new Date("2026-12-21T00:00:00Z"));
    expect(runFixerStub(l, input)).toEqual({ wouldFix: 1, processed: 0 });
    runFixerStub(l, { ...input, agentsMd: true, contributingMd: true });
    const text = readFileSync(join(dir, "2026-12-21.log"), "utf8");
    expect(text).toContain("follow no repo guidelines");
    expect(text).toContain("follow AGENTS.md + CONTRIBUTING.md");
  });

  it("works as a tool", () => {
    const t = createFixerStubTool(logger());
    expect(t.execute(input as never, {} as never)).toEqual({ wouldFix: 1, processed: 0 });
  });
});

describe("instrument", () => {
  it("logs ok and error outcomes, with and without a describer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-ins-"));
    const logger = new RunLogger(dir, () => new Date("2026-12-21T00:00:00Z"));
    const ctx = { target: "t" };
    const base = { name: "x", description: "d", inputSchema: { type: "object" } };
    const okTool = instrument({ ...base, execute: () => ({ v: 1 }) } as never, { logger, ctx, agent: "a" });
    const described = instrument({ ...base, execute: () => ({ v: 2 }) } as never, { logger, ctx, agent: "a", describe: () => ({ detail: "hi", issueKeys: ["k"] }) });
    const bad = instrument({ ...base, execute: () => { throw new Error("bad"); } } as never, { logger, ctx, agent: "a" });
    const weird = instrument({ ...base, execute: () => { throw "odd"; } } as never, { logger, ctx, agent: "a" });
    expect(await (okTool as never as { execute(i: object, c: object): unknown }).execute({}, {})).toEqual({ v: 1 });
    await (described as never as { execute(i: object, c: object): unknown }).execute({}, {});
    await expect((bad as never as { execute(i: object, c: object): unknown }).execute({}, {})).rejects.toThrow("bad");
    await expect((weird as never as { execute(i: object, c: object): unknown }).execute({}, {})).rejects.toBe("odd");
    const rows = readFileSync(join(dir, "2026-12-21.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows.map((r) => [r.outcome, r.detail])).toEqual([["ok", undefined], ["ok", "hi"], ["error", "bad"], ["error", "odd"]]);
    expect(rows[1].issueKeys).toEqual(["k"]);
  });
});

describe("threadIdFor", () => {
  it("is stable per date, target and pass", () => {
    expect(threadIdFor("2026-12-21", { repo: "a/b" }, 2)).toBe("shift-2026-12-21-a_b-p2");
  });
});
