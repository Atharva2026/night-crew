import type { GroupRecord } from "../state/ledger.js";

/** The six steps every issue goes through, in order. */
export const STEP_NAMES = ["WORKTREE", "FIX", "COMMIT", "VERIFY", "PUSH", "PR"] as const;
export type StepName = (typeof STEP_NAMES)[number];

export const STEP_COUNT = STEP_NAMES.length;

export const stepNumber = (name: StepName): number => STEP_NAMES.indexOf(name) + 1;

const FINAL = new Set(["pr_open", "rejected", "gave_up", "skipped"]);

export const isFinal = (record: Pick<GroupRecord, "state">): boolean => FINAL.has(record.state);

/**
 * The step (1 to 6) a group continues at after a kill, read from the ledger's saved checkpoints: the Fixer's `step`
 * and the Verifier's progress for the current commit. A step that was running when the process died is the one
 * that starts again; a finished step is never repeated.
 */
export function resumeStep(record: GroupRecord): number {
  if (record.state === "queued") return 1;
  if (record.state === "fixing") {
    if (record.step === "worktree_ready") return 2;
    if (record.step === "tirion_done") return 3;
    return record.step === "committed" ? 4 : 1;
  }
  if (record.state !== "verifying") return STEP_COUNT;
  if (record.pr !== undefined) return 6;
  const progress = record.verify?.sha === record.commit ? record.verify : undefined;
  if (progress?.pushed === true) return 6;
  if (record.retry === undefined && progress?.diffOk === true && progress.tests?.ok === true && progress.lint?.ok === true) return 5;
  return 4;
}

export type ResumePoint = { issue: number; step: number; skipped: number };

/**
 * Where a rerun continues: the first issue that is not final, its step, and how many issues are already complete.
 * Undefined for a fresh run (no groups yet) and for a finished one (every group final).
 */
export function resumePoint(groups: readonly GroupRecord[]): ResumePoint | undefined {
  const index = groups.findIndex((g) => !isFinal(g));
  if (groups.length === 0 || index === -1) return undefined;
  return { issue: index + 1, step: resumeStep(groups[index]!), skipped: groups.filter(isFinal).length };
}

export const resumedLine = (point: ResumePoint): string => `RESUMED at issue ${point.issue} step ${point.step}, skipped ${point.skipped} completed issues`;
