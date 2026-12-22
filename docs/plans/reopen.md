# Reopen plan: make SonarQube Cloud analyse resumed draft PRs

Problem: the Verifier marks a draft PR (opened by older code) ready and waits for the SonarQube Cloud analysis, but automatic analysis does not start on "ready for review", only on PR events (opened, reopened, a push). The wait ran into the 20 minute timeout; closing and reopening the PR by hand made SonarQube Cloud analyse it within seconds.

## Change

- `GithubClient` (`src/github/gh.ts`): `reopen(number)` (`gh pr reopen <n> --repo <fork>`) and `closeQuietly(number)` (`gh pr close <n> --repo <fork>`, no comment). `close` with a comment (used by `gave_up`) is unchanged.
- Verifier (`src/agents/verifier.ts`): after `undraft` marks a draft PR ready it closes and reopens it at once, then goes on to the Sonar wait. Only for a PR that was a draft and has no Sonar result yet; a PR the Verifier opened itself never goes through this.
- Progress (`VerifyProgress.reopen`): `needed` is saved after `gh pr ready` and before the close, `done` after the reopen worked. A restart in between finishes the reopen (a closed PR is only reopened, an open one is closed and reopened); a restart after `done` never repeats it. The found PR is saved in the ledger before the close, so a restart still finds it while it is closed.
- Every call goes through `this.net` (transient network problems wait and retry). A reopen that fails for another reason is tried up to `REOPEN_ATTEMPTS` (3) times, `REOPEN_RETRY_MS` apart. If it never works the PR is logged as closed (`pr_open` / `reopen_gave_up`, "reopen it by hand") and the group is skipped as an infrastructure problem (`pr_reopen_failed`): never `gave_up`, so the branch is kept and nothing is deleted.
- Only the group's own PR on the fork is touched (`--repo` is always the fork; the client refuses an upstream).

## Log

`pr_open` / `reopened`: `<url> closed and reopened so SonarQube Cloud analyses it (it ignores ready-for-review)`. Also `reopen_failed` per failed try and `reopen_gave_up`.

## Tests

Draft resumed: ready, close, reopen, then the Sonar wait; a fresh PR: no close or reopen; an already ready resumed PR: none; reopen failing once (transient and permanent) then working; reopen failing for good: skipped, branch kept, PR not commented; close failing; restart after the close (only the reopen is finished) and after the reopen (not repeated); client tests for the two new calls.
