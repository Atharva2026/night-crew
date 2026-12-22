import { defineWorkflow, inputStep, outputStep, toolStep } from "@future-agi/omega-core";
import { createFixerTool, type FixerService } from "../agents/fixer.js";
import { FIXER_TOOL_NAME, createFixerStubTool } from "../agents/fixer-stub.js";
import { GUIDELINES_TOOL_NAME, createGuidelinesTool } from "../agents/guidelines.js";
import { createVerifierTool, VERIFIER_TOOL_NAME, type VerifierService } from "../agents/verifier.js";
import { createVerifierStubTool } from "../agents/verifier-stub.js";
import { createScoutTool, type IssueSource, type ScoutResult } from "../agents/scout.js";
import { createTriageTool, type TriagePlaybook, type TriageToolOutput } from "../agents/triage.js";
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
  /** The real Verifier. With a real Fixer but no Verifier (`--no-verify`) groups stay in `verifying`. */
  verifier?: VerifierService;
  /** The learning playbook: Triage counts finished groups into it and puts the rules that rarely work last. */
  playbook?: TriagePlaybook;
};

const SKIPPED_FILES_SHOWN = 30;

/**
 * One `triage_skipped` line per reason (the issues it covers in `issueKeys`), so the Reporter can say what was
 * skipped and why. Issues under `.github/` or `scripts/` are `needs_you` lines with their files. A group that was
 * already handled is not a skip.
 */
export function logSkipped(logger: RunLogger, target: string, rejected: TriageToolOutput["rejected"]): void {
  const byReason = new Map<string, { keys: string[]; files: Set<string>; needsYou: boolean }>();
  for (const r of rejected) {
    if (r.reason === "group already handled") continue;
    const entry = byReason.get(r.reason) ?? { keys: [], files: new Set<string>(), needsYou: false };
    entry.keys.push(...r.issueKeys);
    if (r.file !== undefined) entry.files.add(r.file);
    if (r.needsYou === true) entry.needsYou = true;
    byReason.set(r.reason, entry);
  }
  for (const [reason, entry] of byReason) {
    const files = [...entry.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const shown = files.slice(0, SKIPPED_FILES_SHOWN).join(", ");
    const more = files.length > SKIPPED_FILES_SHOWN ? `, and ${files.length - SKIPPED_FILES_SHOWN} more` : "";
    logger.log({
      agent: "triage",
      target,
      issueKeys: entry.keys,
      step: "triage_skipped",
      outcome: entry.needsYou ? "needs_you" : "skipped",
      detail: `${entry.keys.length} issue(s): ${reason}${files.length === 0 ? "" : `; files: ${shown}${more}`}`,
    });
  }
}

/**
 * The per-target pipeline: read_guidelines -> scout -> triage -> fixer -> verifier (the real ones, or the dry-run
 * stubs when no Fixer is given). Every step is a tool step. Tool definitions ride on the workflow, so a resumed runner has them.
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
      return { openIssues: r.total, detail: `${r.issues.length} open issues with a file (total ${r.total}, dropped ${r.dropped}${r.truncated ? ", truncated at API cap" : ""})` };
    },
  });
  const triage = instrument(createTriageTool(deps.rules, deps.ledger, deps.playbook), {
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
    after: (o) => {
      const out = o as TriageToolOutput;
      logSkipped(logger, ctx.target, out.rejected);
      if ((out.deprioritizedRules ?? []).length > 0) {
        logger.log({ agent: "triage", target: ctx.target, step: "triage_deprioritized", outcome: "playbook", detail: `${out.deprioritizedRules.join(", ")} put last: under 30% success after at least 3 attempts` });
      }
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

  // Dry run (no Fixer): stub Fixer, then stub Verifier. A real Fixer is followed by the real Verifier when there is one.
  const verifyStep = deps.verifier
    ? toolStep("verify", createVerifierTool(deps.verifier), { arguments: { target: "{{input.target}}", fixed: "{{nodes.fix.content.processed}}" } })
    : deps.fixer
      ? undefined
      : toolStep("verify", createVerifierStubTool(logger, deps.ledger), { arguments: { target: "{{input.target}}", fixed: "{{nodes.fix.content.processed}}" } });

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
      ...(verifyStep === undefined ? [] : [verifyStep]),
      outputStep("final", { inputFrom: verifyStep === undefined ? "nodes.fix.content" : "nodes.verify.content" }),
    ],
  });
}

export { FIXER_TOOL_NAME, GUIDELINES_TOOL_NAME, VERIFIER_TOOL_NAME };
