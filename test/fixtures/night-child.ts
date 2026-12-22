// Runs an unattended night whose second fix blocks forever, so the parent can SIGKILL it mid-group.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RunLogger } from "../../src/log/run-logger.js";
import { runShift } from "../../src/shift.js";
import { FIXED, done } from "../fixer-helpers.js";
import { fakeGit } from "../git-helpers.js";
import { fakeWeb, rules, sonarIssue, targets, tmpConfigIn } from "../helpers.js";

const dir = process.argv[2]!;
const project = "Atharva2026_fabric.js";
const inner = fakeWeb({ issues: { [project]: [sonarIssue(project, 1), sonarIssue(project, 2)] } });
let file = "src/file0.ts";
let fixes = 0;

const config = tmpConfigIn(dir);
await runShift({
  config: { ...config, playbookFile: join(dir, "playbook.memory.json") },
  targets: [targets[0]!],
  rules,
  logger: new RunLogger(config.runsDir),
  date: "2026-12-21",
  noVerify: true,
  night: {},
  git: fakeGit({ "-c": () => `1\t1\t${file}\n` }).git,
  worker: async ({ key, prompt }) => {
    if (key === "preflight") return done("OK");
    file = /src\/file\d\.ts/.exec(prompt)![0];
    if (++fixes === 2) {
      writeFileSync(join(dir, "blocked"), "1");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    }
    return FIXED;
  },
  fetch: async (url, init) => {
    appendFileSync(join(dir, "effects.jsonl"), `${new URL(url).hostname}\n`);
    return inner.fetch(url, init);
  },
});
