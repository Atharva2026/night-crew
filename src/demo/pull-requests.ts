import { existsSync, readFileSync } from "node:fs";
import { writeJsonAtomic } from "../state/json-file.js";

/** A pull request the demo "opened": a local record. Nothing is sent to GitHub. */
export type PullRequestRecord = {
  number: number;
  url: string;
  title: string;
  branch: string;
  base: string;
  commit: string;
  rule: string;
  issueKeys: string[];
  files: string[];
  body: string;
  createdAt: string;
};

export type NewPullRequest = Omit<PullRequestRecord, "number" | "url" | "createdAt">;

/** `.demo/state/pull-requests.json`, written atomically. One record per branch, so a resumed Verifier never records one twice. */
export class PullRequestStore {
  constructor(
    private readonly path: string,
    private readonly repo: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  list(): PullRequestRecord[] {
    if (!existsSync(this.path)) return [];
    try {
      const doc = JSON.parse(readFileSync(this.path, "utf8")) as { pullRequests?: PullRequestRecord[] };
      return Array.isArray(doc.pullRequests) ? doc.pullRequests : [];
    } catch {
      return [];
    }
  }

  findByBranch(branch: string): PullRequestRecord | undefined {
    return this.list().find((pr) => pr.branch === branch);
  }

  /** Records a pull request, or returns the one already recorded for the branch. `created` says which. */
  record(input: NewPullRequest): { pr: PullRequestRecord; created: boolean } {
    const existing = this.findByBranch(input.branch);
    if (existing !== undefined) return { pr: existing, created: false };
    const all = this.list();
    const number = all.length + 1;
    const pr: PullRequestRecord = { ...input, number, url: `local://${this.repo}/pull/${number}`, createdAt: this.now().toISOString() };
    writeJsonAtomic(this.path, { pullRequests: [...all, pr] });
    return { pr, created: true };
  }
}
