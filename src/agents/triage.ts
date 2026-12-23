import { createHash } from "node:crypto";
import { tool, type JsonValue } from "@future-agi/omega-core";
import type { Rules } from "../config/rules.js";
import type { Playbook } from "../playbook/playbook.js";
import type { FileGroupLedger } from "../state/ledger.js";
import { isScriptFile } from "../verify/signatures.js";
import type { ScoutIssue } from "./scout.js";

export type IssueGroup = {
  /** Idempotency key. */
  key: string;
  rule: string;
  files: string[];
  issueKeys: string[];
  /** Estimated changed lines: the sum of the issues' line spans. */
  lines: number;
  issues: ScoutIssue[];
};

/** Rejection reason of an issue under `denyPathPrefixes` (`.github/`, `scripts/`): only a human may change those. */
export const PATH_OFF_LIMITS = "path is off limits";

/** Rejection reason of an issue in a file the diff check cannot verify (it only reads the signatures of TypeScript and JavaScript). */
export const SIGNATURES_UNVERIFIABLE = "signatures cannot be verified: not a TypeScript or JavaScript file";

/** `file` is set on the rejections of single issues that were turned down by the rules; `needsYou` marks the ones a human must handle. */
export type Rejection = { issueKeys: string[]; reason: string; file?: string; needsYou?: boolean };

export type TriageResult = {
  groups: IssueGroup[];
  rejected: Rejection[];
};

export type TriageOptions = {
  projectKey: string;
  /** True for a group key that already has a final or in-flight state, so it is not queued again. */
  isHandled?: (key: string) => boolean;
  /** True for a rule the playbook says rarely works: its groups are ordered after all others. */
  deprioritized?: (rule: string) => boolean;
};

function ruleId(rule: string): string {
  return rule.slice(rule.indexOf(":") + 1);
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Why an issue is off limits, or undefined when it is safe to work on. */
export function rejectionReason(issue: ScoutIssue, rules: Rules): string | undefined {
  if (rules.denyRules.includes(ruleId(issue.rule))) return `rule ${ruleId(issue.rule)} is never touched`;
  if (!rules.allowlist.includes(issue.rule)) return "rule not on the allowlist";
  if (rules.denyPathPrefixes.some((p) => issue.file.startsWith(p))) return PATH_OFF_LIMITS;
  if (rules.denyFileNames.includes(basename(issue.file))) return "lockfile or other off-limits file";
  // The diff check rejects any change to a file it cannot read signatures of, so such a group could never pass. Same test, `isScriptFile`.
  if (!isScriptFile(issue.file)) return SIGNATURES_UNVERIFIABLE;
  return undefined;
}

/** Locale-independent code-unit ordering, so group keys are identical on every machine. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function groupKey(projectKey: string, files: string[], rule: string, issueKeys: string[]): string {
  const material = [projectKey, [...files].sort(compareCodeUnits).join(","), rule, [...issueKeys].sort(compareCodeUnits).join(",")].join("|");
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

/**
 * Triage: keep allowlisted issues outside the off-limits paths, group them by file and rule
 * (one PR per file per rule), and split a group so it stays within the line cap. A group never
 * spans more files than the file cap; with one file per group that holds by construction.
 */
export function triage(issues: readonly ScoutIssue[], rules: Rules, options: TriageOptions): TriageResult {
  const rejected: Rejection[] = [];
  const buckets = new Map<string, ScoutIssue[]>();
  for (const issue of issues) {
    const reason = rejectionReason(issue, rules);
    if (reason !== undefined) {
      rejected.push({ issueKeys: [issue.key], reason, file: issue.file, ...(reason === PATH_OFF_LIMITS ? { needsYou: true } : {}) });
      continue;
    }
    const id = `${issue.file}\u0000${issue.rule}`;
    const bucket = buckets.get(id);
    if (bucket) bucket.push(issue);
    else buckets.set(id, [issue]);
  }

  const groups: IssueGroup[] = [];
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => a.startLine - b.startLine || a.key.localeCompare(b.key));
    let current: ScoutIssue[] = [];
    let lines = 0;
    const flush = () => {
      if (current.length > 0) groups.push(makeGroup(options.projectKey, current, lines));
      current = [];
      lines = 0;
    };
    for (const issue of bucket) {
      if (issue.lines > rules.maxLinesPerGroup) {
        rejected.push({ issueKeys: [issue.key], reason: `needs ${issue.lines} lines, over the cap of ${rules.maxLinesPerGroup}` });
        continue;
      }
      if (lines + issue.lines > rules.maxLinesPerGroup) flush();
      current.push(issue);
      lines += issue.lines;
    }
    flush();
  }

  const kept: IssueGroup[] = [];
  for (const group of groups) {
    if (group.files.length > rules.maxFilesPerGroup) {
      rejected.push({ issueKeys: group.issueKeys, reason: `touches ${group.files.length} files, over the cap of ${rules.maxFilesPerGroup}` });
    } else if (options.isHandled?.(group.key)) {
      rejected.push({ issueKeys: group.issueKeys, reason: "group already handled" });
    } else {
      kept.push(group);
    }
  }
  kept.sort((a, b) => a.files[0]!.localeCompare(b.files[0]!) || a.rule.localeCompare(b.rule) || a.issues[0]!.startLine - b.issues[0]!.startLine);
  const last = options.deprioritized;
  if (last !== undefined) kept.sort((a, b) => Number(last(a.rule)) - Number(last(b.rule)));
  return { groups: kept, rejected };
}

function makeGroup(projectKey: string, issues: ScoutIssue[], lines: number): IssueGroup {
  const files = [...new Set(issues.map((i) => i.file))];
  const rule = issues[0]!.rule;
  const issueKeys = issues.map((i) => i.key);
  return { key: groupKey(projectKey, files, rule, issueKeys), rule, files, issueKeys, lines, issues };
}

export const TRIAGE_TOOL_NAME = "triage_pick_issues";

export type TriageToolOutput = TriageResult & { target: string; projectKey: string; enqueued: number; /** Rules whose groups were put last because of the playbook. */ deprioritizedRules: string[] };

/** What Triage needs from the playbook: learn from the groups that finished, and say which rules to leave for last. */
export type TriagePlaybook = Pick<Playbook, "sync" | "isDeprioritized">;

/**
 * The workflow tool around `triage`. It records each new group as `queued` in the ledger.
 * Re-running it on the same input enqueues nothing new, so a resume cannot duplicate work.
 */
export function createTriageTool(rules: Rules, ledger: FileGroupLedger, playbook?: TriagePlaybook) {
  return tool({
    name: TRIAGE_TOOL_NAME,
    description: "Pick the safe SonarQube issues, group them by file and rule, and queue the groups.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string" },
        projectKey: { type: "string" },
        issues: { type: "array", items: { type: "object" } },
      },
      required: ["target", "projectKey", "issues"],
    },
    annotations: { idempotent: true },
    mutating: true,
    execute: async ({ target, projectKey, issues }: { target: string; projectKey: string; issues: JsonValue }) => {
      // What the groups of earlier passes taught the playbook counts before this pass picks its work.
      await playbook?.sync(ledger.list());
      const result = triage(issues as unknown as ScoutIssue[], rules, {
        projectKey,
        isHandled: (key) => {
          const existing = ledger.get(key);
          return existing !== undefined && existing.state !== "queued";
        },
        ...(playbook === undefined ? {} : { deprioritized: (rule: string) => playbook.isDeprioritized(rule) }),
      });
      let enqueued = 0;
      for (const g of result.groups) {
        const issues = g.issues.map((i) => ({ key: i.key, startLine: i.startLine, endLine: i.endLine, message: i.message }));
        if (ledger.enqueue({ key: g.key, target, rule: g.rule, files: g.files, issueKeys: g.issueKeys, lines: g.lines, issues })) enqueued++;
      }
      const deprioritizedRules = playbook === undefined ? [] : [...new Set(result.groups.map((g) => g.rule).filter((r) => playbook.isDeprioritized(r)))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const output: TriageToolOutput = { ...result, target, projectKey, enqueued, deprioritizedRules };
      return output as unknown as JsonValue;
    },
  });
}
