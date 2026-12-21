import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/env.js";
import {
  GIT_LOCATIONS,
  SYSTEM_PATH,
  fixedPath,
  isExecutableFile,
  resolveGitBinary,
  resolveToolBinary,
  toolLocations,
} from "../src/config/binaries.js";
import { GitError, createGitRunner } from "../src/git/runner.js";

const tmp = () => mkdtempSync(join(tmpdir(), "nc-bin-"));
const only = (...present: string[]) => (path: string) => present.includes(path);

describe("resolveGitBinary", () => {
  it("tries GIT_BIN first, then the fixed locations in order", () => {
    expect(resolveGitBinary("/custom/git", GIT_LOCATIONS, only("/custom/git", "/usr/bin/git"))).toBe("/custom/git");
    expect(resolveGitBinary(undefined, GIT_LOCATIONS, only("/opt/homebrew/bin/git", "/usr/local/bin/git"))).toBe("/opt/homebrew/bin/git");
    expect(resolveGitBinary(undefined, GIT_LOCATIONS, only("/usr/local/bin/git"))).toBe("/usr/local/bin/git");
    expect(resolveGitBinary(undefined, GIT_LOCATIONS, only("/usr/bin/git", "/opt/homebrew/bin/git"))).toBe("/usr/bin/git");
    expect(GIT_LOCATIONS).toEqual(["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"]);
  });

  it("fails clearly when git is nowhere, or GIT_BIN is relative or not executable", () => {
    expect(() => resolveGitBinary(undefined, GIT_LOCATIONS, only())).toThrow(/git not found: set GIT_BIN or install it at one of \/usr\/bin\/git, \/opt\/homebrew\/bin\/git, \/usr\/local\/bin\/git/);
    expect(() => resolveGitBinary("git", GIT_LOCATIONS, only("git"))).toThrow(/GIT_BIN must be an absolute path/);
    expect(() => resolveGitBinary("/custom/git", GIT_LOCATIONS, only("/usr/bin/git"))).toThrow(/GIT_BIN "\/custom\/git" is not an executable file/);
  });
});

describe("resolveToolBinary and fixedPath", () => {
  it("keeps an absolute command, uses the configured path, else searches the fixed locations only", () => {
    expect(resolveToolBinary("/x/tirion", undefined, [], only())).toBe("/x/tirion");
    expect(resolveToolBinary("tirion", "/y/tirion", [], only("/y/tirion"))).toBe("/y/tirion");
    expect(resolveToolBinary("tirion", undefined, ["/a", "/b"], only("/b/tirion", "/a/other"))).toBe("/b/tirion");
    expect(toolLocations("/home/u")).toEqual(["/home/u/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
  });

  it("fails clearly when the tool is missing or the configured path is unusable", () => {
    expect(() => resolveToolBinary("tirion", undefined, ["/a"], only())).toThrow(/"tirion" not found in \/a/);
    expect(() => resolveToolBinary("tirion", "rel/tirion", [], only("rel/tirion"))).toThrow(/not an absolute executable file/);
    expect(() => resolveToolBinary("tirion", "/y/tirion", [], only())).toThrow(/not an absolute executable file/);
  });

  it("builds a PATH of the tools' directories plus the system directories, once each", () => {
    expect(SYSTEM_PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
    expect(fixedPath()).toBe(SYSTEM_PATH);
    expect(fixedPath("/h/.local/bin/tirion", "/opt/homebrew/bin/node", "/h/.local/bin/claude")).toBe(`/h/.local/bin:/opt/homebrew/bin:${SYSTEM_PATH}`);
    expect(fixedPath("/usr/bin/git")).toBe(SYSTEM_PATH);
  });
});

describe("isExecutableFile", () => {
  it("accepts an executable file and rejects a directory, a plain file and a missing path", () => {
    const dir = tmp();
    const script = join(dir, "run");
    const plain = join(dir, "plain");
    writeFileSync(script, "#!/bin/sh\n");
    chmodSync(script, 0o755);
    writeFileSync(plain, "x", { mode: 0o644 });
    mkdirSync(join(dir, "sub"));
    expect(isExecutableFile(script)).toBe(true);
    expect(isExecutableFile(plain)).toBe(false);
    expect(isExecutableFile(join(dir, "sub"))).toBe(false);
    expect(isExecutableFile(join(dir, "missing"))).toBe(false);
  });
});

describe("loadConfig binary overrides", () => {
  it("reads GIT_BIN, TIRION_BIN and CLAUDE_BIN, empty meaning unset", () => {
    expect(loadConfig({}, "/r")).toMatchObject({ gitBin: undefined, tirionBin: undefined, claudeBin: undefined });
    expect(loadConfig({ GIT_BIN: "/g/git", TIRION_BIN: "/t/tirion", CLAUDE_BIN: " " }, "/r")).toMatchObject({ gitBin: "/g/git", tirionBin: "/t/tirion", claudeBin: undefined });
  });
});

describe("createGitRunner", () => {
  const original = process.env.PATH;
  afterEach(() => {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  });

  /** A stand-in git that reports how it was started. */
  function fakeGit(body: string): string {
    const path = join(tmp(), "git");
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  it("runs the resolved absolute binary and never hands the child the parent's PATH", async () => {
    process.env.PATH = "/tmp/night-crew-writable:/usr/bin";
    const run = createGitRunner(5_000, fakeGit('echo "$PATH"'));
    expect((await run(["status"], { env: { PATH: "/tmp/also-writable" } })).trim()).toBe(SYSTEM_PATH);
  });

  it("still passes HOME, USER and the caller's variables through", async () => {
    process.env.HOME = process.env.HOME ?? "/home/test";
    process.env.USER = process.env.USER ?? "night-crew-test";
    const run = createGitRunner(5_000, fakeGit('echo "$HOME|$USER|$EXTRA|$GIT_TERMINAL_PROMPT"'));
    expect((await run([], { env: { EXTRA: "x" } })).trim()).toBe(`${process.env.HOME}|${process.env.USER}|x|0`);
  });

  it("passes the arguments and reports a failure as a GitError", async () => {
    const run = createGitRunner(5_000, fakeGit('echo "$@"; echo boom >&2; exit 3'));
    const error = await run(["a", "b"]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitError);
    expect(error).toMatchObject({ exitCode: 3, stderr: "boom\n" });
  });

  it("finds the real git without a PATH at all", async () => {
    delete process.env.PATH;
    await expect(createGitRunner(5_000)(["--version"])).resolves.toMatch(/^git version/);
  });

  it("fails at creation with a clear error when GIT_BIN is not usable", () => {
    expect(() => createGitRunner(5_000, "/nonexistent/git")).toThrow(/GIT_BIN "\/nonexistent\/git" is not an executable file/);
  });
});
