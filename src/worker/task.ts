import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Rules } from "../config/rules.js";
import type { GroupRecord } from "../state/ledger.js";

export type Guideline = { name: string; text: string; truncated: boolean };

const GUIDELINE_FILES = ["AGENTS.md", "CONTRIBUTING.md", ".github/CONTRIBUTING.md", "docs/CONTRIBUTING.md"];

/** Characters of each guideline file passed to the worker. */
export const GUIDELINE_MAX_CHARS = 3000;

/** The target's AGENTS.md / CONTRIBUTING.md from the worktree, each trimmed. A file that is missing or unreadable is skipped. */
export function readGuidelines(worktree: string, maxChars: number = GUIDELINE_MAX_CHARS): Guideline[] {
  const found: Guideline[] = [];
  for (const name of GUIDELINE_FILES) {
    const path = join(worktree, name);
    if (!existsSync(path)) continue;
    let text: string;
    try {
      text = readFileSync(path, "utf8").trim();
    } catch {
      continue;
    }
    if (text === "") continue;
    found.push({ name, text: text.slice(0, maxChars), truncated: text.length > maxChars });
  }
  return found;
}

export type TaskInput = {
  repo: string;
  branch: string;
  group: Pick<GroupRecord, "rule" | "files" | "issueKeys" | "issues">;
  /** Human name of the Sonar rule, when known. */
  ruleName?: string;
  guidelines: Guideline[];
  rules: Pick<Rules, "maxLinesPerGroup" | "maxFilesPerGroup">;
  /** Set when the Verifier sends a failed fix back: why it failed and which retry this is (1 or 2). */
  retry?: { reason: string; attempt: number };
  /** From the playbook: why earlier groups of this rule were turned down (newest last). */
  hints?: string[];
  /** From the playbook: files of the group that earlier fixes broke. */
  fragileFiles?: string[];
  /** The Fixer's non-interactive answer to a question the worker asked, when it asked one. */
  autoAnswer?: string;
};

/** The prompt sent to the worker: the issues, the limits, the target's own rules, and the RESULT line to end with. */
export function buildTask(input: TaskInput): string {
  const { group } = input;
  const issues =
    group.issues === undefined || group.issues.length === 0
      ? group.issueKeys.map((key, i) => `${i + 1}. issue ${key} in ${group.files.join(", ")} (details were not saved; find it with the rule description)`)
      : group.issues.map((issue, i) => {
          const range = issue.endLine > issue.startLine ? `${issue.startLine}-${issue.endLine}` : `${issue.startLine}`;
          return `${i + 1}. ${group.files[0] ?? "?"}:${range} — ${issue.message} (issue ${issue.key})`;
        });
  const lines = [
    `Fix SonarQube Cloud issues in the repository ${input.repo} (branch ${input.branch}). Your working directory is a git worktree of it.`,
    "",
    `Rule: ${group.rule}${input.ruleName === undefined ? "" : ` — ${input.ruleName}`}`,
    `Files: ${group.files.join(", ")}`,
    "Issues to fix (exactly these, nothing else):",
    ...issues,
    "",
    "Rules for this change:",
    "- Make the smallest correct change that resolves exactly these issues.",
    `- Change at most ${input.rules.maxLinesPerGroup} lines in at most ${input.rules.maxFilesPerGroup} files, and only the files listed above.`,
    "- Never silence a rule without improving the code: no == for ===, no unused variable or dummy call added to look used, no shorter way that changes what the code does. If the only way to make the warning go away is one of these, change nothing and answer could_not_fix instead.",
    "- Do not change public APIs.",
    "- Do not change lockfiles, configuration files, anything under .github/ or scripts/.",
    "- Do not run installs (npm, pnpm, yarn or any package manager install); the dependencies are not available and are not needed.",
    "- Do not commit, push or create branches; leave your edit in the working tree.",
    "- Follow the repository's own rules, quoted below.",
  ];
  if (input.retry !== undefined) {
    lines.push(
      "",
      `Your earlier fix is committed in this worktree (HEAD). An independent verifier rejected it (retry ${input.retry.attempt} of 2). The exact reason:`,
      "--- reason ---",
      input.retry.reason,
      "--- end reason ---",
      "Correct exactly this problem on top of the current files. The Sonar issues listed above must still be resolved, with the same limits. Leave your edit uncommitted; the verifier amends the commit.",
    );
  }
  if (input.hints !== undefined && input.hints.length > 0) {
    lines.push("", "Notes from earlier nights: fixes for this rule were turned down for these reasons. Do not repeat these mistakes:", ...input.hints.map((h) => `- ${h}`));
  }
  if (input.fragileFiles !== undefined && input.fragileFiles.length > 0) {
    lines.push("", `Earlier fixes in these files broke tests or were rejected, so be extra careful: ${input.fragileFiles.join(", ")}.`);
  }
  if (input.autoAnswer !== undefined) lines.push("", input.autoAnswer);
  if (input.guidelines.length === 0) {
    lines.push("", "The repository has no AGENTS.md or CONTRIBUTING.md.");
  }
  for (const g of input.guidelines) {
    lines.push("", `--- ${g.name}${g.truncated ? " (trimmed)" : ""} ---`, g.text, `--- end ${g.name} ---`);
  }
  lines.push(
    "",
    "End your answer with exactly one line, and nothing after it:",
    "RESULT: fixed — <one-sentence reason>",
    "or, when you could not fix them safely within these rules:",
    "RESULT: could_not_fix — <one-sentence reason>",
  );
  return lines.join("\n");
}

/** A tiny prompt to find out whether the primary worker answers again. */
export const PROBE_PROMPT = "Reply with the single word OK. Do not read or change any files.";
