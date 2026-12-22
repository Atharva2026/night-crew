# Steady night plan

Problem: Run #1 ended at the first circuit-breaker trip, and one pass of a night let the Fixer take every queued group before the Verifier opened a single PR.

Changes (unattended night only; `fix-one` and plain runs are unchanged):
1. `FIX_BATCH_SIZE` (10, positive integer): one pass lets the Fixer take one batch, then the Verifier clears it. Groups a killed pass left in `verifying` count against the batch, so a restart in the middle of one never takes a second batch. A target is drained only when nothing is queued, fixing or (with a Verifier) verifying (`PassResult.open`).
2. The breaker counts each group once per streak (target and issue keys), not each attempt; a failure without a group counts every time.
3. `CIRCUIT_BREAKER_COOLDOWN_MINUTES` (15): trips 1 and 2 stop everything at once, cool down, then go half-open; trip 3 is final.
4. Half-open (this change): one rejected attempt no longer ends the night. It stops for good only when 2 different groups fail in a row (`HALF_OPEN_FAILURES`, never more than `CIRCUIT_BREAKER_FAILURES`); a success closes the breaker.

Checks made, and what they found:
- A target with more groups than the per-visit pass limit: a `pass_limit` visit now always counts as progress, so the round goes on at once and never sleeps `SONAR_POLL_MINUTES` while work is left.
- A restart in the middle of a batch redoes nothing: finished steps replay from the journal and the batch cap subtracts the groups already in `verifying`. Covered by the existing kill test.
- Budget, wall clock and signals: `guard.cooldown()` checks the budget and the wall clock first, the cool-down sleep never passes the wall clock, and a signal ends the cool-down (the CLI handler exits at once).
- A restart during a cool-down: the shift now waits out the rest of it before the worker and `gh` preflights (it used to ask a worker first). The trip count is saved in `state/guard-<date>.json`.
- No-verify nights: groups parked in `verifying` are not open work for the night (otherwise a target never drains and polls SonarQube once more per visit).

Tests: `test/guard.test.ts` (groups counted once, two bad groups with retries do not trip, five trip, cool-down then recovery, cool-down then final stop, third trip final, trip count across a restart, signal/budget/wall clock during a cool-down), `test/shift-night.test.ts` (the same through a whole night, SIGINT during a cool-down, restart during a cool-down), `test/shift-batch.test.ts` (25 groups in batches of 10 open PRs after the first batch, pass limit), `test/config.test.ts` (invalid `FIX_BATCH_SIZE` and cool-down). The old breaker test changed because the first trip is now a pause.

Report: `src/report/*` is untouched. It already lists a `cooling_down` line under "The circuit breaker paused the run" in what went wrong, and only a `stopped` line under "The run stopped early".
