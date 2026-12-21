import { existsSync, mkdirSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RunLogger } from "../log/run-logger.js";
import type { GroupRecord } from "./ledger.js";

const GIB = 1024 ** 3;

/** Free bytes on the disk that holds `path` (or its nearest existing parent). */
export function freeBytes(path: string): number {
  let dir = path;
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  const stats = statfsSync(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

/** Size in bytes of a directory tree (symlinks are not followed). A missing directory is 0. */
export function dirSize(path: string): number {
  if (!existsSync(path)) return 0;
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) total += dirSize(child);
    else if (entry.isFile()) total += statSync(child).size;
  }
  return total;
}

export type DiskDeps = {
  logger: RunLogger;
  /** Free bytes under a path. Tests inject a fake. */
  free?: (path: string) => number;
  minFreeBytes: number;
  workdirDir: string;
  worktreesDir: string;
  storeDir: string;
  storeMaxBytes: number;
};

export const gib = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GiB`;

/**
 * Disk-safety rules. The run stops cleanly when free space is under the floor: first it reclaims what it can
 * (the baseline worktree, then the shared dependency store, both cheap to rebuild), and only if the disk is
 * still short does `low` report true. The store is also emptied after a target when it outgrows its cap.
 */
export class DiskGuard {
  private readonly free: (path: string) => number;
  /** Free bytes at the last check that found the disk short. */
  lastFree = 0;

  constructor(private readonly deps: DiskDeps) {
    this.free = deps.free ?? freeBytes;
  }

  freeNow(): number {
    return this.free(this.deps.workdirDir);
  }

  /** True when the disk is still below the floor after reclaiming. */
  async low(step: string): Promise<boolean> {
    const { logger, minFreeBytes } = this.deps;
    let free = this.freeNow();
    if (free >= minFreeBytes) return false;
    this.reclaim();
    free = this.freeNow();
    this.lastFree = free;
    logger.log({
      agent: "shift",
      target: "-",
      step: "disk_check",
      outcome: free >= minFreeBytes ? "reclaimed" : "low",
      detail: `before ${step}: ${gib(free)} free, floor ${gib(minFreeBytes)}`,
    });
    return free < minFreeBytes;
  }

  /** Deletes the baseline worktrees and the shared dependency store. Returns what was removed. */
  reclaim(): string[] {
    const { worktreesDir, storeDir } = this.deps;
    const removed: string[] = [];
    if (existsSync(worktreesDir)) {
      for (const slug of readdirSync(worktreesDir, { withFileTypes: true })) {
        const baseline = join(worktreesDir, slug.name, "_baseline");
        if (slug.isDirectory() && existsSync(baseline)) {
          rmSync(baseline, { recursive: true, force: true });
          removed.push(baseline);
        }
      }
    }
    if (existsSync(storeDir)) {
      rmSync(storeDir, { recursive: true, force: true });
      removed.push(storeDir);
    }
    return removed;
  }

  /** Empties the store when it is bigger than its cap. Returns true when it did. */
  pruneStore(): boolean {
    const { storeDir, storeMaxBytes, logger } = this.deps;
    const size = dirSize(storeDir);
    if (size <= storeMaxBytes) return false;
    rmSync(storeDir, { recursive: true, force: true });
    logger.log({ agent: "shift", target: "-", step: "store_prune", outcome: "ok", detail: `dependency store was ${gib(size)}, over its cap of ${gib(storeMaxBytes)}; deleted` });
    return true;
  }

  /** Writes `runs/<date>-stop-report.md` and returns its path. */
  writeReport(runsDir: string, date: string, step: string, open: readonly GroupRecord[]): string {
    const { workdirDir, worktreesDir, storeDir, minFreeBytes } = this.deps;
    const lines = [
      `# night-crew stopped: low disk space (${date})`,
      "",
      `The run stopped before ${step} because only ${gib(this.lastFree || this.freeNow())} is free (the floor is ${gib(minFreeBytes)}).`,
      "",
      "## Disk use",
      "",
      `- clones (${workdirDir}): ${gib(dirSize(workdirDir) - dirSize(storeDir))}`,
      `- worktrees (${worktreesDir}): ${gib(dirSize(worktreesDir))}`,
      `- dependency store (${storeDir}): ${gib(dirSize(storeDir))}`,
      "",
      "## Groups not finished",
      "",
      ...(open.length === 0 ? ["none"] : open.map((g) => `- ${g.key} (${g.target}, ${g.state}${g.pr === undefined ? "" : `, ${g.pr.url}`})`)),
      "",
      "Nothing was lost: every group resumes from its last saved step. Free some space and run the shift again.",
      "",
    ];
    const path = join(runsDir, `${date}-stop-report.md`);
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(path, lines.join("\n"));
    return path;
  }
}
