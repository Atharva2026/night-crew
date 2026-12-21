import { tool, type JsonValue } from "@future-agi/omega-core";
import type { OpenIssues, SonarIssue } from "../sonar/client.js";

/** An issue reduced to what Triage and the Fixer need. */
export type ScoutIssue = {
  key: string;
  rule: string;
  /** Repo-relative path (the project key prefix is stripped). */
  file: string;
  startLine: number;
  endLine: number;
  /** Lines the issue spans; 1 when Sonar gives no range. */
  lines: number;
  message: string;
};

export type ScoutResult = {
  projectKey: string;
  total: number;
  truncated: boolean;
  /** Issues dropped because they have no file (project-level issues). */
  dropped: number;
  issues: ScoutIssue[];
};

export type IssueSource = { fetchOpenIssues(projectKey: string): Promise<OpenIssues> };

export function normalizeIssue(projectKey: string, issue: SonarIssue): ScoutIssue | undefined {
  const prefix = `${projectKey}:`;
  if (!issue.component.startsWith(prefix) || issue.component.length === prefix.length) return undefined;
  const range = issue.textRange;
  const startLine = range?.startLine ?? issue.line ?? 0;
  const endLine = range?.endLine ?? startLine;
  return {
    key: issue.key,
    rule: issue.rule,
    file: issue.component.slice(prefix.length),
    startLine,
    endLine,
    lines: range ? Math.max(1, endLine - startLine + 1) : 1,
    message: issue.message,
  };
}

/** Scout: fetch the open issues of one SonarQube project. Deterministic, no model. */
export async function scout(source: IssueSource, projectKey: string): Promise<ScoutResult> {
  const open = await source.fetchOpenIssues(projectKey);
  const issues: ScoutIssue[] = [];
  let dropped = 0;
  for (const raw of open.issues) {
    const issue = normalizeIssue(projectKey, raw);
    if (issue) issues.push(issue);
    else dropped++;
  }
  return { projectKey, total: open.total, truncated: open.truncated, dropped, issues };
}

export const SCOUT_TOOL_NAME = "scout_fetch_issues";

/** The workflow tool wrapping `scout`. Errors surface as a failed tool result. */
export function createScoutTool(source: IssueSource, onFetch?: (result: ScoutResult) => void) {
  return tool({
    name: SCOUT_TOOL_NAME,
    description: "Fetch the open SonarQube Cloud issues of a project.",
    inputSchema: { projectKey: "string" },
    annotations: { readOnly: true, idempotent: true, openWorld: true },
    execute: async ({ projectKey }: { projectKey: string }) => {
      const result = await scout(source, projectKey);
      onFetch?.(result);
      return result as unknown as JsonValue;
    },
  });
}
