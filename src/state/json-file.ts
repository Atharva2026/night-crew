import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Writes JSON to a temp file and renames it, so a kill mid-write leaves the previous file whole. */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

export type ReadResult<T> = { value: T; recovered: boolean };

/**
 * Reads JSON, or returns the fallback when the file is missing. A corrupt file is moved to
 * `<path>.corrupt-<ms>` and the fallback is returned with `recovered: true`.
 */
export function readJsonOr<T>(path: string, fallback: () => T, now: () => number = Date.now): ReadResult<T> {
  if (!existsSync(path)) return { value: fallback(), recovered: false };
  try {
    return { value: JSON.parse(readFileSync(path, "utf8")) as T, recovered: false };
  } catch {
    renameSync(path, `${path}.corrupt-${now()}`);
    return { value: fallback(), recovered: true };
  }
}
