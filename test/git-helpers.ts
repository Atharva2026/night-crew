import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CheckoutManager } from "../src/git/checkouts.js";
import type { GitOptions, GitRunner } from "../src/git/runner.js";
import { WorktreeManager } from "../src/git/worktrees.js";
import { RunLogger } from "../src/log/run-logger.js";
import type { GroupRecord } from "../src/state/ledger.js";
import { targets } from "./helpers.js";

export const FABRIC = targets[0]!;
export const SHA = "0123456789abcdef0123456789abcdef01234567";

export type Call = { args: string[]; cwd: string | undefined; env: Record<string, string> | undefined };
export type Handler = (call: Call) => string | Promise<string>;

/**
 * A git runner that records every call and answers like a tiny git: `clone` creates the clone's
 * `.git`, `worktree add` and `remove` create and delete the directory and keep a registry that
 * `worktree list --porcelain` prints. Handlers keyed by "<command>" or "worktree <sub>" override it.
 */
export function fakeGit(overrides: Record<string, Handler> = {}) {
  const calls: Call[] = [];
  const registered = new Set<string>();
  const defaults: Record<string, Handler> = {
    clone: ({ args }) => {
      mkdirSync(join(args.at(-1)!, ".git"), { recursive: true });
      return "";
    },
    config: () => "configured\n",
    "remote get-url": () => "https://github.com/Atharva2026/fabric.js.git\n",
    "rev-parse": () => `${SHA}\n`,
    "worktree add": ({ args }) => {
      const path = args.at(-2)!;
      mkdirSync(path, { recursive: true });
      registered.add(path);
      return "";
    },
    "worktree remove": ({ args }) => {
      const path = args.at(-1)!;
      rmSync(path, { recursive: true, force: true });
      registered.delete(path);
      return "";
    },
    "worktree list": () => [...registered].map((p) => `worktree ${p}\nHEAD ${SHA}\nbranch refs/heads/x\n`).join("\n"),
  };
  const git: GitRunner = async (args: string[], options: GitOptions = {}) => {
    const call: Call = { args, cwd: options.cwd, env: options.env };
    calls.push(call);
    const key = args[0] === "worktree" || args[0] === "remote" ? `${args[0]} ${args[1]}` : args[0]!;
    const handler = overrides[key] ?? defaults[key];
    return handler ? handler(call) : "";
  };
  return { git, calls, registered, commands: () => calls.map((c) => c.args.join(" ")) };
}

export function makeManagers(git: GitRunner, remoteUrl?: (repo: string) => string) {
  const dir = mkdtempSync(join(tmpdir(), "nc-git-"));
  const logger = new RunLogger(join(dir, "runs"));
  const workdirDir = join(dir, "workdir");
  const worktreesDir = join(dir, "worktrees");
  const checkouts = new CheckoutManager({ git, logger, workdirDir, ...(remoteUrl ? { remoteUrl } : {}) });
  const worktrees = new WorktreeManager({ git, logger, checkouts, worktreesDir });
  return { dir, logger, runsDir: join(dir, "runs"), workdirDir, worktreesDir, checkouts, worktrees };
}

export const group = (key: string, extra: Partial<GroupRecord> = {}): GroupRecord => ({
  key,
  target: FABRIC.repo,
  rule: "typescript:S7773",
  files: ["src/util/misc.ts"],
  issueKeys: [`${key}-i1`],
  lines: 2,
  state: "queued",
  createdAt: "2026-12-21T00:00:00.000Z",
  updatedAt: "2026-12-21T00:00:00.000Z",
  ...extra,
});
