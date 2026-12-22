import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/env.js";
import { loadRules } from "../src/config/rules.js";
import { loadTargets } from "../src/config/targets.js";
import type { FetchLike, SonarIssue } from "../src/sonar/client.js";

export const ROOT = join(import.meta.dirname, "..");
export const targets = loadTargets(join(ROOT, "test", "fixtures", "targets.json")).targets;
export const rules = loadRules(join(ROOT, "rules.json"));

export const tmpConfigIn = (dir: string) => loadConfig({ STATE_DIR: "state", RUNS_DIR: "runs" }, dir);

export function tmpConfig() {
  const dir = mkdtempSync(join(tmpdir(), "nc-shift-"));
  return { dir, config: tmpConfigIn(dir) };
}

export const sonarIssue = (project: string, n: number, extra: Partial<SonarIssue> = {}): SonarIssue => ({
  key: `${project}-${n}`,
  rule: "typescript:S7773",
  component: `${project}:src/file${n % 2}.ts`,
  message: `issue ${n}`,
  textRange: { startLine: n * 10, endLine: n * 10 },
  ...extra,
});

export type FakeWeb = {
  fetch: FetchLike;
  calls: { sonar: string[]; github: string[] };
};

/**
 * A fake SonarQube Cloud and raw.githubusercontent.com.
 * `sonarFailures` maps a project key to how many of its first calls answer HTTP 503 (Infinity: always).
 */
export function fakeWeb(options: {
  issues: Record<string, SonarIssue[]>;
  sonarFailures?: Record<string, number>;
  github?: Record<string, number>;
}): FakeWeb {
  const calls = { sonar: [] as string[], github: [] as string[] };
  const failed: Record<string, number> = {};
  const fetchFn: FetchLike = async (url) => {
    const u = new URL(url);
    if (u.hostname === "raw.githubusercontent.com") {
      calls.github.push(u.pathname);
      const status = options.github?.[u.pathname.split("/").pop()!] ?? 404;
      return { ok: status === 200, status, json: async () => ({}) };
    }
    const project = u.searchParams.get("componentKeys")!;
    calls.sonar.push(project);
    failed[project] = (failed[project] ?? 0) + 1;
    if (failed[project]! <= (options.sonarFailures?.[project] ?? 0)) {
      return { ok: false, status: 503, statusText: "Service Unavailable", json: async () => ({}) };
    }
    const all = options.issues[project] ?? [];
    return { ok: true, status: 200, json: async () => ({ paging: { total: all.length }, issues: all }) };
  };
  return { fetch: fetchFn, calls };
}

export function readJsonl(runsDir: string): Record<string, unknown>[] {
  return readdirSync(runsDir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .flatMap((f) =>
      readFileSync(join(runsDir, f), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    );
}
