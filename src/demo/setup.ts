import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { GitRunner } from "../git/runner.js";
import { writeJsonAtomic } from "../state/json-file.js";
import { DEMO_TARGET, assertConfined, type DemoLayout } from "./layout.js";

export type DemoMeta = { /** The day the demo started, YYYY-MM-DD. Names the report's night. */ date: string };

export const SEED_COMMIT_MESSAGE = "chore: initial commit of the demo fixture";

/**
 * Makes `.demo/` ready: a copy of the bundled fixture as a git repo with a bare local "fork" as its origin, pushed to
 * `main`. Everything is local files; nothing is fetched. A `.demo/` that is already ready is left alone (a resume), a
 * half-made one (killed during setup, no `ready` marker) is removed and made again. Returns true when it was made now.
 */
export async function prepareDemo(layout: DemoLayout, git: GitRunner, today: string): Promise<boolean> {
  assertConfined(layout);
  if (existsSync(layout.readyFile)) return false;
  rmSync(layout.dir, { recursive: true, force: true });
  mkdirSync(layout.seedDir, { recursive: true });
  mkdirSync(layout.forkDir, { recursive: true });
  cpSync(layout.fixtureDir, layout.seedDir, { recursive: true });
  await git(["init", "--bare", "--initial-branch", DEMO_TARGET.branch, layout.forkDir]);
  await git(["init", "--initial-branch", DEMO_TARGET.branch], { cwd: layout.seedDir });
  await git(["add", "-A"], { cwd: layout.seedDir });
  await git(["commit", "--no-verify", "--no-gpg-sign", "-m", SEED_COMMIT_MESSAGE], { cwd: layout.seedDir });
  await git(["remote", "add", "origin", layout.forkDir], { cwd: layout.seedDir });
  await git(["push", "origin", DEMO_TARGET.branch], { cwd: layout.seedDir });
  const meta: DemoMeta = { date: today };
  writeJsonAtomic(layout.metaFile, meta);
  writeFileSync(layout.readyFile, `${today}\n`);
  return true;
}

/** `npm run demo:reset`: deletes `.demo/` and nothing else. Returns true when there was one. */
export function resetDemo(layout: DemoLayout): boolean {
  assertConfined(layout);
  const existed = existsSync(layout.dir);
  rmSync(layout.dir, { recursive: true, force: true });
  return existed;
}
