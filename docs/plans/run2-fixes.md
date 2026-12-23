# Run #2 fixes plan

Defects Run #2 showed. Nothing changes in the breaker or the night code, and `targets.json` stays as it is.

## 1. Lint that checks nothing must not count as ok

Cause: mathjs lints with ESLint 8 and an eslintrc file. ESLint walked up to night-crew's own flat config, which ignores `worktrees/`, and exited 2 ("all of the files matching the glob pattern are ignored") on the baseline and on every fix. The Verifier logged `ok, 0 new problems`.

- a. A target's lint uses only the target's own config. When the worktree has no `eslint.config.{js,mjs,cjs,ts,mts,cts}`, the lint command runs with `ESLINT_USE_FLAT_CONFIG=false`. With one, nothing changes.
- b. New lint outcome `not_checked`. It applies when the baseline lint itself could not run: exit 2 or higher and no identifiable problem lines. It never fails the group, but the log line, the PR body and both reports (Markdown and HTML) say "lint not checked" and give the reason (the first line of ESLint's message, or the exit code).
- Old logs: the report reads a historic `lint outcome=ok` record whose detail is `exit N, 0 new problem(s)` with N of 2 or more as not checked, without rewriting the log.

## 2. A worker's prose is not a lost model

`classifyOutcome` (src/worker/answer.ts) decides transient or permanent from the worker's own error output (stderr, which also carries the process result). Network error codes (`ENOTFOUND`, `ECONNRESET`, 429, 5xx, ...) in an answer or stdout are ignored, so `npx mocha` failing with `ENOTFOUND registry.npmjs.org` in a report is not a lost connection. Provider messages (`provider stream failed`, quota exhausted, `connection reset` in stderr) are still recognised, and so is a clean exit whose entire short answer is a provider error ("Claude Code stopped before it answered").

## 3. Triage skips files the diff check cannot verify

Triage rejects an issue whose file is not a TypeScript or JavaScript file, using `isScriptFile`, the same test `checkDiff` uses. The rejection is logged as skipped with the reason "signatures cannot be verified: not a TypeScript or JavaScript file".

## Tests

Each point is tested with the real texts from the run: the `ENOTFOUND registry.npmjs.org` mocha answer, the ESLint "all of the files matching the glob pattern ... are ignored" message, and the `exit 2, 0 new problem(s)` log line.
