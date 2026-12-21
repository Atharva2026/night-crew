# Phase 1 plan: a real Fixer

Goal: replace the stub Fixer with one that fixes each queued group in an isolated git worktree, using Tirion as a supervised Omega worker, and stops at state `verifying` (the Verifier is phase 2). No PRs yet. Nothing here ever touches an upstream repo; only forks.

Built in three short sessions. Each ends with lint, build and `test:coverage` green (coverage above 80%), one Conventional Commit per logical step, nothing pushed.

## Session 1: checkouts and worktrees (items 1, 2)

- `src/git/runner.ts`: `GitRunner` (argv in, stdout out, throws `GitError`); the real one wraps `execFile`, tests inject a fake.
- `src/git/checkouts.ts`: one clone per target at `workdir/<owner>__<repo>` (`--single-branch --filter=blob:none --no-checkout`, from the fork URL). Before each group: `git fetch` the branch, then reset the local branch to `origin/<branch>`. Refuses a target whose fork equals its upstream.
- `src/git/worktrees.ts`: one worktree per group at `worktrees/<target>/<key>` on branch `night-crew/<rule-short>/<file-slug>-<short-key>`, created from `origin/<branch>`. `finish()` moves a group to a final state and removes its worktree (`git worktree remove --force`, then `prune`). `cleanupOrphans()` runs at shift start and removes any worktree whose group is final or not in the ledger.
- Config: `WORKDIR_DIR` (default `workdir`) and `WORKTREES_DIR` (default `worktrees`), relative to the repo like `STATE_DIR`; `/workdir/` is gitignored.

## Session 2: the worker (items 3, 4, 5, 8)

- `src/worker/profile.ts`: Omega cookbook recipe 52. `createShellSubagentProfile` + `SubagentSupervisor` with `FileSubagentSessionStore` under `state/subagents`, `LocalSandbox` rooted at the worktree, `inheritEnv: false`, passing only `PATH` and `HOME`. `CLI_WORKER` picks `tirion` or `claude-code`. Command: `tirion --cd <worktree> --mode build --access workspace --prompt-permission-mode allow-and-record --prompt <task> -o <worktree>/../<key>.answer.md`. 15 minute timeout per attempt (configurable); runaways are cancelled.
- `src/worker/task.ts`: builds the prompt (repo, rule key and name, each issue with file, line range and message, the "smallest correct change" rules, trimmed AGENTS.md / CONTRIBUTING.md) and asks for a final `RESULT: fixed | could_not_fix — <reason>` line.
- `src/agents/fixer.ts`: after the worker returns, parse `RESULT`, read `git diff --numstat`, enforce the caps (40 lines, 3 files, only files that hold the group's issues). Within caps: commit `fix(sonar): resolve <rule> in <file>` (no trailers; committed as the globally configured git identity, and the Fixer fails with `step=identity_missing` if `user.name` or `user.email` is empty), move to `verifying`, store branch, sha, diff stats and the explanation in the ledger. Otherwise `rejected` or `gave_up` with the reason, and the worktree goes.
- Every step writes the human line and the JSONL line (agent, target, issue keys, step, outcome, duration, plus tokens and cost parsed from Tirion's `tirion: completed ...` stderr line).

## Session 3: resilience, fallback, CLI (items 6, 7, 9, 10, 11)

- Failure classes: transient (`provider stream failed`, `Claude Code stopped before it answered`, rate or usage limit text) versus permanent. Transient failures are not counted against the group: log `waiting_for_model`, back off 1, 5, 15, then every 30 minutes (configurable), retry the same step. The wait state is persisted, so a restart resumes it without a human.
- Checkpoints per group (`worktree_ready`, `tirion_done`, `committed`) in the ledger. After a kill the Fixer resumes at the last saved step and never re-runs Tirion for a group at `committed` or a final state (tested).
- Worker profiles from `workers.json` or `.env`: primary Tirion on the Claude subscription; fallback Tirion with `--build-provider-profile ollama --build-base-model gemma4:12b --no-memory-auto-save --timeout 1800`. Two transient failures in a row switch to the fallback (`switched_to_fallback`), but only if `GET /api/tags` on Ollama answers. While on the fallback, probe the primary every 30 minutes with a tiny prompt and switch back when it answers. The ledger and JSONL record which worker and model made each fix. Caps and checks stay identical.
- `npm run fix-one -- --target <repo> [--limit 1]`: Scout, Triage and the Fixer for at most N groups of one target, then stop (one pass, default limit 1, each run its own pass).
- Tests use fakes throughout (fake git runner, fake subagent command that prints a canned answer), with coverage above 80% and a clean SonarQube gate.

## Decisions

- Directories are relative to the repo root (like `state/`), and configurable, so tests and a dev machine need no root access.
- The local clone is `--no-checkout`: worktrees hold the files, so one clone never carries a second working copy.
- A worktree is disposable; the ledger and the branch are the record. Anything in a worktree that matters is committed before the group leaves `fixing`.
