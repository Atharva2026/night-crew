import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, readEnvFile } from "../src/config/env.js";
import { loadRules, parseRules } from "../src/config/rules.js";
import { loadTargets, parseTargets, targetSlug } from "../src/config/targets.js";
import { buildWorkerProfile, selectModel } from "../src/model/provider.js";

const target = (priority: number, repo: string) => ({
  priority,
  repo,
  upstream: "o/r",
  sonarProjectKey: "k",
  branch: "main",
  install: "i",
  test: "t",
  lint: "l",
});

describe("loadConfig", () => {
  it("uses defaults when nothing is set", () => {
    const c = loadConfig({}, "/work");
    expect(c.sonarBaseUrl).toBe("https://sonarcloud.io");
    expect(c.sonarOrg).toBe("atharva2026");
    expect(c.sonarToken).toBeUndefined();
    expect(c.stateDir).toBe("/work/state");
    expect(c.runsDir).toBe("/work/runs");
    expect(c.workdirDir).toBe("/work/workdir");
    expect(c.worktreesDir).toBe("/work/worktrees");
    expect(c.provider).toBe("cli");
    expect(c.cliWorker).toBe("tirion");
    expect(c.anthropicApiKeyConfigured).toBe(false);
  });

  it("reads overrides, trims blanks and strips trailing slashes", () => {
    const c = loadConfig(
      {
        SONAR_BASE_URL: "https://sq.example/",
        SONAR_TOKEN: "  tok ",
        STATE_DIR: "s",
        WORKDIR_DIR: "clones",
        WORKTREES_DIR: "/tmp/wt",
        MODEL_PROVIDER: "ollama",
        CLI_WORKER: "",
        ANTHROPIC_API_KEY: "x",
      },
      "/w",
    );
    expect(c.sonarBaseUrl).toBe("https://sq.example");
    expect(c.sonarToken).toBe("tok");
    expect(c.stateDir).toBe("/w/s");
    expect(c.workdirDir).toBe("/w/clones");
    expect(c.worktreesDir).toBe("/tmp/wt");
    expect(c.provider).toBe("ollama");
    expect(c.cliWorker).toBe("tirion");
    expect(c.anthropicApiKeyConfigured).toBe(true);
  });

  it.each([
    ["https://sq.example", "https://sq.example"],
    ["https://sq.example///", "https://sq.example"],
    ["https://sq.example/a/", "https://sq.example/a"],
    ["/".repeat(50_000), ""],
  ])("strips trailing slashes from the base URL %#", (input, expected) => {
    expect(loadConfig({ SONAR_BASE_URL: input }, "/w").sonarBaseUrl).toBe(expected);
  });

  it("rejects unknown providers and workers", () => {
    expect(() => loadConfig({ MODEL_PROVIDER: "gpt" })).toThrow(/MODEL_PROVIDER/);
    expect(() => loadConfig({ CLI_WORKER: "x" })).toThrow(/CLI_WORKER/);
  });

  it("reads the batch size and the circuit breaker cool-down, with their defaults", () => {
    const d = loadConfig({}, "/w");
    expect(d.fixBatchSize).toBe(10);
    expect(d.circuitBreakerCooldownMs).toBe(15 * 60_000);
    const c = loadConfig({ FIX_BATCH_SIZE: " 4 ", CIRCUIT_BREAKER_COOLDOWN_MINUTES: "0.5" }, "/w");
    expect(c.fixBatchSize).toBe(4);
    expect(c.circuitBreakerCooldownMs).toBe(30_000);
  });

  it.each(["0", "-3", "2.5", "ten", "NaN", "Infinity"])("rejects FIX_BATCH_SIZE=%s", (value) => {
    expect(() => loadConfig({ FIX_BATCH_SIZE: value }, "/w")).toThrow(/FIX_BATCH_SIZE/);
  });

  it.each(["0", "-1", "soon"])("rejects CIRCUIT_BREAKER_COOLDOWN_MINUTES=%s", (value) => {
    expect(() => loadConfig({ CIRCUIT_BREAKER_COOLDOWN_MINUTES: value }, "/w")).toThrow(/CIRCUIT_BREAKER_COOLDOWN_MINUTES/);
  });

  it("reads a dotenv file and treats a missing one as empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-env-"));
    const file = join(dir, ".env");
    writeFileSync(file, "SONAR_ORG=acme\n# c\nCLI_WORKER=claude-code\n");
    expect(readEnvFile(file)).toEqual({ SONAR_ORG: "acme", CLI_WORKER: "claude-code" });
    expect(readEnvFile(join(dir, "missing"))).toEqual({});
  });
});

describe("targets", () => {
  it("sorts by priority and validates", () => {
    const json = JSON.stringify({ organization: "o", targets: [target(2, "a/b"), target(1, "c/d")] });
    const file = parseTargets(json);
    expect(file.targets.map((t) => t.repo)).toEqual(["c/d", "a/b"]);
    expect(targetSlug(file.targets[0]!)).toBe("c_d");
  });

  it("reports the index of an invalid target", () => {
    const json = JSON.stringify({ organization: "o", targets: [target(1, "a/b"), { ...target(2, "c/d"), branch: "" }] });
    expect(() => parseTargets(json)).toThrow(/targets\[1\]\.branch/);
  });

  it.each([
    ["[]", /object/],
    [JSON.stringify({ organization: "", targets: [] }), /organization/],
    [JSON.stringify({ organization: "o", targets: [] }), /non-empty array/],
    [JSON.stringify({ organization: "o", targets: [1] }), /must be an object/],
    [JSON.stringify({ organization: "o", targets: [{ ...target(1, "a/b"), priority: "x" }] }), /priority/],
    [JSON.stringify({ organization: "o", targets: [{ ...target(1, "a/b"), test: "" }] }), /test/],
    [JSON.stringify({ organization: "o", targets: [target(1, "a/b"), target(2, "a/b")] }), /unique/],
  ])("rejects bad input %#", (json, message) => {
    expect(() => parseTargets(json)).toThrow(message);
  });

  it("loads the committed targets.json in the required order", () => {
    const file = loadTargets(join(import.meta.dirname, "..", "targets.json"));
    expect(file.organization).toBe("atharva2026");
    expect(file.targets.map((t) => t.sonarProjectKey)).toEqual(["Atharva2026_cytoscape.js", "Atharva2026_formulajs", "Atharva2026_openlayers", "Atharva2026_mathjs", "Atharva2026_tabulator", "Atharva2026_fabric.js", "Atharva2026_transform"]);
  });
});

describe("rules", () => {
  const valid = {
    allowlist: ["typescript:S1"],
    denyRules: ["S4036"],
    denyPathPrefixes: [".github/"],
    denyFileNames: ["yarn.lock"],
    maxLinesPerGroup: 40,
    maxFilesPerGroup: 3,
  };

  it("parses valid rules", () => {
    expect(parseRules(JSON.stringify(valid))).toEqual(valid);
  });

  it.each([
    ["1", /object/],
    [JSON.stringify({ ...valid, allowlist: [1] }), /allowlist/],
    [JSON.stringify({ ...valid, denyRules: "x" }), /denyRules/],
    [JSON.stringify({ ...valid, maxLinesPerGroup: 0 }), /maxLinesPerGroup/],
    [JSON.stringify({ ...valid, maxFilesPerGroup: "3" }), /maxFilesPerGroup/],
  ])("rejects bad rules %#", (json, message) => {
    expect(() => parseRules(json)).toThrow(message);
  });

  it("loads the committed rules.json with the 9 allowlisted rules and the caps", () => {
    const rules = loadRules(join(import.meta.dirname, "..", "rules.json"));
    expect(rules.allowlist).toHaveLength(9);
    expect(rules.denyRules).toContain("S4036");
    expect(rules.maxLinesPerGroup).toBe(40);
    expect(rules.maxFilesPerGroup).toBe(3);
  });

  it("keeps the rules the 23 December review found unsafe off the shipped allowlist, but in the demo's own file", () => {
    const unsafe = ["javascript:S3403", "javascript:S1848", "typescript:S1848"];
    const shipped = loadRules(join(import.meta.dirname, "..", "rules.json"));
    const demo = loadRules(join(import.meta.dirname, "..", "demo", "rules.json"));
    for (const rule of unsafe) {
      expect(shipped.allowlist).not.toContain(rule);
      expect(shipped.ruleNames).not.toHaveProperty([rule]);
      expect(demo.allowlist).toContain(rule);
    }
    expect(demo.allowlist).toEqual(expect.arrayContaining(shipped.allowlist));
    expect({ ...demo, allowlist: [], ruleNames: {} }).toEqual({ ...shipped, allowlist: [], ruleNames: {} });
  });
});

describe("model provider switch", () => {
  const base = { provider: "cli" as const, cliWorker: "tirion" as const, ollamaBaseUrl: "http://o", anthropicApiKeyConfigured: false };

  it("selects the tirion and claude-code command workers", () => {
    expect(selectModel(base)).toMatchObject({ kind: "cli", worker: "tirion", command: "tirion", promptArgs: ["--prompt"] });
    expect(selectModel({ ...base, cliWorker: "claude-code" })).toMatchObject({ kind: "cli", worker: "claude-code", command: "claude" });
  });

  it("selects the reserved api providers without needing a key", () => {
    expect(selectModel({ ...base, provider: "anthropic" })).toEqual({ kind: "anthropic", apiKeyConfigured: false });
    expect(selectModel({ ...base, provider: "ollama" })).toEqual({ kind: "ollama", baseUrl: "http://o" });
  });

  it("builds a command profile for the cli worker only", () => {
    const profile = buildWorkerProfile(selectModel(base), { prompt: "hi", cwd: "/tmp", timeoutMs: 5 });
    expect(profile.command).toBe("tirion");
    expect(profile.args).toEqual(["--prompt", "hi"]);
    expect(buildWorkerProfile(selectModel(base), { prompt: "x" }).id).toBe("night-crew-tirion");
    expect(() => buildWorkerProfile(selectModel({ ...base, provider: "ollama" }), { prompt: "x" })).toThrow(/reserved/);
  });
});
