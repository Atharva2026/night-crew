import { defineWorkflow, inputStep, outputStep, toolStep } from "@future-agi/omega-core";
import { createFixerTool, type FixerService } from "../agents/fixer.js";
import { FIXER_TOOL_NAME, createFixerStubTool } from "../agents/fixer-stub.js";
import { GUIDELINES_TOOL_NAME, createGuidelinesTool } from "../agents/guidelines.js";
import { createScoutTool, type IssueSource, type ScoutResult } from "../agents/scout.js";
import { createTriageTool, type TriageToolOutput } from "../agents/triage.js";
import type { Rules } from "../config/rules.js";
import type { RunLogger } from "../log/run-logger.js";
import type { FetchLike } from "../sonar/client.js";
import type { FileGroupLedger } from "../state/ledger.js";
import { instrument, type RunContext } from "./instrument.js";

export type WorkflowDeps = {
  logger: RunLogger;
  ctx: RunContext;
  source: IssueSource;
  rules: Rules;
  ledger: FileGroupLedger;
  fetch: FetchLike;
  /** The real Fixer. Without one the workflow runs the dry-run stub, which changes nothing. */
  fixer?: FixerService;
};

/**
 * The per-target pipeline: read_guidelines -> scout -> triage -> fixer (the real one, or the dry-run
 * stub when none is given). Every step is a tool step. Tool definitions ride on the workflow, so a resumed runner has them.
 */
export function buildNightShiftWorkflow(deps: WorkflowDeps) {
  const { logger, ctx } = deps;
  const guidelines = instrument(createGuidelinesTool(deps.fetch), {
    logger,
    ctx,
    agent: "guidelines",
    describe: (o) => {
      const g = o as { agentsMd: boolean; contributingMd: boolean; error?: string };
      return { detail: `AGENTS.md=${g.agentsMd} CONTRIBUTING.md=${g.contributingMd}${g.error ? ` (${g.error})` : ""}` };
    },
  });
  const scout = instrument(createScoutTool(deps.source), {
    logger,
    ctx,
    agent: "scout",
    describe: (o) => {
      const r = o as ScoutResult;
      return { detail: `${r.issues.length} open issues with a file (total ${r.total}, dropped ${r.dropped}${r.truncated ? ", truncated at API cap" : ""})` };
    },
  });
  const triage = instrument(createTriageTool(deps.rules, deps.ledger), {
    logger,
    ctx,
    agent: "triage",
    describe: (o) => {
      const r = o as TriageToolOutput;
      return {
        issueKeys: r.groups.flatMap((g) => g.issueKeys),
        detail: `${r.groups.length} safe groups (${r.enqueued} newly queued), ${r.rejected.length} rejections`,
      };
    },
  });
  const fixStep = deps.fixer
    ? toolStep("fix", createFixerTool(deps.fixer), { arguments: { target: "{{input.target}}" } })
    : toolStep("fix", createFixerStubTool(logger), {
        arguments: {
          target: "{{input.target}}",
          groups: "{{nodes.triage.content.groups}}",
          install: "{{input.install}}",
          test: "{{input.test}}",
          lint: "{{input.lint}}",
          agentsMd: "{{nodes.read_guidelines.content.agentsMd}}",
          contributingMd: "{{nodes.read_guidelines.content.contributingMd}}",
        },
      });

  return defineWorkflow({
    id: "night-shift-target",
    name: "Night shift target pass",
    steps: [
      inputStep(),
      toolStep("read_guidelines", guidelines, { arguments: { repo: "{{input.repo}}", branch: "{{input.branch}}" } }),
      toolStep("scout", scout, { arguments: { projectKey: "{{input.projectKey}}" } }),
      toolStep("triage", triage, {
        arguments: { target: "{{input.target}}", projectKey: "{{input.projectKey}}", issues: "{{nodes.scout.content.issues}}" },
      }),
      fixStep,
      outputStep("final", { inputFrom: "nodes.fix.content" }),
    ],
  });
}

export { FIXER_TOOL_NAME, GUIDELINES_TOOL_NAME };
