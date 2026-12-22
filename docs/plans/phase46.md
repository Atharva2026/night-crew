# Phase 4 (minimal) and 6 plan: learning playbook and the all-night run

Goal: the crew remembers what worked between nights, and `npm run shift` runs unattended for a whole night. Nothing here pushes night-crew, merges, or waits for a human.

Each step ends with lint, build and `test:coverage` green (coverage above 80%), one Conventional Commit per logical step.

## Part A: the playbook (`src/playbook/playbook.ts`)

- Store: `FileMemoryStore` from `@future-agi/omega-memory` (real API read from its types: `put`, `update`, `list`, records with `metadata`). One record tagged `night-crew-playbook` holds the whole document, so every update is one atomic write. File: `<OMEGA_HOME or ~/.omega>/night-crew/playbook.memory.json` (`PLAYBOOK_FILE` overrides), so it persists between nights.
- Document: per Sonar rule (attempts, successes, gate rejections, test failures, cost total and samples, last 3 rejection reasons) and per file (attempts, successes, failures, test failures, `fragile`). A file is fragile after two failures without a success, or two test failures.
- Idempotency: the document keeps the group idempotency keys it counted. A group counts once, when it reaches a final state (`pr_open`, `rejected`, `gave_up`, `skipped`), keyed by its key. `WorktreeManager.finish` calls `onFinal`; a start and every Triage call `sync` the ledger, so a crash between the ledger and the playbook loses nothing and a restart counts nothing twice. Worker and infrastructure failures (`worker failed: ...`, infrastructure skips) are not attempts.
- Triage: rules with at least 3 attempts and under 30% success are ordered after all others (in Triage and again in the Fixer's queue) and logged as `triage_deprioritized`.
- Fixer: the task prompt gets "Notes from earlier nights" with the last rejection reasons of the rule, and a warning for fragile files.
- Reporter: `runs/<date>-snapshot.json` (counts, cost, playbook rows) is written with each report; the report's "Tonight vs last night" block compares with the newest earlier snapshot, and says "first night, nothing to compare" when there is none.

## Part B: `npm run shift` unattended

- Loop (`src/night.ts`, `runRounds`): preflight, then rounds. A round visits the targets in priority order (fabric.js first, then transform). A target with an empty queue, two failures in a row (unhealthy) or a failed pass is left for the next one, and is tried again in the next round (health is cleared after each wait). A round with progress is followed at once by another; a round with nothing to do sleeps (`SONAR_POLL_MINUTES`, default 30; after failures `SHIFT_RETRY_MINUTES`, default 5) and re-polls SonarQube. It ends only when the guard stops it (wall clock, budget, circuit breaker, signal) or the disk is nearly full; then the Reporter runs and the process exits 0.
- Scheduling: the Omega cookbook (recipe 41) is not shipped in node_modules (the package READMEs link to `examples/cookbook`, which is absent), so this is a plain loop whose next wake time is persisted in `state/night-<date>.json` (`NightState`), together with pass numbers and counters. A restart sleeps the rest of a saved wake time instead of starting a new wait.
- Resume: restarting the same command (no `--date` needed: the newest unfinished night younger than the wall-clock budget is continued) prints `RESUMED at <time>: ...` with the counts of finished groups and completed passes that are skipped. An unfinished pass keeps its number, so it continues from its checkpoint; finished groups are never redone.
- Never interactive: a worker's question is detected (`detectQuestion`), logged, answered by the Fixer itself (take the most conservative reading or end with `could_not_fix`) and retried once; a second question skips the group.
- Transient failures never end the run: model limits (parsed reset time), stream and network errors back off and use the Ollama fallback (existing rule). In `shift` mode a failed preflight (both workers, or `gh`) logs a `preflight_retry` line per attempt and backs off (`WORKER_BACKOFF_MINUTES`) forever, until the guard stops the night. The fallback worker's preflight timeout is 600 seconds (`FALLBACK_PREFLIGHT_TIMEOUT_SECONDS`); its work timeout stays 30 minutes.
- Sequential: one group, one Tirion worker at a time.
- Flags: `--max-hours N` (the night's wall-clock budget), `--only-target owner/name` (alias of `--target`), `--dry-run` (the stub, one pass, no loop).
- Logs: `runs/<date>.log` and `.jsonl` as before; new steps `night_sleep`, `night_wake`, `round`, `shift_resumed`, `preflight_retry`, `playbook_update`, `playbook_sync`, `worker_question`.
- README: `caffeinate -dims npm run shift` and the exact pull-the-plug steps.

## Tests (fake clock: `sleep` moves time forward)

`test/playbook.test.ts` (counting, idempotency, restart, deprioritize, hints, fragile, snapshot), `test/compare.test.ts` (first night, comparison, snapshot files, rendering), `test/night.test.ts` (loop pieces, night state, resume line, flags, config), `test/shift-night.test.ts` (empty-queue re-poll, target fallback, circuit breaker stop with report, kill and restart mid-group with `RESUMED`, quota-reset waiting, worker question).

## Decisions and assumptions

- A night's date is the day it started; a restart without `--date` continues it even after midnight.
- Only the wall clock and the budget finish a night for good; a breaker or signal stop leaves it resumable.
- The playbook never counts infrastructure trouble as the rule's failure.
