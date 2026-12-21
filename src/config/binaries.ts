import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

/** The only directories a child process may search: fixed and not writable by the user. */
export const SYSTEM_PATH_DIRS: readonly string[] = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
export const SYSTEM_PATH: string = SYSTEM_PATH_DIRS.join(delimiter);

/** Where `git` may live, in the order they are tried (after an explicit GIT_BIN). */
export const GIT_LOCATIONS: readonly string[] = ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"];

export type IsExecutable = (path: string) => boolean;

export function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Absolute path of the git binary: `configured` (GIT_BIN) first, then the fixed locations. Throws when none exists. */
export function resolveGitBinary(configured?: string, locations: readonly string[] = GIT_LOCATIONS, check: IsExecutable = isExecutableFile): string {
  if (configured !== undefined) {
    if (!isAbsolute(configured)) throw new Error(`GIT_BIN must be an absolute path (got "${configured}")`);
    if (!check(configured)) throw new Error(`GIT_BIN "${configured}" is not an executable file`);
    return configured;
  }
  const found = locations.find((location) => check(location));
  if (found === undefined) throw new Error(`git not found: set GIT_BIN or install it at one of ${locations.join(", ")}`);
  return found;
}

/** Fixed places a user-installed command line tool (tirion, claude) may live. */
export function toolLocations(home: string = homedir()): string[] {
  return [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin", ...SYSTEM_PATH_DIRS];
}

/**
 * Absolute path of a worker command. An absolute `command` is used as is. A bare name is looked up in
 * the `configured` override (for example TIRION_BIN), then in the fixed tool locations; the inherited PATH
 * is never searched. Throws when it cannot be found.
 */
export function resolveToolBinary(
  command: string,
  configured?: string,
  locations: readonly string[] = toolLocations(),
  check: IsExecutable = isExecutableFile,
): string {
  if (isAbsolute(command)) return command;
  if (configured !== undefined) {
    if (!isAbsolute(configured) || !check(configured)) throw new Error(`the configured path for "${command}" is not an absolute executable file: ${configured}`);
    return configured;
  }
  for (const dir of locations) {
    const candidate = join(dir, command);
    if (check(candidate)) return candidate;
  }
  throw new Error(`"${command}" not found in ${locations.join(", ")}; set its *_BIN path or give an absolute command in workers.json`);
}

/** A PATH of only the given tools' directories plus the fixed system directories, without duplicates. */
export function fixedPath(...binaries: string[]): string {
  const dirs = [...binaries.map((binary) => dirname(binary)), ...SYSTEM_PATH_DIRS];
  return [...new Set(dirs)].join(delimiter);
}
