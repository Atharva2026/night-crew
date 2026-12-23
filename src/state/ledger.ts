import { readJsonOr, writeJsonAtomic } from "./json-file.js";

export type GroupState = "queued" | "fixing" | "verifying" | "pr_open" | "rejected" | "gave_up" | "skipped";

/** The Fixer's saved steps. A group resumes at the last one it reached. */
export type FixerStep = "worktree_ready" | "tirion_done" | "committed";

/** One Sonar issue of a group, kept so a resumed group can rebuild its task. */
export type IssueDetail = { key: string; startLine: number; endLine: number; message: string };

export type DiffStats = { files: { path: string; added: number; deleted: number }[]; lines: number };

/** What the worker answered, as parsed from its final RESULT line. */
export type WorkerAnswer = {
  result: "fixed" | "could_not_fix" | "unknown";
  /** The one-sentence reason after the RESULT line, or the start of the answer when there was no RESULT line. */
  explanation: string;
  /** The end of the worker's full answer, kept for the pull request body. */
  text?: string;
};

/** One install, test or lint command the Verifier ran, as shown in the PR body. */
export type CommandReport = {
  command: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  passed?: number;
  failed?: number;
  total?: number;
  /** Test ids that fail with the fix and not in the baseline, or lint lines that are new. */
  newProblems: string[];
  /** Failing ids that the default branch fails too (not held against the group). */
  baselineFailures: number;
  /** The Verifier's verdict on this command. */
  ok: boolean;
  /** Why it is not ok: the new failures and the end of the output. */
  failure?: string;
  /** Set when the command ran but checked nothing (lint that could not lint): why. `ok` stays true; the group is not failed for it. */
  notChecked?: string;
};

/** The Sonar side of a verification: what the PR analysis said. */
export type SonarVerdict = { gate: string; stillOpen: string[]; newIssues: { rule: string; message: string; key: string }[] };

/** What the Verifier has finished for the commit it is looking at. A new commit starts a new one. */
export type VerifyProgress = {
  sha: string;
  diffOk?: boolean;
  installOk?: boolean;
  tests?: CommandReport;
  lint?: CommandReport;
  pushed?: boolean;
  sonar?: SonarVerdict;
  bodyFinal?: boolean;
  ready?: boolean;
  /** A draft PR was marked ready and must be closed and reopened so SonarQube Cloud sees a PR event: `needed` until the reopen worked, then `done` (never repeated). */
  reopen?: "needed" | "done";
};

/** A Fixer retry in flight: the reason it was sent, and how far it got. */
export type RetryState = {
  reason: string;
  stage: "pending" | "worker_done" | "failed";
  answer?: WorkerAnswer;
  /** Why the Fixer could not carry the retry out (stage `failed`). */
  failure?: string;
};

/** A group being given up on: the PR is closed and the remote branch deleted before the state changes. */
export type AbandonState = { state: "gave_up" | "skipped"; reason: string; closed?: boolean; deleted?: boolean };

export type GroupRecord = {
  /** Idempotency key: stable for the same project, files, rule and issues. */
  key: string;
  target: string;
  rule: string;
  files: string[];
  issueKeys: string[];
  lines: number;
  state: GroupState;
  reason?: string;
  /** Issue details for the worker's task. Absent on groups queued before phase 1. */
  issues?: IssueDetail[];
  /** Last Fixer step saved for the group. */
  step?: FixerStep;
  branch?: string;
  /** Commit sha of the fix. */
  commit?: string;
  diff?: DiffStats;
  answer?: WorkerAnswer;
  /** Worker runs that failed without a RESULT line and were not transient; the group gives up after three. */
  attempts?: number;
  /** Raw text of the last worker failure, kept when the group gave up on it. */
  lastError?: string;
  /** The worker profile and model that produced the answer (and so the fix). */
  worker?: { id: string; model: string };
  /** Tokens and cost of the answering run, when the worker reported them. */
  usage?: { tokensIn?: number; tokensOut?: number; cost?: number };
  /** Verifier progress for the current commit. */
  verify?: VerifyProgress;
  /** Fixer retries the Verifier has asked for (at most two). */
  retries?: number;
  retry?: RetryState;
  /** Pull request of the group. */
  pr?: { number: number; url: string };
  abandon?: AbandonState;
  createdAt: string;
  updatedAt: string;
};

export type NewGroup = Pick<GroupRecord, "key" | "target" | "rule" | "files" | "issueKeys" | "lines"> & { issues?: IssueDetail[] };

/** Fields `update` may change; the state moves only through `transition`. */
export type GroupPatch = Partial<Pick<GroupRecord, "step" | "branch" | "commit" | "diff" | "answer" | "worker" | "usage" | "attempts" | "lastError" | "verify" | "retries" | "retry" | "pr" | "abandon">>;

/** Reason prefix of a group that gave up because the worker failed (infrastructure), not because it could not fix. */
export const WORKER_FAILURE_PREFIX = "worker failed: ";

/** Reason prefix of a group the Verifier skipped because SonarQube Cloud never analysed its pull request. */
export const SONAR_TIMEOUT_PREFIX = "sonar_analysis_timeout";

/** Legal moves. `fixing -> queued` lets a restarted shift retry work that a crash interrupted. */
export const TRANSITIONS: Record<GroupState, readonly GroupState[]> = {
  queued: ["fixing", "skipped", "rejected"],
  fixing: ["verifying", "gave_up", "rejected", "skipped", "queued"],
  verifying: ["pr_open", "rejected", "gave_up", "skipped"],
  pr_open: [],
  rejected: [],
  gave_up: ["queued"], // only `requeueWorkerFailures` uses this
  skipped: ["verifying"], // only `requeueSonarTimeouts` uses this
};

export const FINAL_STATES: readonly GroupState[] = ["pr_open", "rejected", "gave_up", "skipped"];

type Doc = { groups: Record<string, GroupRecord> };

/** Group states in state/groups.json, written atomically after every change. */
export class FileGroupLedger {
  private doc: Doc;
  /** True when the file was corrupt at load and was moved aside. */
  readonly recovered: boolean;

  constructor(
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    const read = readJsonOr<Doc>(path, () => ({ groups: {} }), () => this.now().getTime());
    this.doc = read.value.groups && typeof read.value.groups === "object" ? read.value : { groups: {} };
    this.recovered = read.recovered;
  }

  get(key: string): GroupRecord | undefined {
    return this.doc.groups[key];
  }

  list(filter?: { target?: string; state?: GroupState }): GroupRecord[] {
    return Object.values(this.doc.groups).filter(
      (g) => (filter?.target === undefined || g.target === filter.target) && (filter?.state === undefined || g.state === filter.state),
    );
  }

  /** Adds the group as queued. A key already in the ledger, in any state, is left alone. Returns true when added. */
  enqueue(group: NewGroup): boolean {
    if (this.doc.groups[group.key] !== undefined) return false;
    const at = this.now().toISOString();
    this.doc.groups[group.key] = { ...group, state: "queued", createdAt: at, updatedAt: at };
    this.save();
    return true;
  }

  transition(key: string, to: GroupState, reason?: string): GroupRecord {
    const group = this.doc.groups[key];
    if (group === undefined) throw new Error(`unknown group ${key}`);
    if (!TRANSITIONS[group.state].includes(to)) throw new Error(`illegal transition ${group.state} -> ${to} for ${key}`);
    group.state = to;
    group.updatedAt = this.now().toISOString();
    if (reason === undefined) delete group.reason;
    else group.reason = reason;
    this.save();
    return group;
  }

  /** Saves progress fields of a group (a checkpoint). A field set to undefined is cleared. */
  update(key: string, patch: GroupPatch): GroupRecord {
    const group = this.doc.groups[key];
    if (group === undefined) throw new Error(`unknown group ${key}`);
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) delete (group as Record<string, unknown>)[field];
      else (group as Record<string, unknown>)[field] = value;
    }
    group.updatedAt = this.now().toISOString();
    this.save();
    return group;
  }

  /**
   * Puts groups that gave up because of a worker/infrastructure failure back to queued, with their
   * progress and failure fields cleared. A real could_not_fix stays gave_up. Returns the requeued keys.
   */
  requeueWorkerFailures(targets?: readonly string[]): string[] {
    const keys: string[] = [];
    for (const group of this.list({ state: "gave_up" })) {
      if (targets !== undefined && !targets.includes(group.target)) continue;
      if (!group.reason?.startsWith(WORKER_FAILURE_PREFIX)) continue;
      this.transition(group.key, "queued");
      this.update(group.key, { step: undefined, branch: undefined, commit: undefined, diff: undefined, answer: undefined, worker: undefined, usage: undefined, attempts: undefined, lastError: undefined, verify: undefined, retries: undefined, retry: undefined, pr: undefined, abandon: undefined });
      keys.push(group.key);
    }
    return keys;
  }

  /**
   * Puts groups the Verifier skipped with `sonar_analysis_timeout` back to verifying, to be verified again without a new
   * pull request. The fix stays (branch, commit, diff, worker, usage, PR, what was pushed); the reason, the abandon record and
   * the checks and SonarQube progress are cleared, so the Verifier re-runs the checks and waits for a fresh analysis.
   * Returns the requeued keys.
   */
  requeueSonarTimeouts(targets?: readonly string[]): string[] {
    const keys: string[] = [];
    for (const group of this.list({ state: "skipped" })) {
      if (targets !== undefined && !targets.includes(group.target)) continue;
      if (!group.reason?.startsWith(SONAR_TIMEOUT_PREFIX)) continue;
      this.transition(group.key, "verifying");
      const pushed = group.verify?.pushed === true && group.verify.sha === group.commit;
      this.update(group.key, { abandon: undefined, verify: group.verify === undefined ? undefined : { sha: group.verify.sha, ...(pushed ? { pushed: true } : {}) } });
      keys.push(group.key);
    }
    return keys;
  }

  private save(): void {
    writeJsonAtomic(this.path, this.doc);
  }
}
