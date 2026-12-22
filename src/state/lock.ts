import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "./json-file.js";

/** What `state/shift.lock` holds: the process running the shift, when it started and the night it works on (YYYY-MM-DD). */
export type ShiftLock = { pid: number; startedAt: string; date: string };

/** `process.kill` for signal 0, which checks a pid without signalling it. Tests inject a fake. */
export type KillFn = (pid: number, signal: 0) => unknown;

const realKill: KillFn = (pid, signal) => process.kill(pid, signal);

export const lockPath = (stateDir: string): string => join(stateDir, "shift.lock");

/** True when the pid exists: EPERM means it exists but belongs to someone else; ESRCH (or anything else) means it is gone. */
export function pidAlive(pid: number, kill: KillFn = realKill): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The lock, or undefined when the file is missing, unreadable or not a lock. A bad lock file is never fatal. */
export function readShiftLock(stateDir: string): ShiftLock | undefined {
  const path = lockPath(stateDir);
  if (!existsSync(path)) return undefined;
  try {
    const doc = JSON.parse(readFileSync(path, "utf8")) as Partial<ShiftLock> | null;
    if (doc === null || !Number.isInteger(doc.pid) || typeof doc.startedAt !== "string" || typeof doc.date !== "string") return undefined;
    return { pid: doc.pid as number, startedAt: doc.startedAt, date: doc.date };
  } catch {
    return undefined;
  }
}

export type LockOptions = { pid?: number; now?: () => Date; kill?: KillFn };

/**
 * Writes the lock atomically. A stale lock (its pid is gone) or one of this very process is overwritten. A lock of
 * another live process is left alone and the call returns false: that process owns the night.
 */
export function writeShiftLock(stateDir: string, date: string, options: LockOptions = {}): boolean {
  const pid = options.pid ?? process.pid;
  const existing = readShiftLock(stateDir);
  if (existing !== undefined && existing.pid !== pid && pidAlive(existing.pid, options.kill)) return false;
  writeJsonAtomic(lockPath(stateDir), { pid, startedAt: (options.now ?? (() => new Date()))().toISOString(), date } satisfies ShiftLock);
  return true;
}

/** Removes the lock when this process wrote it. Idempotent: a missing lock, or another process's, is left as it is. */
export function removeShiftLock(stateDir: string, pid: number = process.pid): void {
  const existing = readShiftLock(stateDir);
  if (existing?.pid === pid) rmSync(lockPath(stateDir), { force: true });
}

/** A shift is running when its lock exists, its pid is alive and it works on the night `date`. */
export function shiftIsRunning(stateDir: string, date: string, kill?: KillFn): boolean {
  const lock = readShiftLock(stateDir);
  return lock !== undefined && lock.date === date && pidAlive(lock.pid, kill);
}
