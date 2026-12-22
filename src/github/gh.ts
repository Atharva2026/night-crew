import { execFile } from "node:child_process";
import { fixedPath, resolveToolBinary } from "../config/binaries.js";
import { isTransientNetworkText } from "../verify/network.js";

export type GhOptions = { cwd?: string };

/** Runs `gh <args>` and resolves with stdout. A non-zero exit rejects with a `GhError`. */
export type GhRunner = (args: string[], options?: GhOptions) => Promise<string>;

export class GhError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly stderr: string,
  ) {
    super(`gh ${args.slice(0, 3).join(" ")} failed: ${stderr.trim() || "no output"}`);
    this.name = "GhError";
  }

  /** A passing network problem or rate limit, worth retrying after a wait. */
  get transient(): boolean {
    return isTransientNetworkText(this.stderr);
  }
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

/**
 * The real runner. `gh` is resolved once to an absolute path (`ghBin`, else a fixed location); the child gets a
 * fixed PATH, never prompts, and sees only the host identity variables and a GitHub token if the host has one.
 */
export function createGhRunner(ghBin?: string, timeoutMs: number = DEFAULT_TIMEOUT_MS, source: NodeJS.ProcessEnv = process.env): GhRunner {
  const gh = resolveToolBinary("gh", ghBin);
  const env: Record<string, string> = { PATH: fixedPath(gh), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" };
  for (const name of ["HOME", "USER", "LOGNAME", "TMPDIR", "GH_TOKEN", "GITHUB_TOKEN", "GH_HOST"]) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return (args, options = {}) =>
    new Promise((resolve, reject) => {
      execFile(gh, args, { ...(options.cwd === undefined ? {} : { cwd: options.cwd }), env, maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
        if (error === null) return resolve(stdout);
        reject(new GhError(args, stderr || error.message));
      });
    });
}

export const LABEL = "night-shift";
const LABEL_COLOR = "5319e7";
const LABEL_DESCRIPTION = "Opened by the night-crew tech-debt agents";

export type PullRequest = { number: number; url: string; state: string; isDraft: boolean; title: string; labels: string[] };

export type NewPullRequest = { base: string; head: string; title: string; body: string };

function parsePr(raw: unknown): PullRequest {
  const r = raw as { number: number; url: string; state: string; isDraft: boolean; title: string; labels?: { name: string }[] };
  return { number: r.number, url: r.url, state: r.state, isDraft: r.isDraft, title: r.title, labels: (r.labels ?? []).map((l) => l.name) };
}

/** `https://github.com/o/r/pull/12` to 12. */
export function prNumberFromUrl(url: string): number | undefined {
  const last = url.trim().split("/").at(-1);
  const n = Number(last);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/**
 * The few GitHub operations the Verifier needs. Every call names the fork with `--repo`; a client for a repo that
 * is the upstream of the same target is refused at construction, so nothing can reach an upstream repo.
 */
export class GithubClient {
  constructor(
    private readonly run: GhRunner,
    private readonly repo: string,
    upstream: string,
  ) {
    if (repo.toLowerCase() === upstream.toLowerCase()) throw new Error(`refusing to use ${repo} as a pull request target: the fork and the upstream are the same repo`);
  }

  /** `gh auth status`: throws a `GhError` when gh is not signed in. */
  async authStatus(): Promise<void> {
    await this.run(["auth", "status"]);
  }

  /** The open pull request whose head is `branch`, if any. */
  async findOpenPr(branch: string): Promise<PullRequest | undefined> {
    const out = await this.run(["pr", "list", "--repo", this.repo, "--head", branch, "--state", "open", "--json", "number,url,state,isDraft,title,labels", "--limit", "10"]);
    const list = JSON.parse(out || "[]") as unknown[];
    return list.length === 0 ? undefined : parsePr(list[0]);
  }

  async viewPr(number: number): Promise<PullRequest> {
    return parsePr(JSON.parse(await this.run(["pr", "view", String(number), "--repo", this.repo, "--json", "number,url,state,isDraft,title,labels"])));
  }

  /** Creates the `night-shift` label when the fork does not have it. */
  async ensureLabel(): Promise<void> {
    const out = await this.run(["label", "list", "--repo", this.repo, "--search", LABEL, "--json", "name", "--limit", "100"]);
    if ((JSON.parse(out || "[]") as { name: string }[]).some((l) => l.name === LABEL)) return;
    try {
      await this.run(["label", "create", LABEL, "--repo", this.repo, "--color", LABEL_COLOR, "--description", LABEL_DESCRIPTION]);
    } catch (error) {
      if (!(error instanceof GhError && /already exists/i.test(error.stderr))) throw error;
    }
  }

  /** Opens a normal (non-draft) pull request with the label, so SonarQube Cloud analyses it. Returns it with its number and url. */
  async createPr(pr: NewPullRequest): Promise<{ number: number; url: string }> {
    const out = await this.run(["pr", "create", "--repo", this.repo, "--base", pr.base, "--head", pr.head, "--title", pr.title, "--body", pr.body, "--label", LABEL]);
    const url = out.trim().split("\n").at(-1) ?? "";
    const number = prNumberFromUrl(url);
    if (number === undefined) throw new Error(`gh pr create printed no pull request url: ${out.trim().slice(0, 200)}`);
    return { number, url };
  }

  async editBody(number: number, body: string): Promise<void> {
    await this.run(["pr", "edit", String(number), "--repo", this.repo, "--body", body, "--add-label", LABEL]);
  }

  async markReady(number: number): Promise<void> {
    await this.run(["pr", "ready", String(number), "--repo", this.repo]);
  }

  /** Closes a pull request without a comment (the first half of a close-and-reopen). */
  async closeQuietly(number: number): Promise<void> {
    await this.run(["pr", "close", String(number), "--repo", this.repo]);
  }

  /** Reopens a closed pull request: a PR event, which SonarQube Cloud analyses (it ignores ready-for-review). */
  async reopen(number: number): Promise<void> {
    await this.run(["pr", "reopen", String(number), "--repo", this.repo]);
  }

  /** Closes a pull request with a comment; the remote branch is deleted by the caller with git. */
  async close(number: number, comment: string): Promise<void> {
    await this.run(["pr", "close", String(number), "--repo", this.repo, "--comment", comment]);
  }
}
