// Runs a shift whose stub Fixer blocks forever, so the parent can SIGKILL it mid-pass.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RunLogger, type LogEntry, type LogRecord } from "../../src/log/run-logger.js";
import { runShift } from "../../src/shift.js";
import { fakeWeb, rules, sonarIssue, targets, tmpConfigIn } from "../helpers.js";

const dir = process.argv[2]!;
const project = "Atharva2026_fabric.js";
const inner = fakeWeb({ issues: { [project]: [sonarIssue(project, 1), sonarIssue(project, 2)] } });

class BlockingLogger extends RunLogger {
  override log(entry: LogEntry): LogRecord {
    const record = super.log(entry);
    if (entry.step === "would_fix") {
      writeFileSync(join(dir, "blocked"), "1");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
    }
    return record;
  }
}

const config = tmpConfigIn(dir);
await runShift({
  config,
  targets: [targets[0]!],
  rules,
  logger: new BlockingLogger(config.runsDir),
  date: "2026-12-21",
  dryRun: true,
  fetch: async (url, init) => {
    appendFileSync(join(dir, "effects.jsonl"), `${new URL(url).hostname}\n`);
    return inner.fetch(url, init);
  },
});
