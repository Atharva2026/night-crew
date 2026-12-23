import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Target } from "../config/targets.js";

/** The fork and the upstream of the bundled fixture. Both are made up: nothing here exists on GitHub. */
export const DEMO_TARGET: Target = {
  priority: 1,
  repo: "demo-crew/fixture-repo",
  upstream: "demo-upstream/fixture-repo",
  sonarProjectKey: "demo_fixture-repo",
  branch: "main",
  install: "true",
  test: "node --test",
  lint: "node tools/lint.js",
};

/** The 6 recorded issues, in the order Triage queues them. */
export const DEMO_ISSUE_COUNT = 6;

/** The repository root: two levels above `src/demo` (and above `dist/demo`). */
export function defaultRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/** Every path the demo reads or writes. All writes are under `dir` (`.demo/`). */
export type DemoLayout = {
  /** The repo root that holds `demo/` (with its own `rules.json`) and `package.json`. Read only. */
  root: string;
  /** The demo's work dir, `<cwd>/.demo`. The only place the demo writes. */
  dir: string;
  fixtureDir: string;
  patchesDir: string;
  issuesFile: string;
  rulesFile: string;
  /** The seed repository the fixture is copied into; its `origin` is the bare fork. */
  seedDir: string;
  /** The bare local "fork" (`origin` of every clone). */
  forkDir: string;
  stateDir: string;
  runsDir: string;
  workdirDir: string;
  worktreesDir: string;
  /** Written last by the setup: a `.demo/` without it is a half-made one and is built again. */
  readyFile: string;
  /** Recorded pull requests (no GitHub). */
  prFile: string;
  /** The demo's own small state (the date it started on). */
  metaFile: string;
};

export function demoLayout(options: { root?: string; cwd?: string } = {}): DemoLayout {
  const root = options.root ?? defaultRoot();
  const dir = resolve(options.cwd ?? process.cwd(), ".demo");
  return {
    root,
    dir,
    fixtureDir: join(root, "demo", "fixture-repo"),
    patchesDir: join(root, "demo", "patches"),
    issuesFile: join(root, "demo", "sonar-issues.json"),
    rulesFile: join(root, "demo", "rules.json"),
    seedDir: join(dir, "seed"),
    forkDir: join(dir, "fork", `${DEMO_TARGET.repo}.git`),
    stateDir: join(dir, "state"),
    runsDir: join(dir, "runs"),
    workdirDir: join(dir, "workdir"),
    worktreesDir: join(dir, "worktrees"),
    readyFile: join(dir, "ready"),
    prFile: join(dir, "state", "pull-requests.json"),
    metaFile: join(dir, "state", "demo.json"),
  };
}

/** True when `path` is `dir` or below it. */
export function isInside(dir: string, path: string): boolean {
  const rel = relative(resolve(dir), resolve(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The paths the demo writes (everything but the read-only inputs). */
export function writablePaths(layout: DemoLayout): string[] {
  return [layout.seedDir, layout.forkDir, layout.stateDir, layout.runsDir, layout.workdirDir, layout.worktreesDir, layout.readyFile, layout.prFile, layout.metaFile];
}

/** Throws unless every path the demo writes is inside `.demo/`, so a bad option can never reach `state/`, `runs/`, `workdir/` or `worktrees/`. */
export function assertConfined(layout: DemoLayout): void {
  if (basename(layout.dir) !== ".demo") throw new Error(`the demo directory must be named .demo (got ${layout.dir})`);
  for (const path of writablePaths(layout)) {
    if (!isInside(layout.dir, path) || resolve(path) === resolve(layout.dir)) throw new Error(`demo path ${path} is outside ${layout.dir}`);
  }
}
