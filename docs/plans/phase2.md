# Phase 2 plan: a strict Verifier

Goal: a Verifier that does not trust the Fixer. It takes groups left in `verifying` (committed in their worktree), re-runs everything itself, publishes a normal (non-draft) PR on the fork, because SonarQube Cloud does not analyse drafts, and waits for the SonarQube Cloud PR analysis before accepting it. Nothing here merges anything, and nothing touches an upstream repo: every `gh` call carries `--repo <fork>` and the Verifier refuses a target whose fork equals its upstream or whose `origin` is not the fork.

Each session ends with lint, build and `test:coverage` green (coverage above 80%), one Conventional Commit per logical step, nothing pushed.

## Pieces

- `src/verify/diff-check.ts`: the Verifier's own diff re-check against `origin/<branch>`: at most `maxLinesPerGroup` lines and `maxFilesPerGroup` files, only files that hold the group's issues, no lockfiles, no config files, nothing under `.github/` or `scripts/`, one commit, Conventional Commit subject, no attribution trailers, author and committer equal the configured git identity. `src/verify/signatures.ts` compares the exported / declared signatures of each TS/JS file before and after (a small scanner over the whole file, so multi-line signatures count) and rejects any difference; anything it cannot parse is rejected.
- `src/verify/commands.ts`: `CommandRunner` (real: `/bin/sh -c` with a fixed PATH of the resolved package manager, node and system directories; per-command timeout, default 20 minutes `VERIFY_TIMEOUT_MINUTES`; a process group is killed on timeout). Installs share one store under `workdir/store` (`npm_config_cache`, `npm_config_store_dir`, `COREPACK_HOME`). `src/verify/tests.ts` parses failing test ids and counts from vitest / jest / TAP output.
- `src/verify/baseline.ts`: once per night per target, installs and runs test and lint on a clean detached checkout of `origin/<branch>` (`worktrees/<target>/_baseline`, removed afterwards), and caches the failing test ids and lint lines in `state/baseline.json`. A group fails only on tests that fail with the fix and not in the baseline.
- `src/github/gh.ts`: `GhRunner` (absolute `gh`, fixed PATH, no prompts) and `GithubClient`: find the PR for a branch, create the `night-shift` label if missing, open a normal PR (title = commit subject), edit the body, `gh pr ready`, close with a comment. The remote branch is pushed and deleted with git.
- `src/sonar/pr.ts`: `SonarPrClient`: `qualitygates/project_status`, `issues/search` and `project_pull_requests/list` for one pull request.
- `src/agents/verifier.ts`: the agent, plus `src/agents/verifier-stub.ts` for `--dry-run`.
- `src/state/disk.ts`: disk free check (default floor 4 GiB, `MIN_FREE_DISK_GIB`), reclaim (`_baseline` worktree, then the shared store) and a stop report.

## Flow per group

1. Diff re-check, then install (retry once; a second failure is infrastructure: the group is `skipped` with the reason, never a Fixer failure), test, lint, compared with the baseline.
2. Push the branch (checks `git ls-remote` first), look up an existing PR for the branch, else open a normal (non-draft) one with the label. A PR found again that is still a draft (older code) is marked ready first.
3. Poll Sonar for the PR analysis of the pushed commit (up to `SONAR_ANALYSIS_TIMEOUT_MINUTES`, 20, backing off 30 s, 1, 2, 3, then 5 minutes). No analysis in time: the PR is left open, group `skipped` with `sonar_analysis_timeout`. Otherwise: the original issue keys are no longer open, the PR quality gate is OK, and the PR has no new issues.
4. Any failed check goes back to the Fixer with the exact reason (test output, new rule keys and messages, or the diff violation), in the same worktree, resuming the worker session (`--session-id nc-<key>-primary --resume-existing`); the result is amended into the one commit and force-pushed. At most 2 retries per group, then `gave_up` with the full reason, the PR is closed with a comment holding the reason, and the remote branch is deleted.
5. Success: final PR body (issue links, the RESULT line and answer, test and lint results, gate, worker and model), `gh pr ready`, label kept, `pr_open`, PR url recorded, worktree removed.

## Checkpoints and idempotency

`GroupRecord.verify` holds the progress of the current commit (`diff_ok`, `install_ok`, `tests`, `lint`, `pushed`, `pr`, `sonar`, `body`, `ready`). A new commit resets it. `verifyRetries` and the retry reason are written in one ledger update, so an attempt is never counted twice. A restart skips finished steps, finds an existing PR before creating one, and compares `ls-remote` before pushing. Abandoning is also staged (`abandon.closed`, `abandon.deleted`).

Network errors to GitHub or SonarQube back off 1, 5, 15 minutes (then 15 again, at most `NETWORK_MAX_WAITS`, default 12, in a row) and retry the same step without consuming a retry; running out of waits skips the group as `network_unavailable`.

## Wiring

- Workflow: `... fix -> verify -> final`. `--no-verify` leaves groups in `verifying` (no verify step). `--dry-run` uses the stubs for both agents and opens nothing. `fix-one` runs Scout, Triage, the Fixer and the Verifier for at most N groups.
- Disk: below 4 GiB free the Fixer and the Verifier stop before the next group, reclaim what they can, write `runs/<date>-stop-report.md` and the shift ends cleanly (exit code 0).
- Config: `GH_BIN`, `VERIFY_TIMEOUT_MINUTES`, `SONAR_ANALYSIS_TIMEOUT_MINUTES`, `NETWORK_BACKOFF_MINUTES`, `NETWORK_MAX_WAITS`, `MIN_FREE_DISK_GIB`, `STORE_DIR`, `STORE_MAX_GIB`, mirrored in `.env.example` and the README.

## Tests

Fakes for git, gh, Sonar HTTP, the worker, the command runner, the disk and the clock. A kill/restart test per step (a crash after the effect and before its checkpoint, then a second Verifier on the same state): nothing is pushed twice, no second PR, no attempt counted twice, finished commands do not run again.

## Decisions and assumptions

- The baseline is computed lazily by the first Verifier call of a night for a target, on its own clean checkout, so it is unaffected by any fix.
- Cheap checks (diff) run before the expensive ones (install, test, lint).
- Lint is compared with the baseline by diagnostic lines (positions stripped): only new problems fail a group.
- Group state `skipped` becomes reachable from `verifying`.
