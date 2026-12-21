import { describe, expect, it, vi } from "vitest";
import { SCOUT_TOOL_NAME, createScoutTool, normalizeIssue, scout } from "../src/agents/scout.js";
import { SONAR_RESULT_CAP, SonarApiError, SonarClient, type FetchLike, type SonarIssue } from "../src/sonar/client.js";

const issue = (n: number, extra: Partial<SonarIssue> = {}): SonarIssue => ({
  key: `K${n}`,
  rule: "typescript:S7773",
  component: `proj:src/f${n}.ts`,
  message: `m${n}`,
  ...extra,
});

const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: status === 200 ? "OK" : "ERR", json: async () => body });

describe("SonarClient", () => {
  it("sends the documented query, and a bearer token only when set", async () => {
    const fetchFn = vi.fn<FetchLike>(async () => reply({ total: 1, issues: [issue(1)] }));
    const client = new SonarClient({ baseUrl: "https://sq", organization: "org", fetch: fetchFn });
    await client.fetchOpenIssues("proj");
    const [url, init] = fetchFn.mock.calls[0]!;
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://sq/api/issues/search");
    expect(Object.fromEntries(u.searchParams)).toEqual({ organization: "org", componentKeys: "proj", resolved: "false", ps: "500", p: "1" });
    expect(init?.headers).toEqual({ Accept: "application/json" });

    const authed = new SonarClient({ baseUrl: "https://sq", organization: "org", token: "t0k", fetch: fetchFn });
    await authed.fetchOpenIssues("proj");
    expect(fetchFn.mock.calls[1]![1]?.headers).toMatchObject({ Authorization: "Bearer t0k" });
  });

  it("pages until every issue is read", async () => {
    const pages = [
      { paging: { total: 3 }, issues: [issue(1), issue(2)] },
      { paging: { total: 3 }, issues: [issue(3)] },
    ];
    const fetchFn = vi.fn<FetchLike>(async (url) => reply(pages[Number(new URL(url).searchParams.get("p")) - 1]));
    const client = new SonarClient({ baseUrl: "https://sq", organization: "o", fetch: fetchFn, pageSize: 2 });
    const result = await client.fetchOpenIssues("proj");
    expect(result.issues.map((i) => i.key)).toEqual(["K1", "K2", "K3"]);
    expect(result).toMatchObject({ total: 3, truncated: false });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("stops on an empty page even if the total claims more", async () => {
    const fetchFn = vi.fn<FetchLike>(async () => reply({ total: 9, issues: [] }));
    const result = await new SonarClient({ baseUrl: "u", organization: "o", fetch: fetchFn }).fetchOpenIssues("p");
    expect(result).toEqual({ issues: [], total: 9, truncated: false });
  });

  it("treats a missing issues array as empty", async () => {
    const fetchFn: FetchLike = async () => reply({});
    const result = await new SonarClient({ baseUrl: "u", organization: "o", fetch: fetchFn }).fetchOpenIssues("p");
    expect(result.issues).toEqual([]);
  });

  it("flags truncation at the 10,000 result cap", async () => {
    const fetchFn: FetchLike = async () => reply({ total: 50_000, issues: [issue(1)] });
    const client = new SonarClient({ baseUrl: "u", organization: "o", fetch: fetchFn, pageSize: SONAR_RESULT_CAP });
    const result = await client.fetchOpenIssues("p");
    expect(result.truncated).toBe(true);
  });

  it("raises SonarApiError for HTTP errors, network errors and bad bodies", async () => {
    const make = (fetchFn: FetchLike) => new SonarClient({ baseUrl: "u", organization: "o", fetch: fetchFn });
    await expect(make(async () => reply({}, 503)).fetchOpenIssues("p")).rejects.toMatchObject({ name: "SonarApiError", status: 503, message: "SonarQube returned HTTP 503 ERR" });
    await expect(make(async () => ({ ok: false, status: 404, json: async () => ({}) })).fetchOpenIssues("p")).rejects.toThrow("HTTP 404");
    await expect(make(async () => { throw new Error("offline"); }).fetchOpenIssues("p")).rejects.toThrow(/request failed: offline/);
    await expect(make(async () => { throw "weird"; }).fetchOpenIssues("p")).rejects.toThrow(/request failed: weird/);
    await expect(make(async () => ({ ok: true, status: 200, json: async () => { throw new Error("x"); } })).fetchOpenIssues("p")).rejects.toBeInstanceOf(SonarApiError);
  });

  it("uses the global fetch by default", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ total: 0, issues: [] })));
    try {
      const result = await new SonarClient({ baseUrl: "https://sq", organization: "o" }).fetchOpenIssues("p");
      expect(result.total).toBe(0);
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("Scout", () => {
  it("normalizes ranges, single lines, and strips the project prefix", () => {
    expect(normalizeIssue("proj", issue(1, { textRange: { startLine: 10, endLine: 14 } }))).toEqual({
      key: "K1", rule: "typescript:S7773", file: "src/f1.ts", startLine: 10, endLine: 14, lines: 5, message: "m1",
    });
    expect(normalizeIssue("proj", issue(2, { line: 7 }))).toMatchObject({ startLine: 7, endLine: 7, lines: 1 });
    expect(normalizeIssue("proj", issue(3))).toMatchObject({ startLine: 0, lines: 1 });
    expect(normalizeIssue("proj", issue(4, { textRange: { startLine: 9, endLine: 3 } }))).toMatchObject({ lines: 1 });
  });

  it("drops project-level and foreign-component issues and counts them", async () => {
    const source = {
      fetchOpenIssues: async () => ({
        total: 3,
        truncated: false,
        issues: [issue(1), issue(2, { component: "proj" }), issue(3, { component: "proj:" })],
      }),
    };
    const result = await scout(source, "proj");
    expect(result).toMatchObject({ projectKey: "proj", total: 3, dropped: 2 });
    expect(result.issues).toHaveLength(1);
  });

  it("exposes a tool that reports each fetch and fails with the source error", async () => {
    const seen: number[] = [];
    const source = { fetchOpenIssues: vi.fn(async () => ({ total: 1, truncated: false, issues: [issue(1)] })) };
    const t = createScoutTool(source, (r) => seen.push(r.issues.length));
    expect(t.name).toBe(SCOUT_TOOL_NAME);
    const out = (await t.execute({ projectKey: "proj" }, {} as never)) as { issues: unknown[] };
    expect(out.issues).toHaveLength(1);
    expect(seen).toEqual([1]);

    const failing = createScoutTool({ fetchOpenIssues: async () => { throw new SonarApiError("down", 500); } });
    await expect(failing.execute({ projectKey: "proj" }, {} as never)).rejects.toThrow("down");
  });
});
