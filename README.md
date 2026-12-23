# night-crew

**An agent team that pays down tech debt while you sleep.** Every night it reads your open SonarQube Cloud issues, keeps the safe ones, hands each to [Tirion](https://github.com/tirioncode/tirion) to fix, and opens a pull request that counts only when your tests and SonarQube pass it. It runs on [Omega](https://github.com/future-agi/omega), so a crash at 3 AM costs one step, not the night. In the morning you get a report that starts with what went wrong.

Nothing is ever merged automatically, and nothing touches the original projects: every PR stays on a fork until a person approves it.

## Three real runs

All on forks of open source projects, more than 23 hours and 229 pull requests in total. A PR counts only when the project's tests and the SonarQube gate passed.

| | Run #1 | Run #2 | Run #3 |
| --- | --- | --- | --- |
| When (2026, IST) | 22 Dec, 06:22 to 15:22 | 22 to 23 Dec, 20:07 to 03:44 | 23 Dec, 08:52 to 15:52 |
| Projects | fabric.js, transform | mathjs, tabulator, openlayers | openlayers, cytoscape.js, formulajs |
| Length | 9 h | 7 h 36 min | 7 h |
| Starts | several, we fixed bugs on the way | **1** | **1** |
| PRs that passed | 42 | **102** | **85** |
| Bad fixes found in our own review | not reviewed as a whole | 11 of 102 | **1 of 85** |
| Read it yourself | [notes](docs/runs/2026-12-22-run1-notes.md), [report](runs/2026-12-22-report.md) | [notes](docs/runs/2026-12-23-run2-notes.md), [report](runs/2026-12-23-report.md), [log](runs/2026-12-23.log) | [notes](docs/runs/2026-12-23-run3-notes.md), [report](runs/2026-12-24-report.md), [log](runs/2026-12-24.log) |

- **It looks after itself.** In Run #2 it waited out a network drop, a SonarQube timeout and a model usage limit, then stopped cleanly when the disk ran low. Run #1 holds the real pull-the-plug test: `kill -9` in the middle of a job, then a restart that continued with the same PR.
- **It learns.** A green gate is not a good fix: our [review of Run #2](docs/runs/2026-12-23-pr-review.md) found 11 PRs that passed everything and still should not be merged. That review became a new check and a shorter rule list. In Run #3 the check sent fixes back 29 times, and the [next review](docs/runs/2026-12-23-run3-review.md) found 1 bad fix instead of 11. The hole it slipped through is closed too.
- **What we do not claim:** no maintainer has reviewed these PRs. In mathjs, lint did not really run during the night and was checked afterwards. Run #3 finished its work after 5 h 30 min and spent the rest waiting for new issues. It carries the label 2026-12-24 because Run #2 already had 2026-12-23.

The HTML reports ([Run #2](runs/2026-12-23-report.html), [Run #3](runs/2026-12-24-report.html), download to open) also show how the agents worked together and let you save the log as Text, JSON, JSONL, CSV or Parquet.

## Try it in one minute

No accounts, tokens or network needed after the install:

```bash
npm ci
npm run demo      # press Ctrl+C in the middle of a step
npm run demo      # RESUMED at issue N step M: nothing finished is done again
```

The demo runs the real pipeline on a small bundled repo with recorded issues and patches. `npm run demo -- --live` uses the real Tirion worker. Details: [Demo mode](#demo-mode).

## How Tirion, SonarQube and Omega work together

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/how-it-works-dark.svg">
  <img src="docs/images/how-it-works-light.svg" alt="Scout reads the open SonarQube issues, Triage keeps the safe ones, Tirion writes each fix, and the Verifier runs your tests, lint and the SonarQube gate. A failed check goes back to Tirion with the exact reason. Omega runs every step." width="100%">
</picture>

- **Tirion writes every fix.** The crew never edits code itself. Tirion also wrote most of this project.
- **SonarQube decides.** It supplies the work and then judges it: the original issue must be gone, the gate must pass and no new issue may appear.
- **Omega keeps the night going.** Each step is checkpointed, finished tool steps replay from a journal, Tirion runs as a supervised subagent in a sandbox, and a playbook in Omega's memory carries each rule's results and the reasons for past rejections into the next night.

## The agents

| Agent | Job | Model needed |
| --- | --- | --- |
| Guidelines | Checks whether the target has `AGENTS.md` / `CONTRIBUTING.md` on its branch. | no |
| Scout | Calls `api/issues/search` on SonarQube Cloud (public projects, `SONAR_TOKEN` optional) and normalizes the open issues. | no |
| Triage | Keeps issues whose rule is in `rules.json`'s allowlist, drops `.github/`, `scripts/`, lockfiles, rule S4036 and any file that is not TypeScript or JavaScript (the diff check cannot verify its signatures; logged as `triage_skipped`), groups by file and rule, caps a group at 40 changed lines and 3 files, and queues each group in the ledger under an idempotency key. | no |
| Fixer | Fixes each queued group in its own worktree with the worker and commits it (phase 1). In `--dry-run` it is a stub that logs what it would do. | yes (the worker) |
| Verifier | Does not trust the Fixer: re-checks the diff, runs install, test and lint itself against the night's baseline, opens a PR on the fork, waits for the SonarQube Cloud PR analysis and checks the verdict (phase 2). | no |

There is no model API key. Every phase 0 step is deterministic code. A step that needs a model later runs as a supervised command subagent (`tirion --prompt` or Claude Code's `claude -p`) built with Omega's `createShellSubagentProfile`. `MODEL_PROVIDER` in `.env` (`cli`, `anthropic`, `ollama`) is the switch for adding an API key or Ollama without code changes.

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/architecture-dark.svg">
  <img src="docs/images/architecture-light.svg" alt="The shift loop (src/shift.ts) takes one target at a time and runs an Omega workflow: guidelines, scout, triage, fix, verify, final. Tirion works in a sandbox, PRs go to the GitHub fork, and every step is saved to disk." width="100%">
</picture>

| File | What it keeps |
| --- | --- |
| `state/workflow-runs.json` | Omega's workflow runs and checkpoints, one thread per date, target and pass |
| `state/tool-journal.json` | Finished tool steps, which replay instead of running again |
| `state/groups.json` | Every group's state: `queued`, `fixing`, `verifying`, `pr_open`, `rejected`, `gave_up` or `skipped` |
| `state/health-<date>.json` | Failures in a row per target |
| `runs/<date>.log`, `.jsonl` | One line per step: time, agent, target, issue keys, step, outcome, duration, cost. `<date>` is the night's date, whatever the clock says |

- **Target rotation.** Targets run in priority order. The crew moves on when a target's safe queue is empty (or a pass makes no progress, which is always so for the stub). Two failures in a row mark a target unhealthy; it is skipped and retried once at the end of the shift.
- **Crash safety.** A killed process restarts on the same thread, continues from its last saved round and replays finished tool steps from the journal. A test SIGKILLs a shift mid-run and checks that Scout is not called again.
- **Encryption key.** Omega encrypts its stores. The key lives in `.omega/store.key` (gitignored) unless you set `OMEGA_HOME` or `OMEGA_STORE_KEY`. Keep it stable between nights.
- **Logs are committed.** `runs/` is tracked on purpose: it is the record of unattended runs. `state/`, `workdir/`, `worktrees/`, `coverage/` and `dist/` are ignored.

### Phase 1 so far: checkouts and worktrees

The plan for all of phase 1 is in [`docs/plans/phase1.md`](docs/plans/phase1.md).

- **Checkouts.** One clone per target fork at `workdir/<owner>__<repo>` (`--single-branch --filter=blob:none --no-checkout`, from `https://github.com/<repo>.git`). Before each group the crew fetches the branch and resets the local branch to `origin/<branch>`. The upstream repo is never contacted; a target whose fork equals its upstream is refused.
- **Worktrees.** One per group at `worktrees/<target>/<idempotency-key>`, on branch `night-crew/<rule-short>/<file-slug>-<short-key>` created from `origin/<branch>`. A worktree is removed (`git worktree remove --force`, then `prune`) as soon as its group reaches a final state, and at startup every worktree whose group is final or not in the ledger is removed.
- **Worker.** The Fixer runs Tirion (or Claude Code, `CLI_WORKER=claude-code`) as a shell subagent under an Omega `SubagentSupervisor` (sessions in `state/subagents`), in a `LocalSandbox` rooted at the worktree with `inheritEnv: false` and only `PATH`, `HOME`, `USER`, `LOGNAME` and `TMPDIR` passed (no secrets; Tirion fails with "plan is unavailable" without `USER`). One attempt may take 15 minutes (`WORKER_TIMEOUT_MINUTES`); a runaway is cancelled. The task lists the rule, every issue (file, lines, Sonar message), the limits and the target's trimmed `AGENTS.md` / `CONTRIBUTING.md`, and asks for a last line `RESULT: fixed | could_not_fix — <reason>`.
- **Caps and commit.** After the worker returns, `git diff --numstat` is checked: at most `maxLinesPerGroup` lines and `maxFilesPerGroup` files, only files that hold the group's issues. A fix within the caps is committed as `fix(sonar): resolve <rule> in <file>` (no trailers; author and committer are the git identity already configured, `user.name` and `user.email`, never one the code invents) and the group moves to `verifying`. If either is empty the Fixer stops before touching any group with `step=identity_missing`, with branch, sha, diff stats, the worker's explanation, and the worker and model that produced it stored in the ledger. Otherwise it goes to `rejected` or `gave_up` with the reason.
- **Checkpoints.** A group saves `worktree_ready`, `tirion_done` and `committed`; after a kill it resumes at the last one and never runs the worker again once it has an answer.
- **Usage limits.** Failures like "provider stream failed", "Claude Code stopped before it answered", rate and usage limits are transient: they are not counted against the group, are logged as `waiting_for_model`, and the same step is retried after 1, 5, 15, then every 30 minutes (`WORKER_BACKOFF_MINUTES`). The wait is saved in `state/worker.json` and survives a restart.
- **Ollama fallback.** After `FALLBACK_AFTER_FAILURES` (2) transient failures in a row, the Fixer switches to Tirion on local Ollama (`gemma4:12b`, 30-minute timeout, same caps) and logs `switched_to_fallback`. While on it, it probes the primary with a tiny prompt every `FALLBACK_PROBE_MINUTES` (30) and switches back when it answers. If `GET <OLLAMA_BASE_URL>/api/tags` fails, the fallback is skipped and the crew keeps waiting. `workers.json` (`WORKERS_FILE`) may override either profile: `{ "primary": {...}, "fallback": {...} | null }`.
- **Failure classes.** A worker run that exits non-zero or ends without a `RESULT:` line is an infrastructure failure, never a `could_not_fix`. Transient texts ("plan is unavailable", "Claude Code stopped before it answered", "quota exhausted", "usage limit", "rate limit", "provider stream failed", "overloaded") are not counted against the group, are logged as `waiting_for_model`, can trigger the Ollama fallback, and back off 1/5/15/30 minutes. For "quota exhausted; resets in 2h 25m (2026-12-21 12:50)" the crew waits until exactly that time plus 2 minutes (at most 6 hours). Any other failure without a `RESULT` line is retried until the group has had 3 failed runs in total, then it gives up with `worker failed: ...` and the raw error saved in the ledger (`lastError`). Only a clear `RESULT: could_not_fix` is a real could_not_fix.
- **Preflight.** `shift` and `fix-one` first send "Reply with the single word OK" through the same sandbox, profile and env as the real worker (120 s timeout), before any target or ledger state is touched. A failure is logged as `preflight_failed` with the raw error; if Ollama is reachable the fallback worker gets the same test. If both fail the command exits non-zero. A transient failure waits and backs off as above instead of exiting.
- **`--retry-gave-up`.** `npm run fix-one -- --target <owner/name> --retry-gave-up` (also on `shift`) puts groups of the selected targets whose state is `gave_up` with a `worker failed: ...` reason back to `queued`, with their attempts and progress cleared. Groups that gave up with `could not fix: ...` stay as they are.
- **Dry run.** `npm run shift -- --dry-run` keeps the old stub: it logs what would be fixed and changes nothing.
- **fix-one.** `npm run fix-one -- --target <owner/name> [--limit 1] [--dry-run] [--retry-gave-up]` runs Scout, Triage and the Fixer for one target, takes at most N groups (default 1) in a single pass, and stops. Every run is its own pass, so it can be repeated on the same day.

### Phase 2: the strict Verifier

The plan is in [`docs/plans/phase2.md`](docs/plans/phase2.md). The workflow is now `... fix -> verify -> final`. A group the Fixer leaves in `verifying` goes through these steps, each saved in the ledger (`verify` progress, keyed by the commit):

1. **Diff re-check** against `origin/<branch>` by the Verifier itself: at most 40 changed lines and 3 files, only files that hold the group's issues, no lockfiles, config files, `.github/` or `scripts/`, exactly one commit with a Conventional Commit subject, no attribution trailers (`Co-Authored-By`, "generated with", tool names), author and committer equal to the configured git identity, and no change to exported or declared signatures of TS/JS files, and no change that only silences a rule. The signature check scans the whole file before and after (so multi-line signatures count), compares the heads of exports, functions, classes, methods, class properties, interfaces, enums and type aliases, and rejects anything it cannot read. A second check refuses a fix that only silences a rule (see `docs/runs/2026-12-23-pr-review.md`): `===` or `!==` turned into `==` or `!=`, and `isNaN(x)` or `isFinite(x)` turned into `Number.isNaN(x)` or `Number.isFinite(x)` when `x` is not clearly a number, unless it is wrapped as `Number(x)`. The reason tells the Fixer what to do instead, and the Fixer's task says to answer `could_not_fix` rather than silence a rule without improving the code.
2. **Install, test, lint** in the group's worktree with a fixed `PATH` (the package managers are resolved to absolute paths), `CI=true`, and one shared dependency store (`workdir/store`: `npm_config_cache`, `npm_config_store_dir`, `COREPACK_HOME`). Each command has a timeout (20 minutes, `VERIFY_TIMEOUT_MINUTES`). A failing install is retried once; a second failure skips the group (`install_failed`), never counted against the Fixer. A target's lint uses only the target's own ESLint config: without an `eslint.config.*` in its checkout it runs with `ESLINT_USE_FLAT_CONFIG=false`, so night-crew's own flat config in a parent folder is never picked up. A lint that could not run (the default branch's lint exits 2 or higher with no problem line, for example ESLint reporting that all files are ignored) is logged as `lint` / `not_checked` with the reason, does not fail the group, and is called "not checked" in the PR body and under "Lint was not checked" in both reports; older logs with `exit 2, 0 new problem(s)` are read the same way.
3. **Baseline.** Once per night per target, the default branch is installed and tested on a clean detached checkout (`worktrees/<target>/_baseline`, deleted afterwards) and its failing test ids and lint problems are cached in `state/baseline.json`. A group fails only on tests that fail with the fix and not in the baseline, and on lint problems the default branch does not have. If the default branch cannot be installed every group of the night is skipped (`baseline_unavailable`); a failure no test id can be read from, on a default branch that fails too, is `tests_inconclusive`.
4. **Push and PR.** The commit is pushed to `origin` (the fork; the Verifier refuses any other remote) after `git ls-remote` shows it is not already there; an existing open PR for the branch is reused (and, if an older run left it a draft, marked ready with `gh pr ready` before the wait, because SonarQube Cloud does not analyse drafts); otherwise `gh pr create` opens a normal, non-draft one against the fork's default branch with the `night-shift` label (created if missing). Title = the commit subject. The body has the Sonar issue links, the RESULT line and the worker's answer, the test and lint results (command, counts, duration), the gate result and the worker and model that made the fix. `gh` is resolved to an absolute path (`GH_BIN` overrides) and every call names the fork with `--repo`.
5. **SonarQube Cloud PR analysis.** `api/project_pull_requests/list`, `api/qualitygates/project_status?pullRequest=<n>` and `api/issues/search?pullRequest=<n>` are polled (30 s, 1, 2, 3, then 5 minutes) for up to 20 minutes (`SONAR_ANALYSIS_TIMEOUT_MINUTES`) until an analysis of the pushed commit appears. The original issue keys must no longer be open, the gate must be OK and the PR must introduce no new issues. No analysis in time is infrastructure: the PR is left open and the group is `skipped` with `sonar_analysis_timeout`.
6. **Retries.** A failed check goes back to the Fixer with the exact reason (failing test output, new rule keys and messages, or the diff violation), in the same worktree, resuming the worker session (`--session-id nc-<key>-primary --resume-existing`). The result is amended into the one commit and the pushed branch is replaced with `--force-with-lease`. At most 2 retries per group. After that the group is `gave_up` with the full reason, the PR is closed with a comment holding the reason, the remote branch is deleted and the worktree removed.
7. **Success.** The body is rewritten with the gate result, the PR is confirmed ready for review (`gh pr ready` runs only if it is still a draft; the label stays), the ledger state becomes `pr_open` with the PR url, and the worktree is removed.

**Restarts.** The retry count and its reason are written in one ledger update, so an attempt is never counted twice; the retry itself, the push, the PR, the Sonar verdict, the body, `gh pr ready` and giving up (close, delete) are separate checkpoints. A restart never repeats a finished step, never pushes a commit twice, never opens a second PR for a group (it looks the branch up first) and never closes a PR twice. Tests kill the Verifier at each of these steps and restart it.

**Network errors** to GitHub, SonarQube or the git remote are transient: the step backs off 1, 5, 15 minutes (then 15 again, `NETWORK_BACKOFF_MINUTES`) and retries without consuming a retry. After `NETWORK_MAX_WAITS` (12) waits in a row the group is skipped as `network_unavailable`. Other GitHub or remote errors skip the group (`github_error`, `git_remote_error`); none of them is held against the Fixer.

**Disk safety.** The shared store keeps installs from being repeated per worktree and is emptied after a target when it outgrows `STORE_MAX_GIB` (8). Worktrees (the baseline one included) are deleted as soon as their group is final, and startup removes leftovers. Before each group the Fixer and the Verifier check free space; below 4 GiB (`MIN_FREE_DISK_GIB`) they first delete the baseline worktree and the store, and if that is not enough the shift stops cleanly: it writes `runs/<date>-stop-report.md` (free space, what uses the disk, the groups left unfinished), logs `disk_stop`, prints the path and exits 0. Every group resumes from its last saved step on the next run.

**Flags.** `--no-verify` (on `shift` and `fix-one`) runs the real Fixer and leaves groups in `verifying`. `--dry-run` uses the stubs for both agents: it logs `would_fix` and `would_verify`, and opens, pushes and runs nothing. `npm run fix-one -- --target <owner/name> [--limit N]` now runs Scout, Triage, the Fixer and the Verifier for at most N groups of one target. Before any target is touched the Verifier's preflight checks that `gh auth status` succeeds.

### Phase 3: budget guard, circuit breaker and the Reporter

**Guard.** Every night has a guard (`state/guard-<date>.json`) that watches the run log. The night stops cleanly, at the next check, when the first of these is reached: `MAX_COST_PER_NIGHT` (notional worker cost, USD 15; only `tirion_run` lines count, the repeats of the same usage are never summed), `CIRCUIT_BREAKER_FAILURES` (5 real failures in a row: a worker run that failed, `could_not_fix`, a rejected diff, a failed install, test, lint or SonarQube verdict, or an infrastructure skip; waiting for the model or the network never counts, a first commit or an opened PR resets the streak) or `MAX_WALL_CLOCK_HOURS` (9, from the night's first start). The Fixer and the Verifier check before every group, worker attempt, wait and SonarQube look; a stopped group stays `fixing` / `verifying` and resumes on the next start. A restart clears a breaker that ended the night for good (somebody looked at it) but keeps the night's spend and clock. A breaker counts each group once per streak, however many attempts and retries it takes, so a few bad groups with retries do not trip it. In an unattended night (`npm run shift`) a trip is first a pause: everything stops at once, `CIRCUIT_BREAKER_COOLDOWN_MINUTES` (15) pass, and the breaker goes half-open (a `circuit_breaker` line with outcome `cooling_down`, then `half_open`). While half-open a group that succeeds closes it again; only 2 different groups failing in a row end the night, because one rejected attempt may still pass on its retry. The first two trips of a night pause like this and the third ends the night (`circuit_breaker` with outcome `stopped`); the trip count is kept across a restart, and a restart during a cool-down waits out the rest of it before it asks a worker anything. The budget, the wall clock and SIGINT / SIGTERM end the night at once, also during a cool-down. `fix-one` and plain runs have no cool-down: the first trip ends them. The report lists a pause under "The circuit breaker paused the run" in what went wrong, not as a stop. `MAX_ATTEMPTS_PER_ISSUE` (3) is the total tries per group: worker attempts, and the first fix plus Verifier retries.

**Reporter.** At the end of every shift (also after the breaker, the budget, the clock or a crash-free error), on SIGINT / SIGTERM, and on demand with `npm run report -- --date YYYY-MM-DD [--no-discord]`, the Reporter reads only the `runs/<date>.jsonl` log and `state/groups.json` and writes `runs/<date>-report.md` and a one-page, self-contained `runs/<date>-report.html`. It leads with what went wrong (an early stop first, then crashes and resumes, tests or SonarQube rejections with the reason, skipped issues, "Needs you" issues under `.github/` or `scripts/`, `gave_up` reasons, usage-limit waits, fallback periods, time spent waiting), then counts, SonarQube open issues before and after per target, PRs that need approval with links, cost and tokens by worker and model, and the timeline. If `DISCORD_WEBHOOK_URL` is set it posts a short clock-out message with the headline numbers and the report link (`REPORT_BASE_URL/<date>-report.html`, else the local file); otherwise it says in the report that it skipped it. A dry run writes no report. SonarQube counts the default branch, so "after" only moves when PRs are merged; the issues fixed in open PRs are listed separately.

## Setup

Node 22.18 or newer (developed on Node 24).

```bash
npm ci
cp .env.example .env   # optional; every value has a default
```

The Omega packages come from npm as `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory`, pinned to 1.8.3. The Omega docs write imports as `@omega/core`; nothing from the `@omega` scope is installed.

## Run

```bash
npm run shift                                   # all targets, today's date
npm run shift -- --target Atharva2026/fabric.js # one target
npm run shift -- --date 2026-12-21              # name the shift (and its checkpoint threads)
npm run shift -- --no-verify                    # fix and commit, but do not verify or open PRs
npm run fix-one -- --target Atharva2026/fabric.js --limit 1   # Scout, Triage, Fixer and Verifier for one group
npm run report -- --date 2026-12-21             # rebuild runs/2026-12-21-report.{md,html} from the log (add --no-discord to skip the message)
```

For a nightly run, schedule `npm run shift` with cron or launchd, for example `0 1 * * * cd /path/to/night-crew && npm run shift`.

### The all-night run

`npm run shift` is the unattended night. Keep the Mac awake for it:

```bash
caffeinate -dims npm run shift                  # the whole night, real targets from targets.json
caffeinate -dims npm run shift -- --max-hours 6 # a shorter wall-clock budget (default MAX_WALL_CLOCK_HOURS, 9)
npm run shift -- --only-target Atharva2026/transform   # one target only (same as --target)
npm run shift -- --dry-run                      # stubs, one pass, nothing changes
```

What it does: preflight (a failed preflight of both workers, or of `gh`, logs a `preflight_retry` line per attempt and backs off until it works, it never exits), then rounds. A round visits the targets in the order of `targets.json`. A target with an empty queue, two failures in a row or a failed pass is left for the next one and tried again in the next round. Rounds that did work follow each other at once. When every queue is empty it sleeps `SONAR_POLL_MINUTES` (30) and polls SonarQube again; after failures it waits `SHIFT_RETRY_MINUTES` (5). It stops when the wall-clock budget, the cost budget or the circuit breaker ends the night, writes the report and exits 0. Groups are worked one at a time, one Tirion worker at a time, in batches: one pass lets the Fixer take at most `FIX_BATCH_SIZE` (10) groups, then the Verifier clears them (their PRs open) before the next pass takes the next batch, so a target with 25 groups opens PRs after the first 10. Groups a killed pass left in `verifying` count against the batch. A target with more groups than one visit's pass limit goes on in the next round at once, without the idle sleep. It never waits for input: a worker's question is logged, answered by the Fixer ("nobody is here, take the most conservative reading or end with could_not_fix") and retried once; a second question skips the group. Model limits (with the reset time parsed from the message), stream errors and network errors back off and use the Ollama fallback; they never end the run. The fallback worker's preflight may take `FALLBACK_PREFLIGHT_TIMEOUT_SECONDS` (600) because a cold local model is slow; its work timeout stays 30 minutes.

Scheduling is a plain loop whose next wake time is saved in `state/night-<date>.json`, so a restart sleeps out the rest of the same wait. (Omega's cookbook recipe 41 is not shipped inside the npm packages.)

**Pull the plug, and carry on.**

1. Kill it mid-job, any way you like: `Ctrl-C` in its terminal, `pkill -f 'src/main.ts shift'`, `kill -9 <pid>` (find it with `pgrep -f 'src/main.ts shift'`), or just pull the plug. Nothing needs cleaning up: every group, pass and wake time is saved as it happens.
2. Start the same command again, from the same directory: `caffeinate -dims npm run shift`. No flags are needed: it finds the night that is still running (started less than the wall-clock budget ago, even past midnight) and continues it.
3. The first line it prints is `RESUMED at <time>: night <date> (started ..., restart N); skipping X finished group(s) (...) and Y completed pass(es), none of it is redone; Z group(s) in flight continue at their saved step (...), Q queued`. The same line is in `runs/<date>.log` as `shift_resumed`.
4. Finished groups and passes are never redone; a group that was mid-fix continues from its last saved step (worktree, worker answer, commit). After a `Ctrl-C` or a final circuit-breaker stop the breaker is cleared by the restart (somebody looked at it, the trip count starts at 0); spend and the clock are kept. A restart during a cool-down keeps the trip count and waits out the rest of the cool-down. A night that ended for good (the wall clock or the budget) is not resumed: the next start is a new night.

The run log is `runs/<date>.log` (human) and `runs/<date>.jsonl` (machine) as before; the report at the end is `runs/<date>-report.md` and `.html`.

### The playbook

The crew keeps a playbook between nights in an Omega memory file (`@future-agi/omega-memory`'s `FileMemoryStore`) at `<OMEGA_HOME>/night-crew/playbook.memory.json` (`PLAYBOOK_FILE` overrides): per Sonar rule the attempts, successes, SonarQube gate rejections, test failures, average cost and the reasons of the last three rejections; per file a `fragile` flag (two failed fixes without a success, or two test failures). A group counts once, when it reaches a final state (`pr_open`, `rejected`, `gave_up`, `skipped`), keyed by its idempotency key, so a restart never counts an attempt twice; worker and infrastructure failures are not attempts. Triage puts rules under 30% success after at least 3 attempts last (`triage_deprioritized` in the log), and the Fixer's task prompt carries the last rejection reasons of the rule as hints and names fragile files. The report has a "Tonight vs last night" block that compares with the newest earlier `runs/<date>-snapshot.json` (counts, cost, playbook), or says "first night, nothing to compare".

Quality checks:

```bash
npm run lint
npm run build
npm run test:coverage   # vitest + v8, writes coverage/lcov.info, fails below 80%
```

## Demo mode

`npm run demo` runs the real crew pipeline on a tiny bundled repo (`demo/fixture-repo/`, six known Sonar issues in three files) with no tokens, no accounts, no network and no `.env`. It finishes in a few seconds plus a short pause between steps.

What is **recorded**:

- the SonarQube issues (`demo/sonar-issues.json`, a saved `api/issues/search` response, not live);
- the fixes (`demo/patches/`): by default the Fixer applies a recorded patch instead of asking a model, and every FIX line says `fix: recorded patch (offline demo, no model)`. Nothing claims a model made a fix it did not make. One recorded first patch deliberately breaks a test, so the demo shows a real reject, retry and pass.

What is **real**: the Scout and its Sonar response parsing, Triage with the real caps and denials (the demo's own `demo/rules.json` also lists S3403 and S1848, which the shipped `rules.json` no longer allows, so the six recorded issues stay), the ledger with idempotency keys and per-step checkpoints, the Fixer (git worktrees, diff caps, commits), the Verifier's diff caps and signature check, the fixture's own `node --test` and a lint stand-in, a push to a bare local "fork", the local PR record (`.demo/state/pull-requests.json`, nothing on GitHub), the Reporter (`.demo/runs/demo-report.md`) and the resume.

Everything is written under `.demo/` (gitignored): its own state, runs, clones, worktrees and fork. The demo never touches `state/`, `runs/`, `workdir/` or `worktrees/`, and never calls GitHub or SonarQube.

```bash
npm run demo                       # offline, recorded patches
npm run demo -- --pause-ms 0       # no pause between steps (default 700 ms)
npm run demo -- --live             # the real Tirion worker, as the night shift uses it (needs it installed and signed in)
npm run demo:reset                 # delete .demo/ and nothing else
```

`--live` runs the worker preflight first; if no worker answers it says so and stops without asking any model to do anything.

### Pull the plug yourself

1. `npm ci`
2. `npm run demo`
3. Press Ctrl+C during a step (closing the terminal or `kill -9` works too: there is a 700 ms pause after every step line, use `--pause-ms 1500` for more time).
4. `npm run demo` again. It prints a `RESUMED` line and finishes without redoing completed work: no duplicate commits, branches or PR records.
5. `npm run demo:reset` to start over.

Real output from this repository (`...` marks lines left out), first run killed with `kill -9` after about 7 seconds (`--pause-ms 300`):

```text
night-crew demo (offline: recorded Sonar issues, recorded patches, no model, no network)
work dir .demo (state, runs, clones, worktrees and the local fork all live here; the main state/ and runs/ are never touched)
SETUP    copied demo/fixture-repo into .demo/seed, made the bare local fork .demo/fork/demo-crew/fixture-repo.git and pushed main
PREFLIGHT offline: fixes come from recorded patches (no model); no GitHub, no SonarQube, no network
SCOUT    6 open issues read from demo/sonar-issues.json (recorded, not live) through the real SonarClient
TRIAGE   6 groups on the allowlist within the caps (rules.json), 6 newly queued, 0 rejected
[issue 1/6] step 1/6 WORKTREE ok       night-crew/s1751/src-cart-js-d272b928 from origin/main (git worktree)
[issue 1/6] step 2/6 FIX      ok       fix: recorded patch (offline demo, no model) - javascript:S1751 in src/cart.js
[issue 1/6] step 3/6 COMMIT   ok       13ebc99 fix(sonar): resolve javascript:S1751 in src/cart.js; diff within the caps (1 file, 7 changed lines)
[issue 1/6] step 4/6 VERIFY   ok       diff caps + signatures ok; tests 8 pass 0 fail; lint ok
[issue 1/6] step 5/6 PUSH     ok       night-crew/s1751/src-cart-js-d272b928 -> local fork demo-crew/fixture-repo at 13ebc99 (no GitHub)
[issue 1/6] step 6/6 PR       ok       local pull request #1 recorded (local://demo-crew/fixture-repo/pull/1); not on GitHub
...
[issue 2/6] step 6/6 PR       ok       local pull request #2 recorded (local://demo-crew/fixture-repo/pull/2); not on GitHub
[issue 3/6] step 1/6 WORKTREE ok       night-crew/s3403/src-format-js-8acfb41f from origin/main (git worktree)
[issue 3/6] step 2/6 FIX      ok       fix: recorded patch (offline demo, no model) - javascript:S3403 in src/format.js
```

Second run (`npm run demo -- --pause-ms 0`), which resumes the issue that was cut off after its FIX step:

```text
night-crew demo (offline: recorded Sonar issues, recorded patches, no model, no network)
work dir .demo (state, runs, clones, worktrees and the local fork all live here; the main state/ and runs/ are never touched)
SETUP    reusing .demo from an earlier run
RESUMED at issue 3 step 3, skipped 2 completed issues
PREFLIGHT offline: fixes come from recorded patches (no model); no GitHub, no SonarQube, no network
SCOUT    6 open issues read from demo/sonar-issues.json (recorded, not live) through the real SonarClient
TRIAGE   6 groups on the allowlist within the caps (rules.json), 0 newly queued, 0 rejected
[issue 3/6] step 3/6 COMMIT   ok       9a575ab fix(sonar): resolve javascript:S3403 in src/format.js; diff within the caps (1 file, 2 changed lines)
[issue 3/6] step 4/6 VERIFY   REJECTED tests fail with the fix: describeStock reports counts -> reason sent back to the Fixer (retry 1 of 2)
...
==== demo summary ====
issues:              6 (recorded Sonar issues, grouped by Triage)
fixed + verified:    6
rejected, retried:   1 (src/format.js javascript:S3403: 1 retry)
gave up:             0
PRs recorded:        6 (local records in .demo/state/pull-requests.json; nothing on GitHub)
fixes made by:       6 by recorded patches (no model)
time:                2.7s (this run)
report:              .demo/runs/demo-report.md
```

After the second run the local fork holds exactly 6 `night-crew/...` branches, 6 PR records and 7 commits (the seed and one per fix).

## Configuration

- `targets.json`: repos, upstreams, SonarQube project keys, branches and install/test/lint commands.
- `rules.json`: rule allowlist, denied rules, denied paths and file names, group caps. S3403 and S1848 are off the allowlist: the review of Run #2 (`docs/runs/2026-12-23-pr-review.md`) found that the shortest way to silence them makes the code worse. The offline demo reads `demo/rules.json` instead.
- `.env`: see `.env.example` (Sonar URL, org and optional token, directories, provider switch).
  - `WORKDIR_DIR` (default `workdir`): one clone per target, `<owner>__<repo>`.
  - `WORKTREES_DIR` (default `worktrees`): one git worktree per issue group, `<target>/<idempotency-key>`.
  - Both are relative to the repo root like `STATE_DIR`, and gitignored.
  - Verifier: `GH_BIN` (absolute path of `gh`), `VERIFY_TIMEOUT_MINUTES` (20), `SONAR_ANALYSIS_TIMEOUT_MINUTES` (20), `NETWORK_BACKOFF_MINUTES` (`1,5,15`), `NETWORK_MAX_WAITS` (12), `MIN_FREE_DISK_GIB` (4), `STORE_DIR` (default `<WORKDIR_DIR>/store`), `STORE_MAX_GIB` (8). `gh` must be signed in (`gh auth login`); `SONAR_TOKEN` stays optional because the fork projects are public.
  - Guard and Reporter: `MAX_COST_PER_NIGHT` (15), `MAX_ATTEMPTS_PER_ISSUE` (3), `CIRCUIT_BREAKER_FAILURES` (5), `CIRCUIT_BREAKER_COOLDOWN_MINUTES` (15, a night only), `FIX_BATCH_SIZE` (10, a positive integer, a night only), `MAX_WALL_CLOCK_HOURS` (9), `DISCORD_WEBHOOK_URL` (optional, a secret), `REPORT_BASE_URL` (optional).
  - All-night run and playbook: `SONAR_POLL_MINUTES` (30), `SHIFT_RETRY_MINUTES` (5), `FALLBACK_PREFLIGHT_TIMEOUT_SECONDS` (600), `PLAYBOOK_FILE` (default under `OMEGA_HOME`).
  - Worker: `WORKERS_FILE` (default `workers.json`, optional), `WORKER_TIMEOUT_MINUTES` (15), `WORKER_BACKOFF_MINUTES` (`1,5,15,30`), `FALLBACK_AFTER_FAILURES` (2), `FALLBACK_PROBE_MINUTES` (30). `OLLAMA_BASE_URL` defaults to `http://127.0.0.1:11434`.

  - Log files and report time: `LOG_FORMAT` (default `text,jsonl`; also `--log-format` on `shift`, `fix-one` and `report`) and `REPORT_TIME_ZONE` (IANA name, default the machine's zone). See "Log formats and the report's time zone".

### Log formats and the report's time zone

`LOG_FORMAT` (or `--log-format`) takes one or more of `text`, `jsonl`, `json`, `csv`, `parquet`, comma separated; an unknown name fails at start and lists the valid ones. When the night ends, on every exit path that writes the report (normal end, error, stop, SIGINT/SIGTERM, `night-crew report`), the final log is written as `runs/<date>.<ext>`: `.log` (text), `.jsonl`, `.json` (one array), `.csv`, `.parquet`. `runs/<date>.jsonl` is always kept as the working log (resume, the guard and the report read it line by line) and is never rewritten by an export. An export failure is logged (`reporter` / `log_export`, outcome `error`), listed in the report ("Log export failed", "Log files") and never fails the night.

All formats hold the same records and fields in the same order (`time, agent, target, issueKeys, step, outcome, durationMs, cost, detail, worker, model, tokensIn, tokensOut, openIssues`) with the report's redaction of secrets (SonarQube token, Discord webhook). Times in the files are UTC. CSV follows RFC 4180 (CRLF, quoted fields, `issueKeys` as JSON text) and prefixes a cell that a spreadsheet would run as a formula (`= + - @`, tab, CR) with `'`. Parquet columns: `time` TIMESTAMP_MILLIS (UTC), `agent target step outcome` string, `issueKeys` string holding a JSON list (`["A","B"]`), `durationMs` INT64, `cost` DOUBLE, `detail worker model` string (null when absent), `tokensIn tokensOut openIssues` INT64 (null when absent). The Parquet writer is [`hyparquet-writer`](https://github.com/hyparam/hyparquet-writer) 0.18.12 (MIT, pure JavaScript, no native build), pinned; tests read the files back with [`hyparquet`](https://github.com/hyparam/hyparquet) 1.35.3 (a different implementation from the writer; dev dependency, pinned).

`npm run logs -- --date YYYY-MM-DD --format parquet[,csv...] [--out dir]` converts any past night (default output: the runs directory) and never changes its log.

The HTML report shows "How the agents worked together": a git-style graph with one lane per agent (Scout, Triage, Fixer, Verifier) and one row per turn. A line across is a hand-over, a line back to the Fixer is a fix the Verifier did not accept, and a click on a row highlights its log records. It is left out when fewer than two agents worked.

The report's "Download the log" section has a format chooser with a Download button: Text, JSON, JSONL and CSV are made in the browser from the page's own records ("all" or "filtered" by the current filters); Parquet links to `runs/<date>.parquet` when the export made it, else the page shows the command above. No external assets, same Content-Security-Policy, works from `file://`.

`REPORT_TIME_ZONE` makes the HTML and Markdown reports show every time in one named zone, said at the top and beside the timeline ("Times are IST (UTC+5:30)", with the clock change named when a daylight-saving change falls in the night). The date shows when it changes at midnight and the HTML gives the UTC time on hover. An invalid name fails at start. The log files and exports stay in UTC.

## CI

`.github/workflows/ci.yml` (Node 24) runs lint, build and tests with coverage, then the SonarQube Cloud scan (`SonarSource/sonarqube-scan-action`, `SONAR_TOKEN` secret). `sonar-project.properties` sets organization `atharva2026` and project key `Atharva2026_night-crew`. The quality gate is "Sonar way": A ratings, 80% coverage on new code, at most 3% duplication, 100% hotspots reviewed.

## Tools used

- **Tirion** was the main build tool: it planned and wrote this project.
- **Claude Code** was used to drive Tirion and to research the Omega setup.
- Omega cookbook recipes 39 (crash-safe workflow), 41, 45, 46 and 52 (supervised CLI subagents) were the reference.
