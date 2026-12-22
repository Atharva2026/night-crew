import { homedir } from "node:os";
import { join } from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";
import { SONAR_TIMEOUT_PREFIX, WORKER_FAILURE_PREFIX, type GroupRecord } from "../state/ledger.js";

/** What the crew has learned about one Sonar rule. */
export type RuleStats = {
  rule: string;
  attempts: number;
  successes: number;
  /** Groups whose pull request SonarQube Cloud's analysis rejected. */
  gateRejections: number;
  /** Groups whose tests or lint failed. */
  testFailures: number;
  costTotal: number;
  costSamples: number;
  /** The reasons the last groups of this rule were turned down, newest last. */
  lastRejections: string[];
};

/** What the crew has learned about one file. */
export type FileStats = { file: string; attempts: number; successes: number; failures: number; testFailures: number; fragile: boolean };

export type PlaybookDoc = {
  rules: Record<string, RuleStats>;
  files: Record<string, FileStats>;
  /** Idempotency keys of the groups already counted, so a restart never counts a group twice. */
  applied: string[];
  /** Keys of applied groups whose outcome was a skip on a SonarQube analysis timeout (counted as nothing). A requeued group that finishes again replaces it. */
  timeouts?: string[];
};

export type RuleRow = RuleStats & { successRate: number | undefined; avgCost: number | undefined; deprioritized: boolean };

/** What the Reporter stores with each night's report, and compares against the next night. */
export type PlaybookSnapshot = { rules: RuleRow[]; files: FileStats[] };

const TAG = "night-crew-playbook";

/** A rule is deprioritized when it has at least this many attempts and a lower success rate than this. */
export const MIN_ATTEMPTS = 3;
export const MIN_SUCCESS_RATE = 0.3;

/** How many rejection reasons are kept per rule, and how long each may be. */
export const REJECTIONS_KEPT = 3;
const REASON_MAX = 300;

/** Skip reasons of the Verifier that blame the environment, not the fix. */
const INFRASTRUCTURE_SKIPS = /^(?:github_error|git_remote_error|sonar_error|clone_missing|identity_missing|tool_missing|install_failed|baseline_unavailable|tests_inconclusive|network_unavailable|origin_is_not_the_fork|sonar_analysis_timeout|commit_missing):/;

export type Outcome = { counted: boolean; success: boolean; gate: boolean; tests: boolean; reason: string };

const oneLine = (text: string): string => text.replaceAll(/\s+/g, " ").trim().slice(0, REASON_MAX);

/**
 * How a group that reached a final state counts. A worker or infrastructure failure says nothing about the rule or
 * the file, so it is not an attempt. Undefined for a group that is not final yet.
 */
export function classify(group: GroupRecord): Outcome | undefined {
  const reason = oneLine(group.reason ?? "");
  switch (group.state) {
    case "pr_open":
      return { counted: true, success: true, gate: false, tests: false, reason };
    case "rejected":
    case "gave_up":
    case "skipped": {
      if (group.state === "gave_up" && (group.reason ?? "").startsWith(WORKER_FAILURE_PREFIX)) return { counted: false, success: false, gate: false, tests: false, reason };
      if (group.state === "skipped" && INFRASTRUCTURE_SKIPS.test(group.reason ?? "")) return { counted: false, success: false, gate: false, tests: false, reason };
      const sonar = group.verify?.sonar;
      const gate = /SonarQube Cloud's analysis|quality gate/i.test(group.reason ?? "") || (sonar !== undefined && (sonar.gate !== "OK" || sonar.stillOpen.length > 0 || sonar.newIssues.length > 0) && group.verify?.tests?.ok !== false);
      const tests = group.verify?.tests?.ok === false || group.verify?.lint?.ok === false || /\b(?:tests?|lint)\b[^.\n]{0,40}\bfail/i.test(group.reason ?? "");
      return { counted: true, success: false, gate, tests, reason };
    }
    default:
      return undefined;
  }
}

const emptyRule = (rule: string): RuleStats => ({ rule, attempts: 0, successes: 0, gateRejections: 0, testFailures: 0, costTotal: 0, costSamples: 0, lastRejections: [] });
const emptyFile = (file: string): FileStats => ({ file, attempts: 0, successes: 0, failures: 0, testFailures: 0, fragile: false });

/** A file is fragile once fixes to it failed twice without a success, or its tests failed twice. */
const isFragile = (f: FileStats): boolean => f.testFailures >= 2 || (f.failures >= 2 && f.successes === 0);

const successRate = (r: Pick<RuleStats, "attempts" | "successes">): number | undefined => (r.attempts === 0 ? undefined : r.successes / r.attempts);

const emptyDoc = (): PlaybookDoc => ({ rules: {}, files: {}, applied: [] });

function readDoc(value: unknown): PlaybookDoc {
  const doc = emptyDoc();
  if (typeof value !== "object" || value === null) return doc;
  const v = value as Partial<PlaybookDoc>;
  if (typeof v.rules === "object" && v.rules !== null) doc.rules = v.rules;
  if (typeof v.files === "object" && v.files !== null) doc.files = v.files;
  if (Array.isArray(v.applied)) doc.applied = v.applied.filter((k): k is string => typeof k === "string");
  if (Array.isArray(v.timeouts)) doc.timeouts = v.timeouts.filter((k): k is string => typeof k === "string");
  return doc;
}

/** `<OMEGA_HOME or ~/.omega>/night-crew/playbook.memory.json`: under the Omega home, so it persists between nights. */
export function defaultPlaybookPath(omegaHome: string | undefined = process.env.OMEGA_HOME): string {
  const home = omegaHome !== undefined && omegaHome.trim() !== "" ? omegaHome : join(homedir(), ".omega");
  return join(home, "night-crew", "playbook.memory.json");
}

/**
 * The learning playbook, kept as one Omega memory record (`@future-agi/omega-memory`'s `FileMemoryStore`, encrypted at
 * rest with a key beside it). The record's metadata holds the per-rule and per-file counts and the keys of the groups
 * already counted; its text is a short summary. One record means one atomic write, so a crash can never leave a group
 * half counted. A group is counted once, when it is in a final state, keyed by its idempotency key; `sync` counts any
 * final group the playbook has missed (a crash between the ledger and the playbook), so a restart never loses or doubles one.
 */
export class Playbook {
  private recordId: string | undefined;

  private constructor(
    private readonly store: FileMemoryStore,
    private doc: PlaybookDoc,
    recordId: string | undefined,
  ) {
    this.recordId = recordId;
  }

  static async open(path: string): Promise<Playbook> {
    const store = new FileMemoryStore(path);
    const [existing] = (await store.list()).filter((r) => r.tags.includes(TAG));
    return new Playbook(store, readDoc(existing?.metadata?.playbook), existing?.id);
  }

  isApplied(key: string): boolean {
    return this.doc.applied.includes(key);
  }

  /** Counts a group that is in a final state. Returns false when it was already counted or is not final. */
  async apply(group: GroupRecord): Promise<boolean> {
    const outcome = classify(group);
    const timeout = group.state === "skipped" && (group.reason ?? "").startsWith(SONAR_TIMEOUT_PREFIX);
    const replaces = this.isApplied(group.key) && (this.doc.timeouts ?? []).includes(group.key);
    if (outcome === undefined || (this.isApplied(group.key) && (!replaces || timeout))) return false;
    const next: PlaybookDoc = structuredClone(this.doc);
    if (replaces) next.timeouts = (next.timeouts ?? []).filter((k) => k !== group.key);
    else next.applied.push(group.key);
    if (timeout) next.timeouts = [...(next.timeouts ?? []), group.key];
    if (outcome.counted) {
      const rule = (next.rules[group.rule] ??= emptyRule(group.rule));
      rule.attempts++;
      if (outcome.success) rule.successes++;
      if (outcome.gate) rule.gateRejections++;
      if (outcome.tests) rule.testFailures++;
      if (group.usage?.cost !== undefined && group.usage.cost >= 0) {
        rule.costTotal += group.usage.cost;
        rule.costSamples++;
      }
      if (!outcome.success && outcome.reason !== "") rule.lastRejections = [...rule.lastRejections, outcome.reason].slice(-REJECTIONS_KEPT);
      for (const file of group.files) {
        const f = (next.files[file] ??= emptyFile(file));
        f.attempts++;
        if (outcome.success) f.successes++;
        else f.failures++;
        if (outcome.tests) f.testFailures++;
        f.fragile = isFragile(f);
      }
    }
    await this.save(next);
    return true;
  }

  /** Counts every final group not counted yet; returns how many were. */
  async sync(groups: Iterable<GroupRecord>): Promise<number> {
    let counted = 0;
    for (const group of groups) if (await this.apply(group)) counted++;
    return counted;
  }

  rule(rule: string): RuleStats | undefined {
    return this.doc.rules[rule];
  }

  /** Under 30 percent success after at least 3 attempts. */
  isDeprioritized(rule: string): boolean {
    const stats = this.doc.rules[rule];
    if (stats === undefined || stats.attempts < MIN_ATTEMPTS) return false;
    return (successRate(stats) ?? 1) < MIN_SUCCESS_RATE;
  }

  /** The reasons the last groups of this rule were turned down, for the Fixer's task prompt. */
  hints(rule: string): string[] {
    return [...(this.doc.rules[rule]?.lastRejections ?? [])];
  }

  fragileFiles(files: readonly string[]): string[] {
    return files.filter((f) => this.doc.files[f]?.fragile === true);
  }

  snapshot(): PlaybookSnapshot {
    const rules = Object.values(this.doc.rules)
      .map((r): RuleRow => ({ ...r, lastRejections: [...r.lastRejections], successRate: successRate(r), avgCost: r.costSamples === 0 ? undefined : r.costTotal / r.costSamples, deprioritized: this.isDeprioritized(r.rule) }))
      .sort((a, b) => a.rule.localeCompare(b.rule));
    const files = Object.values(this.doc.files)
      .map((f) => ({ ...f }))
      .sort((a, b) => a.file.localeCompare(b.file));
    return { rules, files };
  }

  private summary(doc: PlaybookDoc): string {
    const rules = Object.values(doc.rules)
      .map((r) => `${r.rule}: ${r.successes}/${r.attempts} fixed`)
      .join("; ");
    const fragile = Object.values(doc.files).filter((f) => f.fragile).length;
    return `night-crew playbook: ${doc.applied.length} group(s) learned from. ${rules === "" ? "No rule attempts yet." : rules}. ${fragile} fragile file(s).`;
  }

  private async save(next: PlaybookDoc): Promise<void> {
    const metadata = { playbook: next } as unknown as NonNullable<Parameters<FileMemoryStore["put"]>[0]["metadata"]>;
    const content = this.summary(next);
    if (this.recordId === undefined) {
      const saved = await this.store.put({ scope: "global", kind: "procedural", content, tags: [TAG], importance: 0.7, metadata });
      this.recordId = saved.id;
    } else {
      await this.store.update(this.recordId, { content, metadata });
    }
    this.doc = next;
  }
}
