<p align="center">
  <a href="https://youtu.be/fxy1_VnALho"><img src="docs/images/banner.png" alt="Night Crew. Pays down your tech debt while you sleep." width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/Atharva2026/night-crew/actions/workflows/ci.yml"><img src="https://github.com/Atharva2026/night-crew/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://sonarcloud.io/project/overview?id=Atharva2026_night-crew"><img src="https://sonarcloud.io/api/project_badges/measure?project=Atharva2026_night-crew&metric=alert_status" alt="SonarQube quality gate"></a>
  <a href="https://sonarcloud.io/project/overview?id=Atharva2026_night-crew"><img src="https://sonarcloud.io/api/project_badges/measure?project=Atharva2026_night-crew&metric=coverage" alt="Coverage"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center"><b><a href="https://youtu.be/fxy1_VnALho">▶ Watch the demo video (2:32)</a></b></p>

Every team has a list of SonarQube issues nobody has time for. **Night Crew is a team of agents that works through it overnight.** [Tirion](https://github.com/tirioncode/tirion) writes each fix, [SonarQube Cloud](https://sonarcloud.io) judges it, and [Omega](https://github.com/future-agi/omega) makes sure a crash never loses the night. You wake up to tested pull requests and a report that starts with what went wrong.

| 229 | 7 | 7 h 36 min | 11 → 1 |
| :---: | :---: | :---: | :---: |
| pull requests past the tests and the SonarQube gate | open source projects, on our forks | overnight, from a single start | bad fixes, after the crew learned from our review |

## Pull the plug. It carries on.

![A real terminal recording. The crew is killed with kill -9 in the middle of issue 2, the same command is typed again, and it prints: RESUMED at issue 2 step 2, skipped 1 completed issues.](docs/images/pull-the-plug.gif)

Try it yourself. The demo needs no accounts, tokens or model:

```bash
npm ci
npm run demo      # press Ctrl+C in the middle of a step
npm run demo      # RESUMED: finished work is never done again
```

## Why it is different

- **It survives a crash.** Every step is saved. After a `kill -9`, the same command continues at the exact step. Finished work is not repeated, and there is no duplicate pull request.
- **It never trusts its own work.** The agent that checks a fix is not the one that wrote it. It re-reads the diff, runs your tests and lint, and waits for SonarQube's verdict.
- **It knows a green check is not a good fix.** Changing `===` to `==` can silence a warning and still be wrong. The crew refuses fixes that only hide the problem.
- **It learns.** A playbook remembers how each rule went and why fixes were rejected, and gives that to the Fixer the next night.
- **It looks after itself.** It waits out network drops and model limits, can switch to a local model, and stops cleanly when the budget or the disk runs low.
- **It keeps you in charge.** Every pull request stays on your fork, and nothing is ever merged automatically.

## The morning report

It opens with the bad news: what failed, what the crew gave up on, and why. Then it shows the whole night as a graph, like your git history. Every hand-over and every fix sent back is there, and a click on any step opens its exact logs.

[![The report's agent graph: one lane each for Scout, Triage, Fixer and Verifier, with lines for every hand-over and every fix sent back.](docs/images/report-graph.png)](https://atharva2026.github.io/night-crew/runs/2026-12-23-report.html)

Take the log into your own tools as **Text, JSON, JSONL, CSV or Parquet**.

**[Open the live interactive report](https://atharva2026.github.io/night-crew/runs/2026-12-23-report.html)** from our overnight run, or read the [plain version on GitHub](runs/2026-12-23-report.md).

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/how-it-works-dark.svg">
  <img src="docs/images/how-it-works-light.svg" alt="Scout reads the open SonarQube issues, Triage keeps the safe ones, Tirion writes each fix, and the Verifier runs your tests, lint and the SonarQube gate. A failed check goes back to Tirion with the exact reason. Omega runs every step." width="100%">
</picture>

| Agent | Job |
| --- | --- |
| **Scout** | Reads the open issues from SonarQube Cloud |
| **Triage** | Keeps only the safe ones: allowed rules, small changes, no config files |
| **Fixer** | Hands each job to Tirion, in its own git worktree and sandbox |
| **Verifier** | Checks the diff, tests and lint, opens the pull request, and waits for SonarQube |

If a check fails, the exact reason goes back to Tirion. After two failed retries, the crew gives up and says why in the report.

- **Tirion** writes every fix at night. It also wrote most of this project.
- **SonarQube** supplies the work and then judges it. The original issue must be gone, the gate must pass and no new issue may appear.
- **Omega** provides the saved steps, the journal that prevents repeated work, the supervised sandbox Tirion runs in, and the memory behind the playbook.

## Proven on three real runs

| | Run #1 | Run #2 | Run #3 |
| --- | :---: | :---: | :---: |
| When (IST, 2026) | 22 Dec, 06:22 to 15:22 | 22 to 23 Dec, 20:07 to 03:44 | 23 Dec, 08:52 to 15:52 |
| Projects | fabric.js, transform | mathjs, tabulator, openlayers | openlayers, cytoscape.js, formulajs |
| Starts | several | **1** | **1** |
| Pull requests that passed | 42 | **102** | **85** |
| Bad fixes in our own review | not fully reviewed | 11 | **1** |
| Evidence | [notes](docs/runs/2026-12-22-run1-notes.md) · [log](runs/2026-12-22.log) · [live report](https://atharva2026.github.io/night-crew/runs/2026-12-22-report.html) · [plain report](runs/2026-12-22-report.md) | [notes](docs/runs/2026-12-23-run2-notes.md) · [log](runs/2026-12-23.log) · [live report](https://atharva2026.github.io/night-crew/runs/2026-12-23-report.html) · [plain report](runs/2026-12-23-report.md) · [review](docs/runs/2026-12-23-pr-review.md) | [notes](docs/runs/2026-12-23-run3-notes.md) · [log](runs/2026-12-24.log) · [live report](https://atharva2026.github.io/night-crew/runs/2026-12-24-report.html) · [plain report](runs/2026-12-24-report.md) · [review](docs/runs/2026-12-23-run3-review.md) |

After Run #2 we read all 102 pull requests and found 11 that passed every check but still should not be merged. Tirion turned that review into a new check. In Run #3 it sent fixes back 29 times, and our next review found 1 bad fix.

**To be clear:** the original projects' maintainers have not reviewed these pull requests. We fixed bugs and restarted during Run #1. Run #3 finished its work after 5 h 30 min, then waited for new issues. Its files are labelled 24 December because Run #2 already used the 23rd; the times inside are real.

## Run it on your code

You need Node 22.18+, [Tirion](https://github.com/tirioncode/tirion) and the GitHub CLI, both signed in, and a fork that SonarQube Cloud analyses.

1. Add your fork to [`targets.json`](targets.json): its SonarQube project key, branch, and install, test and lint commands.
2. Try one fix, then start the night:

```bash
npm ci
npm run fix-one -- --target you/your-fork
npm run shift
```

The report is waiting in `runs/` in the morning. Every setting, limit and recovery rule is in [How Night Crew works, in detail](docs/how-it-works.md).

## Built with

- **[Tirion](https://github.com/tirioncode/tirion)** planned and wrote most of this project, and writes every fix.
- **[Omega](https://github.com/future-agi/omega)** runs the agents. Its cookbook recipes 39, 41, 45, 46 and 52 were our reference.
- **[SonarQube Cloud](https://sonarcloud.io/project/overview?id=Atharva2026_night-crew)** checks the crew's fixes and this repo.
- **Claude Code** drove Tirion, researched the Omega setup, wrote some code directly (such as the report's agent graph), and helped with the docs and demo video.
- **Kokoro**, an AI voice, narrates the demo video.

Made for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift). [MIT license](LICENSE).
