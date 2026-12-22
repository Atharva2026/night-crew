import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, rmdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { targetSlug, type Target } from "../config/targets.js";
import type { RunLogger } from "../log/run-logger.js";
import { FINAL_STATES, type FileGroupLedger, type GroupRecord, type GroupState } from "../state/ledger.js";
import type { CheckoutManager } from "./checkouts.js";
import { isTransientNetworkText } from "../verify/network.js";
import { GitError, type GitRunner } from "./runner.js";

export type WorktreeDeps = {
  git: GitRunner;
  logger: RunLogger;
  checkouts: CheckoutManager;
  /** Directory that holds <target>/<key> worktrees. */
  worktreesDir: string;
  /** Called once a group has reached a final state (the playbook learns from it). A failure here never fails the group. */
  onFinal?: (record: GroupRecord) => Promise<unknown> | unknown;
};

/** What the worktree needs to know about a group. */
export type WorktreeGroup = Pick<GroupRecord, "key" | "rule" | "files" | "issueKeys">;

export type Worktree = {
  path: string;
  branch: string;
  /** True when the worktree was already there (a resumed group), false when created now. */
  reused: boolean;
};

/** The directory name of the baseline checkout; never a group key. */
export const BASELINE_KEY = "_baseline";

function slugify(text: string, max: number): string {
  const slug = text
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, ""); // runs of non-alphanumerics became one dash, so at most one dash can lead or trail
  return slug.slice(0, max).replace(/-$/, "") || "x";
}

/** `typescript:S7773` becomes `s7773`. */
export function ruleShort(rule: string): string {
  return slugify(rule.slice(rule.indexOf(":") + 1), 24);
}

/** `night-crew/<rule-short>/<file-slug>-<short-key>`; every part is limited to [a-z0-9-], so the ref is always valid. */
export function branchName(group: Pick<WorktreeGroup, "key" | "rule" | "files">): string {
  const file = group.files[0] ?? "group";
  return `night-crew/${ruleShort(group.rule)}/${slugify(file, 40)}-${slugify(group.key, 8)}`;
}

export function worktreePath(worktreesDir: string, target: Pick<Target, "repo">, key: string): string {
  return join(worktreesDir, targetSlug(target), key);
}

/** The same path with symlinks resolved (macOS reports /private/var for /var), or just made absolute when it is gone. */
function canonical(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A worktree was asked for at a commit that neither the clone nor the fork's group branch has. */
export class CommitNotFoundError extends Error {
  constructor(
    readonly commit: string,
    readonly branch: string,
    why?: string,
  ) {
    super(`commit ${commit.slice(0, 12)} of ${branch} is not in the local clone and not on origin/${branch}${why === undefined ? "" : ` (${why})`}`);
    this.name = "CommitNotFoundError";
  }
}

/**
 * One git worktree per issue group, on its own branch from `origin/<branch>`. Disk is tight, so a
 * worktree is deleted as soon as its group is final; `cleanupOrphans` is the safety net for a
 * process that died between the state change and the delete.
 */
export class WorktreeManager {
  constructor(private readonly deps: WorktreeDeps) {}

  /** The target's clone directory when it exists, so git settings can be read from it. */
  cloneDir(target: Pick<Target, "repo">): string | undefined {
    return this.deps.checkouts.exists(target.repo) ? this.deps.checkouts.path(target.repo) : undefined;
  }

  path(target: Pick<Target, "repo">, key: string): string {
    return worktreePath(this.deps.worktreesDir, target, key);
  }

  /**
   * Fetches the fork, then makes the group's worktree. A worktree left by an earlier attempt of the
   * same group is reused as is (its checkpointed work stays); a half-made one is rebuilt.
   */
  async create(target: Target, group: WorktreeGroup, startPoint?: string): Promise<Worktree> {
    const { git, logger, checkouts } = this.deps;
    const started = performance.now();
    const log = (outcome: string, detail?: string) =>
      logger.log({
        agent: "fixer",
        target: target.repo,
        issueKeys: group.issueKeys,
        step: "worktree_ready",
        outcome,
        durationMs: Math.round(performance.now() - started),
        ...(detail === undefined ? {} : { detail }),
      });
    const path = this.path(target, group.key);
    const branch = branchName(group);
    try {
      const checkout = await checkouts.ensure(target, group.issueKeys);
      await git(["worktree", "prune"], { cwd: checkout.path });
      if (existsSync(path) && (await this.isRegistered(checkout.path, path))) {
        log("reused", `${path} on ${branch}`);
        return { path, branch, reused: true };
      }
      rmSync(path, { recursive: true, force: true });
      mkdirSync(dirname(path), { recursive: true });
      if (startPoint !== undefined) await this.requireCommit(checkout.path, branch, startPoint);
      await git(["worktree", "add", "--no-track", "-B", branch, path, startPoint ?? `origin/${target.branch}`], { cwd: checkout.path });
      log("created", startPoint === undefined ? `${path} on ${branch} from origin/${target.branch} at ${checkout.head.slice(0, 12)}` : `${path} on ${branch} rebuilt at ${startPoint.slice(0, 12)}`);
      return { path, branch, reused: false };
    } catch (error) {
      log("error", errorText(error));
      throw error;
    }
  }

  /**
   * A clean, detached checkout of the fork's default branch at `worktrees/<target>/_baseline`, for the night's
   * baseline test run. `remove(target, BASELINE_KEY)` deletes it; startup cleanup removes a leftover one.
   */
  async createBaseline(target: Target): Promise<{ path: string; sha: string }> {
    const { git, checkouts } = this.deps;
    const checkout = await checkouts.ensure(target, []);
    const path = this.path(target, BASELINE_KEY);
    await this.remove(target, BASELINE_KEY);
    mkdirSync(dirname(path), { recursive: true });
    await git(["worktree", "add", "--detach", path, `origin/${target.branch}`], { cwd: checkout.path });
    return { path, sha: checkout.head };
  }

  /**
   * Removes a group's worktree: `git worktree remove --force`, then `prune`. Never throws; if git
   * cannot do it the directory is deleted directly, and a failure is logged for the next startup
   * cleanup to retry. Returns true when a worktree directory existed.
   */
  async remove(target: Pick<Target, "repo">, key: string, issueKeys: string[] = []): Promise<boolean> {
    const { git, logger, checkouts } = this.deps;
    const started = performance.now();
    const path = this.path(target, key);
    const existed = existsSync(path);
    const problems: string[] = [];
    const clone = checkouts.exists(target.repo) ? checkouts.path(target.repo) : undefined;
    if (clone !== undefined) {
      if (existed) {
        try {
          await git(["worktree", "remove", "--force", path], { cwd: clone });
        } catch (error) {
          problems.push(errorText(error));
        }
      }
    }
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      problems.push(errorText(error));
    }
    if (clone !== undefined) {
      try {
        await git(["worktree", "prune"], { cwd: clone });
      } catch (error) {
        problems.push(errorText(error));
      }
    }
    const stillThere = existsSync(path);
    if (existed || problems.length > 0) {
      logger.log({
        agent: "fixer",
        target: target.repo,
        issueKeys,
        step: "worktree_removed",
        outcome: stillThere ? "error" : "ok",
        durationMs: Math.round(performance.now() - started),
        ...(problems.length === 0 ? {} : { detail: problems.join("; ") }),
      });
    }
    return existed;
  }

  /** Moves a group to a final state and deletes its worktree right away. */
  async finish(ledger: FileGroupLedger, target: Pick<Target, "repo">, key: string, to: GroupState, reason?: string): Promise<GroupRecord> {
    if (!FINAL_STATES.includes(to)) throw new Error(`${to} is not a final state`);
    const record = ledger.transition(key, to, reason);
    await this.remove(target, key, record.issueKeys);
    try {
      await this.deps.onFinal?.(record);
    } catch (error) {
      this.deps.logger.log({ agent: "fixer", target: target.repo, issueKeys: record.issueKeys, step: "playbook_update", outcome: "error", detail: errorText(error) });
    }
    return record;
  }

  /**
   * Startup cleanup: removes every worktree whose group is final or not in the ledger, and prunes
   * stale registrations in the clones. Worktrees of groups still queued, fixing or verifying stay.
   * Returns the removed paths.
   */
  async cleanupOrphans(ledger: Pick<FileGroupLedger, "get">, targets: readonly Target[]): Promise<string[]> {
    const { git, logger, worktreesDir } = this.deps;
    const removed: string[] = [];
    const bySlug = new Map(targets.map((t) => [targetSlug(t), t]));
    for (const [slug, target] of bySlug) {
      if (!this.deps.checkouts.exists(target.repo)) continue;
      try {
        await git(["worktree", "prune"], { cwd: this.deps.checkouts.path(target.repo) });
      } catch (error) {
        logger.log({ agent: "fixer", target: target.repo, step: "worktree_prune", outcome: "error", detail: `${slug}: ${errorText(error)}` });
      }
    }
    if (!existsSync(worktreesDir)) return removed;
    for (const slugEntry of readdirSync(worktreesDir, { withFileTypes: true })) {
      if (!slugEntry.isDirectory()) continue;
      const slugDir = join(worktreesDir, slugEntry.name);
      const target = bySlug.get(slugEntry.name);
      for (const keyEntry of readdirSync(slugDir, { withFileTypes: true })) {
        if (!keyEntry.isDirectory()) continue;
        const record = ledger.get(keyEntry.name);
        if (record !== undefined && !FINAL_STATES.includes(record.state)) continue;
        const path = join(slugDir, keyEntry.name);
        if (target === undefined) rmSync(path, { recursive: true, force: true });
        else await this.remove(target, keyEntry.name, record?.issueKeys ?? []);
        removed.push(path);
        logger.log({
          agent: "fixer",
          target: record?.target ?? slugEntry.name,
          issueKeys: record?.issueKeys ?? [],
          step: "worktree_cleanup",
          outcome: "removed",
          detail: `${path} (${record === undefined ? "group unknown" : `group ${record.state}`})`,
        });
      }
      if (readdirSync(slugDir).length === 0) rmdirSync(slugDir);
    }
    return removed;
  }

  /**
   * Makes sure `commit` is in the clone: the local group branch has it unless the clone was made anew, in which case it is
   * fetched from `origin/<branch>`. Throws `CommitNotFoundError` when it cannot be found either way.
   */
  private async requireCommit(clone: string, branch: string, commit: string): Promise<void> {
    const { git } = this.deps;
    const has = () =>
      git(["cat-file", "-e", `${commit}^{commit}`], { cwd: clone }).then(
        () => true,
        () => false,
      );
    if (await has()) return;
    try {
      await git(["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { cwd: clone });
    } catch (error) {
      // A flaky network is the caller's to wait out; a missing remote branch means the commit is simply gone.
      if (error instanceof GitError && isTransientNetworkText(error.stderr)) throw error;
      throw new CommitNotFoundError(commit, branch, errorText(error).slice(0, 300));
    }
    if (!(await has())) throw new CommitNotFoundError(commit, branch);
  }

  private async isRegistered(clone: string, path: string): Promise<boolean> {
    const listing = await this.deps.git(["worktree", "list", "--porcelain"], { cwd: clone });
    const want = canonical(path);
    return listing
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .some((line) => canonical(line.slice("worktree ".length)) === want);
  }
}
