import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSubagentSessionStore, SubagentSupervisor } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { SYSTEM_PATH, fixedPath } from "../src/config/binaries.js";
import { loadConfig } from "../src/config/env.js";
import {
  FALLBACK_ARGS,
  FALLBACK_TIMEOUT_MS,
  answerPath,
  buildWorkerArgs,
  createSupervisedRunner,
  parseWorkersFile,
  resolveWorkers,
  workerEnv,
  type WorkerSpec,
} from "../src/worker/profile.js";
import { ROOT } from "./helpers.js";

const FAKE = join(ROOT, "test", "fixtures", "fake-worker.mjs");
const tmp = () => mkdtempSync(join(tmpdir(), "nc-worker-"));
const configFor = (dir: string, env: Record<string, string> = {}) => loadConfig({ WORKERS_FILE: join(dir, "workers.json"), ...env }, dir);

describe("resolveWorkers", () => {
  it("defaults: Tirion on the subscription as primary, Tirion on local Ollama as fallback", () => {
    const { primary, fallback } = resolveWorkers(configFor(tmp()));
    expect(primary).toMatchObject({ id: "primary", kind: "tirion", command: "tirion", extraArgs: [], timeoutMs: 15 * 60_000, needsOllama: false });
    expect(fallback).toMatchObject({
      id: "fallback",
      kind: "tirion",
      command: "tirion",
      model: "gemma4:12b",
      timeoutMs: FALLBACK_TIMEOUT_MS,
      needsOllama: true,
      extraArgs: ["--build-provider-profile", "ollama", "--build-base-model", "gemma4:12b", "--no-memory-auto-save", "--timeout", "1800"],
    });
    expect(FALLBACK_TIMEOUT_MS).toBe(30 * 60_000);
    expect(fallback!.extraArgs).toBe(FALLBACK_ARGS);
  });

  it("CLI_WORKER=claude-code picks the claude command; the timeout is configurable", () => {
    const { primary } = resolveWorkers(configFor(tmp(), { CLI_WORKER: "claude-code", WORKER_TIMEOUT_MINUTES: "2" }));
    expect(primary).toMatchObject({ kind: "claude-code", command: "claude", timeoutMs: 120_000 });
  });

  it("MODEL_PROVIDER=ollama makes the Ollama profile the primary, with no fallback", () => {
    const { primary, fallback } = resolveWorkers(configFor(tmp(), { MODEL_PROVIDER: "ollama" }));
    expect(primary).toMatchObject({ id: "primary", model: "gemma4:12b", needsOllama: true, timeoutMs: 15 * 60_000 });
    expect(fallback).toBeUndefined();
  });

  it("refuses the reserved anthropic provider", () => {
    expect(() => resolveWorkers(configFor(tmp(), { MODEL_PROVIDER: "anthropic" }))).toThrow(/reserved/);
  });

  it("workers.json overrides either profile and can switch the fallback off", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "workers.json"),
      JSON.stringify({ primary: { model: "sonnet", timeoutMinutes: 3, baseArgs: ["x"] }, fallback: { model: "qwen", extraArgs: ["--a"], needsOllama: false } }),
    );
    const { primary, fallback } = resolveWorkers(configFor(dir));
    expect(primary).toMatchObject({ model: "sonnet", timeoutMs: 180_000, baseArgs: ["x"], command: "tirion" });
    expect(fallback).toMatchObject({ model: "qwen", extraArgs: ["--a"], needsOllama: false, timeoutMs: FALLBACK_TIMEOUT_MS });

    writeFileSync(join(dir, "workers.json"), JSON.stringify({ fallback: null }));
    expect(resolveWorkers(configFor(dir)).fallback).toBeUndefined();
  });

  it.each([
    ["[]", /must be an object/],
    ['{"primary": 3}', /primary must be an object or null/],
    ['{"primary": {"kind": "gpt"}}', /kind must be/],
    ['{"primary": {"command": ""}}', /command must be a non-empty string/],
    ['{"primary": {"baseArgs": [1]}}', /baseArgs must be an array of strings/],
    ['{"primary": {"needsOllama": "yes"}}', /needsOllama must be a boolean/],
    ['{"primary": {"timeoutMinutes": 0}}', /timeoutMinutes must be a positive number/],
  ])("rejects workers.json %s", (json, message) => {
    expect(() => parseWorkersFile(json)).toThrow(message);
  });

  it("accepts a kind override", () => {
    expect(parseWorkersFile('{"primary": {"kind": "claude-code"}}')).toEqual({ primary: { kind: "claude-code" } });
  });
});

const SPEC: WorkerSpec = { id: "primary", kind: "tirion", command: "tirion", baseArgs: [], extraArgs: [], model: "m", timeoutMs: 1000, needsOllama: false };

describe("buildWorkerArgs", () => {
  const input = { worktree: "/w/t/k", prompt: "do it", answerPath: "/w/t/k.answer.md" };

  it("builds the Tirion command line", () => {
    expect(buildWorkerArgs(SPEC, input)).toEqual([
      "--cd", "/w/t/k", "--mode", "build", "--access", "workspace", "--prompt-permission-mode", "allow-and-record", "--prompt", "do it", "-o", "/w/t/k.answer.md",
    ]);
  });

  it("puts the fallback's Ollama flags before the prompt", () => {
    const args = buildWorkerArgs({ ...SPEC, extraArgs: FALLBACK_ARGS }, input);
    expect(args.indexOf("--build-provider-profile")).toBeLessThan(args.indexOf("--prompt"));
    expect(args.slice(-2)).toEqual(["-o", "/w/t/k.answer.md"]);
  });

  it("builds the Claude Code command line, which answers on stdout", () => {
    expect(buildWorkerArgs({ ...SPEC, kind: "claude-code", baseArgs: ["b"], extraArgs: ["--e"] }, input)).toEqual(["b", "-p", "do it", "--permission-mode", "acceptEdits", "--e"]);
  });

  it("names the answer file beside the worktree", () => {
    expect(answerPath("/w/t/key", "key")).toBe("/w/t/key.answer.md");
  });
});

describe("workerEnv", () => {
  it("passes exactly PATH, HOME, USER, LOGNAME and TMPDIR, and no secret, with a fixed PATH instead of the host's", () => {
    const source = {
      PATH: "/tmp/writable:/bin",
      HOME: "/h",
      USER: "u",
      LOGNAME: "l",
      TMPDIR: "/t",
      SHELL: "/bin/zsh",
      ANTHROPIC_API_KEY: "secret",
      SONAR_TOKEN: "t",
      GITHUB_TOKEN: "g",
      GH_TOKEN: "g",
    };
    expect(workerEnv(source)).toEqual({ PATH: SYSTEM_PATH, HOME: "/h", USER: "u", LOGNAME: "l", TMPDIR: "/t" });
    expect(Object.keys(workerEnv(source)).sort()).toEqual(["HOME", "LOGNAME", "PATH", "TMPDIR", "USER"]);
    expect(workerEnv(source, fixedPath("/opt/x/bin/tirion")).PATH).toBe(`/opt/x/bin:${SYSTEM_PATH}`);
  });

  it("leaves out a variable the host does not have", () => {
    expect(workerEnv({ PATH: "/bin" })).toEqual({ PATH: SYSTEM_PATH });
  });
});

describe("createSupervisedRunner (real supervisor and sandbox, fake command)", () => {
  const fake: WorkerSpec = { ...SPEC, command: process.execPath, baseArgs: [FAKE], timeoutMs: 20_000 };

  function setup() {
    const dir = tmp();
    const worktree = join(dir, "worktrees", "t", "k1");
    mkdirSync(worktree, { recursive: true });
    return { dir, worktree, run: createSupervisedRunner({ stateDir: join(dir, "state") }) };
  }

  it("runs the command in the worktree with only PATH and HOME, reads the answer file and records the session", async () => {
    process.env.NIGHT_CREW_TEST_SECRET = "leak";
    process.env.USER ||= "night-crew-test";
    const s = setup();
    const outcome = await s.run({ spec: fake, key: "k1", worktree: s.worktree, prompt: "fix it" });
    delete process.env.NIGHT_CREW_TEST_SECRET;

    expect(outcome).toMatchObject({ status: "succeeded", exitCode: 0 });
    expect(outcome.answer).toContain("RESULT: fixed — replaced parseInt with Number.parseInt");
    expect(outcome.stderr).toContain("tirion: completed in 1.5s");
    expect(existsSync(answerPath(s.worktree, "k1"))).toBe(true);

    const seen = JSON.parse(outcome.stdout.split("\n")[0]!) as { argv: string[]; env: string[]; cwd: string };
    expect(seen.argv.slice(0, 9)).toEqual(["--cd", s.worktree, "--mode", "build", "--access", "workspace", "--prompt-permission-mode", "allow-and-record", "--prompt"]);
    expect(seen.argv.at(-1)).toBe(answerPath(s.worktree, "k1"));
    expect(seen.env).toEqual(expect.arrayContaining(["PATH", "HOME", "USER"]));
    expect(seen.env).not.toContain("SONAR_TOKEN");
    expect(seen.env).not.toContain("NIGHT_CREW_TEST_SECRET");
    expect(seen.env).not.toContain("ANTHROPIC_API_KEY");
    expect(seen.cwd.endsWith("k1")).toBe(true);

    const sessions = await new FileSubagentSessionStore(join(s.dir, "state", "subagents", "sessions.json")).list();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ status: "succeeded", profileId: "night-crew-tirion-primary" });
  });

  it("gives the worker only its own directory, node's and the system directories, never the host PATH", async () => {
    const hostPath = process.env.PATH;
    process.env.PATH = `/tmp/night-crew-writable:${hostPath ?? ""}`;
    const s = setup();
    const outcome = await s.run({ spec: fake, key: "k1", worktree: s.worktree, prompt: "fix it" }).finally(() => {
      if (hostPath === undefined) delete process.env.PATH;
      else process.env.PATH = hostPath;
    });
    const seen = JSON.parse(outcome.stdout.split("\n")[0]!) as { path: string };
    expect(seen.path).toBe(fixedPath(process.execPath));
    expect(seen.path).not.toContain("night-crew-writable");
  });

  it("resolves a bare command through the configured binary and puts its directory on the worker PATH", async () => {
    const dir = tmp();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const tirion = join(bin, "tirion");
    writeFileSync(tirion, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
    const worktree = join(dir, "worktrees", "t", "k1");
    mkdirSync(worktree, { recursive: true });
    const run = createSupervisedRunner({ stateDir: join(dir, "state"), binaries: { tirion } });
    const outcome = await run({ spec: { ...fake, command: "tirion", baseArgs: [] }, key: "k1", worktree, prompt: "fix it" });
    expect(outcome.status).toBe("succeeded");
    const seen = JSON.parse(outcome.stdout.split("\n")[0]!) as { path: string };
    expect(seen.path).toBe(fixedPath(tirion, process.execPath));
    expect(seen.path.split(":")[0]).toBe(bin);
  });

  it("fails the attempt with a clear message when the worker program cannot be found", async () => {
    const s = setup();
    const outcome = await s.run({ spec: { ...fake, command: "night-crew-no-such-worker", baseArgs: [] }, key: "k1", worktree: s.worktree, prompt: "x" });
    expect(outcome).toMatchObject({ status: "failed", exitCode: 127 });
    expect(outcome.stderr).toContain('"night-crew-no-such-worker" not found');
  });

  it("uses stdout as the answer for a worker that writes no file (Claude Code)", async () => {
    const s = setup();
    const outcome = await s.run({ spec: { ...fake, kind: "claude-code" }, key: "k1", worktree: s.worktree, prompt: "fix it" });
    expect(outcome.status).toBe("succeeded");
    expect(outcome.answer).toContain("RESULT: fixed");
  });

  it("returns a failed outcome with the worker's stderr", async () => {
    const s = setup();
    const outcome = await s.run({ spec: fake, key: "k1", worktree: s.worktree, prompt: "SCENARIO:limit" });
    expect(outcome).toMatchObject({ status: "failed", exitCode: 1 });
    expect(outcome.stderr).toContain("Claude Code stopped before it answered");
  });

  it("stops a runaway at its timeout", async () => {
    const s = setup();
    const outcome = await s.run({ spec: fake, key: "k1", worktree: s.worktree, prompt: "SCENARIO:hang", timeoutMs: 600 });
    expect(outcome.status).toBe("timed_out");
  });

  it("reports a command that cannot start as a failure", async () => {
    const s = setup();
    const outcome = await s.run({ spec: { ...fake, command: "definitely-not-a-command-xyz", baseArgs: [] }, key: "k1", worktree: s.worktree, prompt: "x" });
    expect(outcome.status).not.toBe("succeeded");
    expect(outcome.exitCode).not.toBe(0);
  });

  it("uses a supplied supervisor", async () => {
    const dir = tmp();
    const supervisor = new SubagentSupervisor({ store: new FileSubagentSessionStore(join(dir, "s.json")), supervisorId: "x" });
    const worktree = join(dir, "t", "k");
    mkdirSync(worktree, { recursive: true });
    const run = createSupervisedRunner({ stateDir: dir, supervisor });
    expect((await run({ spec: fake, key: "k", worktree, prompt: "p" })).status).toBe("succeeded");
    expect(await supervisor.list()).toHaveLength(1);
  });
});
