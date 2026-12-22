import { join } from "node:path";
import {
  FileOmegaDurableTaskJournalStore,
  FileWorkflowRunStore,
  createOmega,
  createWorkflowCheckpointer,
  type JsonValue,
} from "@future-agi/omega-core";
import type { FixerOutput } from "../agents/fixer-stub.js";
import type { Target } from "../config/targets.js";
import { targetSlug } from "../config/targets.js";
import type { RunLogger } from "../log/run-logger.js";
import type { FileGroupLedger, GroupState } from "../state/ledger.js";
import { buildNightShiftWorkflow, type WorkflowDeps } from "./night-shift.js";

export type PassResult = {
  status: "succeeded" | "failed";
  /** True when a finished run of this pass was already in the store and was not run again. */
  reused: boolean;
  /** The step that failed, when the pass failed. */
  failedStep?: string;
  error?: string;
  /** Groups the Fixer changed in this pass. */
  processed: number;
  /** Groups still queued for the target after the pass. */
  queued: number;
  /** Groups the night still has work for after the pass: queued, fixing, and verifying when a Verifier runs. A target is drained only at 0. */
  open: number;
  /** Set when the pass ended early because the disk is nearly full. */
  stopped?: "disk_low" | "guard";
};

export type RunnerOptions = Omit<WorkflowDeps, "ctx"> & {
  stateDir: string;
  logger: RunLogger;
  ledger: FileGroupLedger;
  ctx: WorkflowDeps["ctx"];
};

export function threadIdFor(date: string, target: Pick<Target, "repo">, pass: number): string {
  return `shift-${date}-${targetSlug(target)}-p${pass}`;
}

/**
 * Runs one pass of the per-target workflow with checkpoints in state/workflow-runs.json and a tool
 * journal in state/tool-journal.json. A process that died mid-pass picks the thread up from its last
 * saved round; finished steps are replayed from the journal, not run again.
 */
export class NightShiftRunner {
  private readonly store: FileWorkflowRunStore;
  private readonly checkpointer: ReturnType<typeof createWorkflowCheckpointer>;
  private readonly workflow: ReturnType<typeof buildNightShiftWorkflow>;
  private readonly journalPath: string;

  constructor(private readonly options: RunnerOptions) {
    this.store = new FileWorkflowRunStore(join(options.stateDir, "workflow-runs.json"));
    this.checkpointer = createWorkflowCheckpointer({ store: this.store });
    this.journalPath = join(options.stateDir, "tool-journal.json");
    this.workflow = buildNightShiftWorkflow(options);
  }

  async runPass(target: Target, date: string, pass: number): Promise<PassResult> {
    const { logger, ledger, ctx } = this.options;
    ctx.target = target.repo;
    const threadId = threadIdFor(date, target, pass);
    const counts = () => ({
      queued: ledger.list({ target: target.repo, state: "queued" }).length,
      // Without a Verifier (--no-verify) a group in `verifying` waits for a person, not for the night.
      open: (this.options.verifier ? ["queued", "fixing", "verifying"] : ["queued", "fixing"]).reduce((n, state) => n + ledger.list({ target: target.repo, state: state as GroupState }).length, 0),
    });

    const [latest] = await this.store.listByThread(threadId, { limit: 1 });
    if (latest?.status === "succeeded") {
      logger.log({ agent: "shift", target: target.repo, step: `pass_${pass}`, outcome: "reused", detail: `finished run ${latest.id} found in the store` });
      return { status: "succeeded", reused: true, processed: processedOf(latest.run.output), ...counts(), ...stoppedOf(latest.run.output) };
    }

    const app = createOmega({
      journal: { store: new FileOmegaDurableTaskJournalStore(this.journalPath), runId: threadId },
    });
    const started = performance.now();
    try {
      const run = await app.runWorkflow(
        this.workflow,
        {
          target: target.repo,
          repo: target.repo,
          branch: target.branch,
          projectKey: target.sonarProjectKey,
          install: target.install,
          test: target.test,
          lint: target.lint,
        },
        { threadId, checkpointer: this.checkpointer },
      );
      const durationMs = Math.round(performance.now() - started);
      if (run.status === "succeeded") {
        logger.log({ agent: "shift", target: target.repo, step: `pass_${pass}`, outcome: "ok", durationMs, detail: `run ${run.id}` });
        return { status: "succeeded", reused: false, processed: processedOf(run.output), ...counts(), ...stoppedOf(run.output) };
      }
      const failed = run.steps.find((s) => s.status === "failed");
      const error = failed?.error ?? (failed?.toolResult && !failed.toolResult.ok ? String(failed.toolResult.error ?? "tool failed") : `run ended ${run.status}`);
      logger.log({ agent: "shift", target: target.repo, step: `pass_${pass}`, outcome: "failed", durationMs, detail: `${failed?.nodeId ?? "?"}: ${error}` });
      return { status: "failed", reused: false, ...(failed ? { failedStep: failed.nodeId } : {}), error, processed: 0, ...counts() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.log({ agent: "shift", target: target.repo, step: `pass_${pass}`, outcome: "failed", durationMs: Math.round(performance.now() - started), detail: message });
      return { status: "failed", reused: false, error: message, processed: 0, ...counts() };
    }
  }
}

function processedOf(output: unknown): number {
  const value = output as Partial<FixerOutput> | JsonValue | undefined;
  return typeof value === "object" && value !== null && !Array.isArray(value) && typeof (value as Partial<FixerOutput>).processed === "number"
    ? (value as FixerOutput).processed
    : 0;
}

function stoppedOf(output: unknown): { stopped?: "disk_low" | "guard" } {
  const value = output as { stopped?: unknown } | null | undefined;
  if (typeof value !== "object" || value === null) return {};
  return value.stopped === "disk_low" || value.stopped === "guard" ? { stopped: value.stopped } : {};
}
