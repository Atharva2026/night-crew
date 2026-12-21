import { tool, type JsonValue } from "@future-agi/omega-core";
import type { RunLogger } from "../log/run-logger.js";
import type { FileGroupLedger } from "../state/ledger.js";

export const VERIFIER_STUB_TOOL_NAME = "verifier_stub";

/**
 * The dry-run Verifier: logs, per group waiting in `verifying`, that it would verify it, and opens, pushes and
 * changes nothing (no GitHub, no SonarQube, no worktree, no ledger change).
 */
export function createVerifierStubTool(logger: RunLogger, ledger: Pick<FileGroupLedger, "list">) {
  return tool({
    name: VERIFIER_STUB_TOOL_NAME,
    description: "Dry run of the Verifier: logs what it would verify and changes nothing.",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string" }, fixed: { type: "number" } },
      required: ["target"],
    },
    annotations: { idempotent: true },
    execute: async (input: JsonValue) => {
      const { target } = input as { target: string };
      const groups = ledger.list({ target, state: "verifying" });
      for (const group of groups) {
        logger.log({
          agent: "verifier",
          target,
          issueKeys: group.issueKeys,
          step: "would_verify",
          outcome: "dry_run",
          detail: `would run diff check, install, test and lint, open a draft PR for ${group.branch ?? "the branch"} and wait for the SonarQube PR analysis`,
        });
      }
      return { wouldVerify: groups.length, processed: 0 } as unknown as JsonValue;
    },
  });
}
