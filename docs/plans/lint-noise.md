# Lint noise plan

Problem: every Verifier lint step logged "3 or 4 new problem(s)" whatever the fix touched. `lintProblems()` kept Node runtime warnings (`(node:N) ... Warning:`, `To eliminate this warning...`, `(Use \`node --trace-warnings ...`) and absolute worktree paths / `?cache=<digits>` suffixes, which differ between `worktrees/<target>/_baseline` and `worktrees/<target>/<hash>`, so nothing matched the baseline.

Fix (src/verify/test-output.ts, src/agents/verifier.ts):
1. Drop the Node warning line and its two follow-ups.
2. Normalise what remains: the directory the lint ran in (and its `file://` form) becomes `<root>`, `?cache=<digits>` is stripped. Linear string scans, no backtracking regexes.
3. The baseline is normalised when recorded and again when compared, so an old `baseline.json` still compares correctly (its root is the `_baseline` worktree path).
4. Policy unchanged: the lint exit code decides pass or fail. New warnings with exit 0 are not blocking; the log says `lint ok: exit 0, N new warning(s) (not blocking)`, a `lint_warnings` log line lists them, the PR body lists them, and the report shows "New lint warnings (not blocking)".

Tests: fixture strings with two worktree roots and cache numbers (0 new when unchanged, the right count when a warning is added, old baselines, exit code still decides).
