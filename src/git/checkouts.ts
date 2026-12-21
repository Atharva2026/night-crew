import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Target } from "../config/targets.js";
import type { RunLogger } from "../log/run-logger.js";
import type { GitRunner } from "./runner.js";

export type CheckoutDeps = {
  git: GitRunner;
  logger: RunLogger;
  /** Directory that holds one clone per target. */
  workdirDir: string;
  /** Clone URL of a fork. Tests point this at a local repo. */
  remoteUrl?: (repo: string) => string;
};

export type Checkout = {
  /** The clone's directory. */
  path: string;
  /** `origin/<branch>` as of the fetch. */
  head: string;
};

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function defaultRemoteUrl(repo: string): string {
  return `https://github.com/${repo}.git`;
}

/** `<owner>/<repo>` to the directory name `<owner>__<repo>`. Rejects anything that could leave the workdir. */
export function checkoutDirName(repo: string): string {
  const [owner, name] = repo.split("/");
  if (!REPO_NAME.test(repo) || [owner, name].some((part) => part === "." || part === "..")) {
    throw new Error(`invalid repo name "${repo}"; expected owner/name`);
  }
  return `${owner}__${name}`;
}

export function checkoutPath(workdirDir: string, repo: string): string {
  return join(workdirDir, checkoutDirName(repo));
}

/**
 * One clone per target fork. The clone is single-branch, blob-filtered and has no working tree of
 * its own (worktrees hold the files), so it stays small. Only the fork is ever contacted.
 */
export class CheckoutManager {
  private readonly remoteUrl: (repo: string) => string;

  constructor(private readonly deps: CheckoutDeps) {
    this.remoteUrl = deps.remoteUrl ?? defaultRemoteUrl;
  }

  path(repo: string): string {
    return checkoutPath(this.deps.workdirDir, repo);
  }

  exists(repo: string): boolean {
    return existsSync(join(this.path(repo), ".git"));
  }

  /**
   * Makes sure the clone exists, fetches the target branch and resets the local branch to
   * `origin/<branch>`. Call it before each group so every worktree starts from the fork's tip.
   */
  async ensure(target: Pick<Target, "repo" | "upstream" | "branch">, issueKeys: string[] = []): Promise<Checkout> {
    if (target.repo.toLowerCase() === target.upstream.toLowerCase()) {
      throw new Error(`refusing to use ${target.repo}: the fork and the upstream are the same repo`);
    }
    const { git, logger } = this.deps;
    const path = this.path(target.repo);
    const url = this.remoteUrl(target.repo);
    const log = (step: string, outcome: string, started: number, detail?: string) =>
      logger.log({
        agent: "fixer",
        target: target.repo,
        issueKeys,
        step,
        outcome,
        durationMs: Math.round(performance.now() - started),
        ...(detail === undefined ? {} : { detail }),
      });

    if (!this.exists(target.repo)) {
      const started = performance.now();
      rmSync(path, { recursive: true, force: true });
      mkdirSync(dirname(path), { recursive: true });
      try {
        await git(["clone", "--single-branch", "--branch", target.branch, "--filter=blob:none", "--no-checkout", url, path]);
      } catch (error) {
        rmSync(path, { recursive: true, force: true });
        log("checkout_clone", "error", started, error instanceof Error ? error.message : String(error));
        throw error;
      }
      log("checkout_clone", "ok", started, `${url} -> ${path}`);
    } else if ((await git(["remote", "get-url", "origin"], { cwd: path })).trim() !== url) {
      await git(["remote", "set-url", "origin", url], { cwd: path });
    }

    const started = performance.now();
    const remoteRef = `refs/remotes/origin/${target.branch}`;
    try {
      await git(["fetch", "--prune", "origin", `+refs/heads/${target.branch}:${remoteRef}`], { cwd: path });
      await git(["update-ref", `refs/heads/${target.branch}`, remoteRef], { cwd: path });
      const head = (await git(["rev-parse", remoteRef], { cwd: path })).trim();
      log("checkout_fetch", "ok", started, `origin/${target.branch} at ${head.slice(0, 12)}`);
      return { path, head };
    } catch (error) {
      log("checkout_fetch", "error", started, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
}
