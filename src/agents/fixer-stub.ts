import { tool, type JsonValue } from "@future-agi/omega-core";
import type { RunLogger } from "../log/run-logger.js";
import type { IssueGroup } from "./triage.js";

export const FIXER_TOOL_NAME = "fixer_stub";

export type FixerInput = {
  target: string;
  groups: IssueGroup[];
  install: string;
  test: string;
  lint: string;
  agentsMd: boolean;
  contributingMd: boolean;
};

export type FixerOutput = {
  /** Groups the stub looked at. */
  wouldFix: number;
  /** Groups actually changed. Always 0 for the stub; a real Fixer reports its progress here. */
  processed: number;
};

/**
 * Phase 0 Fixer: logs what it would do for each group and changes nothing. It does not touch the
 * ledger, so queued groups stay queued.
 *
 * Phase 1 notes: the real Fixer must share one dependency store across worktrees (one pnpm store,
 * one npm cache) so disk use stays flat, and must delete each worktree once its group reaches a
 * final state (pr_open, rejected, gave_up or skipped).
 */
export function runFixerStub(logger: RunLogger, input: FixerInput): FixerOutput {
  const guidance = [input.agentsMd ? "AGENTS.md" : undefined, input.contributingMd ? "CONTRIBUTING.md" : undefined].filter(Boolean);
  for (const group of input.groups) {
    logger.log({
      agent: "fixer",
      target: input.target,
      issueKeys: group.issueKeys,
      step: "would_fix",
      outcome: "dry_run",
      detail:
        `would fix ${group.issueKeys.length} ${group.rule} issue(s) in ${group.files.join(", ")} (~${group.lines} lines); ` +
        `follow ${guidance.length > 0 ? guidance.join(" + ") : "no repo guidelines"}; ` +
        `install "${input.install}", test "${input.test}", lint "${input.lint}"`,
    });
  }
  return { wouldFix: input.groups.length, processed: 0 };
}

export function createFixerStubTool(logger: RunLogger) {
  return tool({
    name: FIXER_TOOL_NAME,
    description: "Stub Fixer: logs what it would do for each queued group.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        groups: { type: "array", items: { type: "object" } },
        install: { type: "string" },
        test: { type: "string" },
        lint: { type: "string" },
        agentsMd: { type: "boolean" },
        contributingMd: { type: "boolean" },
      },
      required: ["target", "groups", "install", "test", "lint", "agentsMd", "contributingMd"],
    },
    annotations: { idempotent: true },
    execute: (input: JsonValue) => runFixerStub(logger, input as unknown as FixerInput) as unknown as JsonValue,
  });
}
