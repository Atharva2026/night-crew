# Phase 5 plan: judges' demo mode

Goal: `npm run demo` lets a judge with no tokens and no accounts watch the real crew fix 6 known Sonar issues in a tiny bundled repo, pull the plug, and see it resume. Fresh clone, `npm ci`, offline, macOS and Linux, about 5 seconds of work plus the pauses. Nothing here pushes night-crew, touches GitHub, SonarQube or the network, or reads or writes the main `state/`, `runs/`, `workdir/` or `worktrees/`.

## Pieces

- `demo/fixture-repo/`: plain JavaScript, 3 source files (`parse.js`, `cart.js`, `format.js`), no dependencies. Tests run with `node --test`, lint stand-in is `node tools/lint.js` (syntax check, no `debugger`, no trailing spaces). Six issues on rules from `rules.json`: S1751, S1848, S3403 (x2), S7773 (x2). Stored as plain files.
- `demo/sonar-issues.json`: a recorded `/api/issues/search` response in the shape the real `SonarClient` reads. `demo/README.md` says it is recorded, not live.
- `demo/patches/<issue>.patch` and one `<issue>.retry.patch`: the recorded fixes. The first patch of AZ-demo-0003 is deliberately wrong (it breaks `describeStock`'s test); the retry patch is right.
- `src/demo/*`:
  - `layout.ts`: every path lives under `<cwd>/.demo/`; `assertConfined` refuses anything else.
  - `setup.ts`: copies the fixture into `.demo/seed`, makes a bare local fork as `origin`, pushes `main`; a `ready` marker makes setup resumable; `resetDemo` deletes `.demo/` only.
  - `recorded.ts`: a `fetch` that answers only `/api/issues/search` from the recorded file (the real `SonarClient` parses it); an offline `fetch` that throws; the recorded-patch worker, which `git apply`s the patch in the group's worktree and answers `RESULT: fixed`.
  - `verifier.ts`: `LocalVerifier`, same ledger progress and retry protocol as the real Verifier: real diff caps and signature check (`gitDiffProblems`, now shared with the real Verifier), `node --test`, the lint stand-in, a push to the bare fork, a local PR record (`.demo/state/pull-requests.json`, one per branch). A failed check goes back to the real `Fixer.retry` with the reason.
  - `run.ts`: wires the real Scout (via `SonarClient`), Triage, ledger, `WorktreeManager`, `Fixer` and `Reporter` (`demo-report.md`), prints the step lines and the summary, installs the SIGINT/SIGTERM handler.
  - `steps.ts`, `narrator.ts`, `pull-requests.ts`, `cli.ts`: resume point from ledger checkpoints, step lines with the pause, the PR store, `--live` and `--pause-ms` parsing.
- Small seams in existing code: `Fixer` takes an optional `afterStep` hook (called after each saved checkpoint); `writeReport` takes an optional file `stem`; the diff check of the Verifier moved to `gitDiffProblems` in `verify/diff-check.ts`.
- `package.json`: `demo` and `demo:reset`; `.gitignore` and eslint ignore `.demo/`; eslint ignores the fixture.

## Honesty rules

- Default fixes say `fix: recorded patch (offline demo, no model)` on every FIX line; the ledger names the worker `demo` with model `none (recorded patch)`.
- `--live` uses `createSupervisedRunner` and `resolveWorkers` exactly as the night shift does, runs the Fixer's preflight first, and stops with a message if no worker answers (no model was asked to do anything).

## Resume

A rerun reads the ledger: the first non-final group and the step after its last saved checkpoint give `RESUMED at issue N step M, skipped K completed issues`. Finished steps are not repeated (checkpoints `worktree_ready`, `tirion_done`, `committed`; verify progress `diffOk`, `tests`, `lint`, `pushed`; `pr`). The push uses `--force-with-lease` only when a retry replaced the commit, and a PR record is made once per branch, so a kill at any step leaves no duplicate branches, commits or PRs.

## Tests (`test/demo.test.ts`, pause 0, temp dirs)

End to end, reject -> retry -> pass, a finished run is a no-op, kill after step lines 1..38 with resume and no duplicates, resume step text, setup killed half way, isolation from `state/` `runs/` `workdir/` `worktrees/` and `fetch`, reset, `--live` preflight failure and success with a fake worker, CLI wiring, and the small pieces.
