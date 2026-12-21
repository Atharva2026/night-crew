# Phase 3 plan: Reporter and trust numbers

Goal: a Reporter that turns a night into one honest page, and a budget guard plus circuit breaker that stop the run before it burns money or loops on a broken setup. Nothing here merges, pushes or opens anything; the only network call the Reporter makes is the optional Discord webhook.

Each step ends with lint, build and `test:coverage` green (coverage above 80%), one Conventional Commit per logical step, nothing pushed.

## Step 1: guard (budget, attempts, breaker, wall clock)

- Config: `MAX_COST_PER_NIGHT` (USD, notional, default 15), `MAX_ATTEMPTS_PER_ISSUE` (default 3 in total: the first try plus two retries), `CIRCUIT_BREAKER_FAILURES` (default 5), `MAX_WALL_CLOCK_HOURS` (default 9), `DISCORD_WEBHOOK_URL` and `REPORT_BASE_URL` (both optional). Mirrored in `.env.example` and the README.
- `src/state/guard.ts`: `ShiftGuard` listens to the run logger (`RunLogger.subscribe`), so it sees exactly what the report will see. State in `state/guard-<date>.json` (start time, cost, failure streak, the trip), so a restart keeps the night's clock and spend.
  - Cost: only `tirion_run` lines count. `tirion_done` and `retry_run` repeat the same usage and are never summed.
  - Streak: a real failure is a worker run that failed, timed out or was cancelled, `could_not_fix`, a failed diff check, install, test, lint or SonarQube verdict, or an infrastructure skip. `waiting_for_model`, `waiting_for_network` and probes are transient and never count. A first commit of a group or an opened PR resets the streak (a retry amend does not).
  - `stopReason()` is one of `circuit_breaker`, `budget`, `wall_clock`, `signal`. It is checked before each group in the Fixer and the Verifier, before each worker attempt and backoff sleep, and between passes and targets in the shift loop. A stopped group stays `fixing` / `verifying`, so a restart resumes it. A new start clears the breaker (a human restarted it) but keeps cost and the clock.
- Attempts: the Fixer's worker failures and the Verifier's retries read `MAX_ATTEMPTS_PER_ISSUE` (worker attempts = N, Verifier retries = N - 1).

## Step 2: the Reporter

- New log lines so the Reporter never has to guess: `shift_start` / `shift_end` (crash and resume detection), `model_wait` / `network_wait` with the real wait, `sonar_open_issues` (before at the first visit of a target, after at the end; `openIssues` field), `triage_skipped` per reason (with files, and a `needs_you` outcome for `.github/` and `scripts/`), the Sonar verdict reasons, `circuit_breaker`, `budget_stop`, `wall_clock_stop`, `signal`.
- `src/report/load.ts`: reads `runs/<date>.jsonl` (and the next day's file while the same shift continues past midnight) plus `state/groups.json`. `src/report/compute.ts`: pure function from records and ledger to the report data. `render-md.ts`, `render-html.ts` (self-contained, inline CSS and an inline SVG timeline, no external assets), `discord.ts`, `reporter.ts` (the orchestration).
- The report leads with "What went wrong": early stop (breaker first), crashes and resumes, rejections by SonarQube or the tests with the reason, skipped issues with the reason, "Needs you", gave_up reasons, usage-limit waits, fallback periods, time spent waiting. Then counts, Sonar before and after, PRs needing approval, cost and tokens by worker and model, timeline.
- Counts, per group (the log's issue keys identify a group): fixed (first commit), tests green x/y, gate passed x/y (last result of each group), regressions (a group whose tests or lint failed, or whose PR brought new Sonar issues, at any time), rejected, skipped, gave_up, PRs opened, PRs ready, retries used.
- Discord: one short message in a night-worker voice with the headline numbers and the report link; no secrets (never the webhook URL). Unset webhook: skipped, and the report says so.
- Runs: at the end of `runShift` (every exit, including errors, the breaker and the budget), on `SIGINT` / `SIGTERM` (the handler logs the signal, writes the report from what is known and exits 130 / 143), and with `npm run report -- --date YYYY-MM-DD [--no-discord]`. A dry run writes no report.

## Tests

Fixtures built from a declared scenario; the expected counts come from the scenario and from a second, independent scan of the raw JSONL in the test. A fixture with failures checks that the report opens with them (breaker first). Guard tests (cost, streak, transient not counted, wall clock, restart), shift tests (breaker stops the run cleanly and is reported), signal test with a fake process, Discord tests with a fake fetch (including no secret in the body).

## Decisions and assumptions

- The night of date D is `runs/D.jsonl` from the first `shift_start` of D, plus `runs/D+1.jsonl` until a `shift_start` of another date. Old logs without `shift_start` markers are read whole.
- "Notional" cost is what Tirion reports, even on a subscription.
- The wall clock cannot interrupt a running worker (up to its own 15 minute timeout); it is enforced at the next check.
- The link in the Discord message is `REPORT_BASE_URL/<date>-report.html`, or a `file://` URL of the HTML when unset.
