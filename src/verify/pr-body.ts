import type { CommandReport, GroupRecord, SonarVerdict } from "../state/ledger.js";
import { describeCounts } from "./test-output.js";

export type PrBodyInput = {
  group: Pick<GroupRecord, "issueKeys" | "issues" | "rule" | "files" | "answer" | "worker" | "commit" | "diff">;
  sonarBaseUrl: string;
  projectKey: string;
  tests?: CommandReport | undefined;
  lint?: CommandReport | undefined;
  /** Set once SonarQube has analysed the PR; otherwise the body says the analysis is pending. */
  sonar?: SonarVerdict | undefined;
  prNumber?: number | undefined;
};

/** Link to one issue in the SonarQube Cloud UI. */
export function issueLink(baseUrl: string, projectKey: string, issueKey: string): string {
  const params = new URLSearchParams({ id: projectKey, open: issueKey, issues: issueKey });
  return `${baseUrl}/project/issues?${params.toString()}`;
}

/** Link to the pull request analysis in the SonarQube Cloud UI. */
export function pullRequestLink(baseUrl: string, projectKey: string, pr: number): string {
  return `${baseUrl}/dashboard?${new URLSearchParams({ id: projectKey, pullRequest: String(pr) }).toString()}`;
}

function commandLine(label: string, report: CommandReport | undefined): string {
  if (report === undefined) return `- ${label}: not run`;
  if (report.notChecked !== undefined) return `- ${label}: \`${report.command}\` **not checked**: it could not lint (exit ${report.exitCode}): ${report.notChecked}`;
  const verdict = report.timedOut ? "timed out" : report.exitCode === 0 ? "passed" : report.newProblems.length === 0 ? "failed only as the default branch does" : "failed";
  const counts = report.total === undefined && report.passed === undefined && report.failed === undefined ? "" : `, ${describeCounts(report)}`;
  const base = report.baselineFailures > 0 ? `, ${report.baselineFailures} failure(s) also present on the default branch` : "";
  return `- ${label}: \`${report.command}\` ${verdict} in ${(report.durationMs / 1000).toFixed(1)} s${counts}${base}`;
}

/** The pull request description. Built twice: when the PR is opened, and again with the SonarQube verdict. */
export function buildPrBody(input: PrBodyInput): string {
  const { group } = input;
  const issues = group.issues ?? group.issueKeys.map((key) => ({ key, startLine: 0, endLine: 0, message: "" }));
  const lines = [
    "## SonarQube Cloud issues fixed",
    "",
    ...issues.map((i) => `- [${i.key}](${issueLink(input.sonarBaseUrl, input.projectKey, i.key)}) \`${group.rule}\`${i.message === "" ? "" : `: ${i.message}`}${i.startLine > 0 ? ` (line ${i.startLine})` : ""}`),
    "",
    `Files: ${group.files.map((f) => `\`${f}\``).join(", ")}`,
    "",
    "## Explanation",
    "",
    `RESULT: ${group.answer?.result ?? "fixed"}${group.answer?.explanation ? ` — ${group.answer.explanation}` : ""}`,
  ];
  const text = group.answer?.text?.trim();
  if (text) lines.push("", "<details><summary>Answer</summary>", "", text.slice(-2500), "", "</details>");
  lines.push("", "## Verification", "", commandLine("Tests", input.tests), commandLine("Lint", input.lint));
  const warnings = input.lint !== undefined && input.lint.exitCode === 0 && !input.lint.timedOut ? input.lint.newProblems : [];
  if (warnings.length > 0) lines.push(`- New lint warnings (not blocking): ${warnings.length}`, ...warnings.slice(0, 10).map((w) => `  - \`${w}\``));
  if (group.diff !== undefined) lines.push(`- Diff: ${group.diff.files.length} file(s), ${group.diff.lines} changed line(s)`);
  if (input.sonar === undefined) {
    lines.push("- SonarQube quality gate: analysis pending");
  } else {
    const link = input.prNumber === undefined ? "" : ` ([analysis](${pullRequestLink(input.sonarBaseUrl, input.projectKey, input.prNumber)}))`;
    lines.push(`- SonarQube quality gate: **${input.sonar.gate}**${link}`);
    lines.push(`- Original issues still open: ${input.sonar.stillOpen.length}; new issues: ${input.sonar.newIssues.length}`);
  }
  lines.push("", "## Made by", "", `Worker \`${group.worker?.id ?? "?"}\`, model \`${group.worker?.model ?? "?"}\`. Verified independently by the night-crew Verifier before this PR was marked ready for review. Nothing is merged automatically.`);
  return lines.join("\n");
}
