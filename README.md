# night-crew

An [Omega](https://github.com/future-agi/omega) agent team that pays down tech debt every night. For each target GitHub repo it reads the open SonarQube Cloud issues, keeps only the safe ones, and groups them into one pull request per file per rule.

**Status: phase 0.** Scout and Triage are real. The Fixer is a stub that logs what it would do. Opening PRs comes in phase 1.

## The agents

| Agent | Job | Model needed |
| --- | --- | --- |
| Guidelines | Checks whether the target has `AGENTS.md` / `CONTRIBUTING.md` on its branch. | no |
| Scout | Calls `api/issues/search` on SonarQube Cloud (public projects, `SONAR_TOKEN` optional) and normalizes the open issues. | no |
| Triage | Keeps issues whose rule is in `rules.json`'s allowlist, drops `.github/`, `scripts/`, lockfiles and rule S4036, groups by file and rule, caps a group at 40 changed lines and 3 files, and queues each group in the ledger under an idempotency key. | no |
| Fixer (stub) | Logs, per queued group, the fix, guidelines and install/test/lint commands it would use. Changes nothing. | no |

There is no model API key. Every phase 0 step is deterministic code. A step that needs a model later runs as a supervised command subagent (`tirion --prompt` or Claude Code's `claude -p`) built with Omega's `createShellSubagentProfile`. `MODEL_PROVIDER` in `.env` (`cli`, `anthropic`, `ollama`) is the switch for adding an API key or Ollama without code changes.

## Architecture

```
targets.json (priority order) --> shift loop (src/shift.ts)
                                     |  per target, per pass
                                     v
  Omega workflow: input -> read_guidelines -> scout -> triage -> fix (stub) -> final
                                     |
          state/workflow-runs.json   |  FileWorkflowRunStore + thread checkpointer (one thread per date/target/pass)
          state/tool-journal.json    |  durable tool journal: finished tool steps replay, not re-run
          state/groups.json          |  group ledger: queued | fixing | verifying | pr_open | rejected | gave_up | skipped
          state/health-<date>.json   |  consecutive failures per target
          runs/<date>.log + .jsonl   |  one line per step: time, agent, target, issue keys, step, outcome, duration, cost
```

- **Target rotation.** Targets run in priority order. The crew moves on when a target's safe queue is empty (or a pass makes no progress, which is always so for the stub). Two failures in a row mark a target unhealthy; it is skipped and retried once at the end of the shift.
- **Crash safety.** A killed process restarts on the same thread, continues from its last saved round and replays finished tool steps from the journal. A test SIGKILLs a shift mid-run and checks that Scout is not called again.
- **Encryption key.** Omega encrypts its stores. The key lives in `.omega/store.key` (gitignored) unless you set `OMEGA_HOME` or `OMEGA_STORE_KEY`. Keep it stable between nights.
- **Logs are committed.** `runs/` is tracked on purpose: it is the record of unattended runs. `state/`, `workdir/`, `worktrees/`, `coverage/` and `dist/` are ignored.

### Phase 1 so far: checkouts and worktrees

The plan for all of phase 1 is in [`docs/plans/phase1.md`](docs/plans/phase1.md).

- **Checkouts.** One clone per target fork at `workdir/<owner>__<repo>` (`--single-branch --filter=blob:none --no-checkout`, from `https://github.com/<repo>.git`). Before each group the crew fetches the branch and resets the local branch to `origin/<branch>`. The upstream repo is never contacted; a target whose fork equals its upstream is refused.
- **Worktrees.** One per group at `worktrees/<target>/<idempotency-key>`, on branch `night-crew/<rule-short>/<file-slug>-<short-key>` created from `origin/<branch>`. A worktree is removed (`git worktree remove --force`, then `prune`) as soon as its group reaches a final state, and at startup every worktree whose group is final or not in the ledger is removed.
- **Still to come:** the Tirion worker, caps and commits, retry and fallback, and `fix-one`.

Notes for the rest of phase 1:

- Share one dependency store across worktrees (one pnpm store, one npm cache) so disk use stays flat.
- Follow each target's `AGENTS.md` / `CONTRIBUTING.md` (Conventional Commits, English, never `--no-verify`).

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
```

For a nightly run, schedule `npm run shift` with cron or launchd, for example `0 1 * * * cd /path/to/night-crew && npm run shift`.

Quality checks:

```bash
npm run lint
npm run build
npm run test:coverage   # vitest + v8, writes coverage/lcov.info, fails below 80%
```

## Configuration

- `targets.json`: repos, upstreams, SonarQube project keys, branches and install/test/lint commands.
- `rules.json`: rule allowlist, denied rules, denied paths and file names, group caps.
- `.env`: see `.env.example` (Sonar URL, org and optional token, directories, provider switch).
  - `WORKDIR_DIR` (default `workdir`): one clone per target, `<owner>__<repo>`.
  - `WORKTREES_DIR` (default `worktrees`): one git worktree per issue group, `<target>/<idempotency-key>`.
  - Both are relative to the repo root like `STATE_DIR`, and gitignored.

## CI

`.github/workflows/ci.yml` (Node 24) runs lint, build and tests with coverage, then the SonarQube Cloud scan (`SonarSource/sonarqube-scan-action`, `SONAR_TOKEN` secret). `sonar-project.properties` sets organization `atharva2026` and project key `Atharva2026_night-crew`. The quality gate is "Sonar way": A ratings, 80% coverage on new code, at most 3% duplication, 100% hotspots reviewed.

## Tools used

- **Tirion** was the main build tool: it planned and wrote this project.
- **Claude Code** was used to drive Tirion and to research the Omega setup.
- Omega cookbook recipes 39 (crash-safe workflow), 41, 45, 46 and 52 (supervised CLI subagents) were the reference.
