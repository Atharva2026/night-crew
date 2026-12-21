import { tool, type JsonValue } from "@future-agi/omega-core";
import type { FetchLike } from "../sonar/client.js";

export const GUIDELINES_TOOL_NAME = "read_guidelines";

export type Guidelines = {
  agentsMd: boolean;
  contributingMd: boolean;
  /** Set when a lookup failed for a reason other than "not found"; the flag is then false. */
  error?: string;
};

/**
 * Checks whether the target repo has an AGENTS.md or CONTRIBUTING.md on its branch. Phase 0 only
 * records the answer; the Fixer of a later phase reads and follows those files in its clone.
 */
export async function readGuidelines(fetchFn: FetchLike, repo: string, branch: string): Promise<Guidelines> {
  const result: Guidelines = { agentsMd: false, contributingMd: false };
  const errors: string[] = [];
  const check = async (file: string): Promise<boolean> => {
    try {
      const res = await fetchFn(`https://raw.githubusercontent.com/${repo}/${branch}/${file}`);
      if (res.ok) return true;
      if (res.status !== 404) errors.push(`${file}: HTTP ${res.status}`);
    } catch (error) {
      errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  };
  result.agentsMd = await check("AGENTS.md");
  result.contributingMd = await check("CONTRIBUTING.md");
  if (errors.length > 0) result.error = errors.join("; ");
  return result;
}

export function createGuidelinesTool(fetchFn: FetchLike) {
  return tool({
    name: GUIDELINES_TOOL_NAME,
    description: "Check whether the target repo has AGENTS.md and CONTRIBUTING.md.",
    inputSchema: { repo: "string", branch: "string" },
    annotations: { readOnly: true, idempotent: true, openWorld: true },
    execute: async ({ repo, branch }: { repo: string; branch: string }) =>
      (await readGuidelines(fetchFn, repo, branch)) as unknown as JsonValue,
  });
}
