import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeReport } from "../src/report/compute.js";
import { renderHtml } from "../src/report/render-html.js";
import { renderMarkdown } from "../src/report/render-md.js";
import { lintEnv } from "../src/verify/commands.js";
import { buildPrBody } from "../src/verify/pr-body.js";
import { isHistoricNotChecked, lintDidNotRun, lintNotRunReason, lintProblems } from "../src/verify/test-output.js";
import { FIXED } from "./fixer-helpers.js";
import { FABRIC } from "./git-helpers.js";
import { DATE, line } from "./report-fixtures.js";
import { bad, ok, verifierHarness } from "./verifier-helpers.js";

/** What ESLint 8 printed on mathjs in Run #2, on the default branch and on every fix. */
const IGNORED = [
  "",
  '> mathjs@1.0.0 lint',
  "> eslint --ext .js,.ts src/",
  "",
  "(node:1) [DEP0040] Warning: The `punycode` module is deprecated.",
  "(Use `node --trace-warnings ...` to show where the warning was created)",
  "",
  'You are linting "src/", but all of the files matching the glob pattern "src/" are ignored.',
  "",
  "If you don't want to lint these files, remove the pattern \"src/\" from the list of arguments passed to ESLint.",
  "",
  "If you do want to lint these files, explicitly list one or more of the files from this glob that you'd like to lint to the command line.",
  "",
].join("\n");
const SKIPPED = { state: "skipped", detail: "DISCORD_WEBHOOK_URL is not set" } as const;
const IGNORED_REASON = 'You are linting "src/", but all of the files matching the glob pattern "src/" are ignored.';

const lintRow = (rows: { step: string; agent: string }[]) => rows.find((r) => r.step === "lint" && r.agent === "verifier") as unknown as { outcome: string; detail: string };

describe("lintEnv: a target's lint uses only the target's own config", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "nc-lintenv-"));

  it("turns flat config off when the target has no eslint.config.* of its own", () => {
    const cwd = dir();
    writeFileSync(join(cwd, ".eslintrc.cjs"), "module.exports = {};\n");
    expect(lintEnv(cwd)).toEqual({ ESLINT_USE_FLAT_CONFIG: "false" });
  });

  it.each(["eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts", "eslint.config.mts", "eslint.config.cts"])("leaves a target with %s alone", (name) => {
    const cwd = dir();
    writeFileSync(join(cwd, name), "export default [];\n");
    expect(lintEnv(cwd)).toEqual({});
  });

  it("does not mistake a config in a subfolder or in a parent for the target's own", () => {
    const cwd = dir();
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "eslint.config.js"), "export default [];\n");
    expect(lintEnv(cwd)).toEqual({ ESLINT_USE_FLAT_CONFIG: "false" });
  });
});

describe("lint output that checked nothing", () => {
  it("has no identifiable problems, so exit 2 means it did not run", () => {
    expect(lintProblems(IGNORED)).toEqual([]);
    expect(lintDidNotRun(2, lintProblems(IGNORED))).toBe(true);
    expect(lintDidNotRun(1, [])).toBe(false);
    expect(lintDidNotRun(0, [])).toBe(false);
    expect(lintDidNotRun(2, ["src/a.js # error Bad rule-x"])).toBe(false);
  });

  it("names the ESLint message as the reason, skipping npm banners and Node warnings", () => {
    expect(lintNotRunReason(IGNORED, 2)).toBe(IGNORED_REASON);
    expect(lintNotRunReason("\n> a\n> b\n", 2)).toBe("exit 2");
    expect(lintNotRunReason("x".repeat(500), 2)).toHaveLength(200);
  });

  it("reads a historic log record as not checked only for exit 2 or more with no new problem", () => {
    expect(isHistoricNotChecked("lint", "ok", "npm run lint: exit 2, 0 new problem(s)")).toBe(true);
    expect(isHistoricNotChecked("lint", "ok", "npm run lint: exit 12, 0 new problem(s)")).toBe(true);
    expect(isHistoricNotChecked("lint", "ok", "npm run lint: exit 1, 0 new problem(s)")).toBe(false);
    expect(isHistoricNotChecked("lint", "ok", "npm run lint: exit 2, 3 new problem(s)")).toBe(false);
    expect(isHistoricNotChecked("lint", "ok", "npm run lint: lint ok: exit 0, 0 new warning(s) (not blocking)")).toBe(false);
    expect(isHistoricNotChecked("lint", "failed", "npm run lint: exit 2, 0 new problem(s)")).toBe(false);
    expect(isHistoricNotChecked("tests", "ok", "npm test: exit 2, 0 new problem(s)")).toBe(false);
    expect(isHistoricNotChecked("lint", "ok", "no exit here")).toBe(false);
    expect(isHistoricNotChecked("lint", "ok", "x: exit , 0 new problem(s)")).toBe(false);
    expect(isHistoricNotChecked("lint", "ok", undefined)).toBe(false);
  });
});

describe("Verifier: lint that could not run is not ok", () => {
  const ignored = ({ kind }: { kind: string }) => (kind === "lint" ? bad(IGNORED, { exitCode: 2 }) : undefined);

  it("runs a target's lint without flat config and everything else untouched", async () => {
    const h = verifierHarness({ commands: ({ kind }) => (kind === "lint" ? ok("") : undefined) });
    h.passing(1);
    await h.verifier.run(FABRIC.repo);
    const lints = h.kinds("lint");
    expect(lints.length).toBeGreaterThan(1);
    for (const call of lints) expect(call.request.env.ESLINT_USE_FLAT_CONFIG).toBe("false");
    for (const call of [...h.kinds("test"), ...h.kinds("install")]) expect(call.request.env).not.toHaveProperty("ESLINT_USE_FLAT_CONFIG");
  });

  it("logs not_checked with the reason, does not fail the group, and says so in the baseline line and the PR body", async () => {
    const h = verifierHarness({ commands: ignored });
    h.passing(1);
    expect(await h.verifier.run(FABRIC.repo)).toMatchObject({ prOpen: 1 });
    const row = lintRow(h.rows() as never);
    expect(row.outcome).toBe("not_checked");
    expect(row.detail).toContain("lint not checked: exit 2");
    expect(row.detail).toContain(IGNORED_REASON);
    expect(h.workerRuns).toHaveLength(0);
    expect(h.group().verify?.lint).toMatchObject({ ok: true, exitCode: 2, notChecked: IGNORED_REASON });
    expect(h.rows().find((r) => r.step === "baseline")?.detail).toContain(`lint not checked: ${IGNORED_REASON}`);
    const body = h.gh.prs.at(-1)?.body ?? "";
    expect(body).toContain("**not checked**");
    expect(body).toContain(IGNORED_REASON);
    expect(body).not.toMatch(/Lint: .* passed/);
  });

  it("still fails a fix that adds an identifiable problem when the baseline could not lint", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "lint" ? (baseline ? bad(IGNORED, { exitCode: 2 }) : bad("src/util/misc.ts\n  2:3  error  Bad  rule-x\n")) : undefined), worker: () => FIXED });
    await h.verifier.run(FABRIC.repo);
    expect(h.workerRuns[0]!.prompt).toContain("rule-x");
  });

  it("stays ok when the baseline could not lint but the fix lints clean", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "lint" ? (baseline ? bad(IGNORED, { exitCode: 2 }) : ok("")) : undefined) });
    h.passing(1);
    await h.verifier.run(FABRIC.repo);
    const row = lintRow(h.rows() as never);
    expect(row.outcome).toBe("ok");
    expect(h.group().verify?.lint?.notChecked).toBeUndefined();
  });

  it("keeps today's verdict when the default branch lints and the fix only breaks the lint run", async () => {
    const h = verifierHarness({ commands: ({ kind, baseline }) => (kind === "lint" && !baseline ? bad(IGNORED, { exitCode: 2 }) : undefined), worker: () => FIXED });
    await h.verifier.run(FABRIC.repo);
    expect(h.workerRuns[0]!.prompt).toContain("The lint command `pnpm run lint` failed (exit 2)");
  });
});

describe("PR body", () => {
  it("shows a normal lint run as before", () => {
    const body = buildPrBody({
      group: { issueKeys: ["a"], rule: "r", files: ["f"] },
      sonarBaseUrl: "https://sonar",
      projectKey: "p",
      lint: { command: "npm run lint", exitCode: 0, durationMs: 1000, timedOut: false, newProblems: [], baselineFailures: 0, ok: true },
    });
    expect(body).toContain("- Lint: `npm run lint` passed in 1.0 s");
  });
});

describe("the reports say lint was not checked", () => {
  const night = (records: ReturnType<typeof line>[]) => computeReport({ date: DATE, records, ledger: [] });
  const wrong = (data: ReturnType<typeof computeReport>) => data.wrong.find((s) => s.title === "Lint was not checked");

  it("reads a new not_checked record", () => {
    const data = night([
      line(1, "verifier", "lint", "not_checked", ["k1"], { detail: `npm run lint: lint not checked: exit 2, no problems identified, so nothing was linted: ${IGNORED_REASON}` }),
      line(5, "verifier", "lint", "not_checked", ["k2"], { detail: `npm run lint: lint not checked: exit 2, no problems identified, so nothing was linted: ${IGNORED_REASON}` }),
    ]);
    expect(wrong(data)!.items).toEqual([expect.stringContaining(`lint was not checked for 2 issue(s): npm run lint: lint not checked`)]);
    expect(wrong(data)!.items[0]).toContain(IGNORED_REASON);
  });

  it("reads Run #2's historic record, logged as ok with exit 2 and 0 new problems, without changing the log", () => {
    const records = ["k1", "k2", "k3"].map((k, i) => line(i, "verifier", "lint", "ok", [k], { detail: "npm run lint: exit 2, 0 new problem(s)" }, "Atharva2026/mathjs"));
    const before = JSON.stringify(records);
    const data = night(records);
    expect(wrong(data)!.items).toEqual([expect.stringContaining("Atharva2026/mathjs: lint was not checked for 3 issue(s): npm run lint: exit 2, 0 new problem(s)")]);
    expect(JSON.stringify(records)).toBe(before);
    expect(data.counts.regressions).toBe(0);

    const md = renderMarkdown(data, SKIPPED);
    expect(md).toContain("Lint was not checked");
    expect(md).toContain("exit 2, 0 new problem(s)");
    const html = renderHtml(data, SKIPPED);
    expect(html).toContain("Lint was not checked");
    expect(html).toContain("exit 2, 0 new problem(s)");
  });

  it("does not flag a lint that ran", () => {
    const data = night([
      line(1, "verifier", "lint", "ok", ["k1"], { detail: "npm run lint: lint ok: exit 0, 0 new warning(s) (not blocking)" }),
      line(2, "verifier", "lint", "ok", ["k2"], { detail: "npm run lint: exit 1, 0 new problem(s)" }),
      line(3, "verifier", "lint", "failed", ["k3"], { detail: "npm run lint: exit 2, 0 new problem(s)" }),
      line(4, "fixer", "lint", "ok", ["k4"], { detail: "npm run lint: exit 2, 0 new problem(s)" }),
    ]);
    expect(wrong(data)).toBeUndefined();
  });
});
