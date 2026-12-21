import { execFile } from "node:child_process";

export type GitOptions = { cwd?: string; /** Extra environment variables for this call, such as the commit identity. */ env?: Record<string, string> };

/** Runs `git <args>` and resolves with stdout. A non-zero exit rejects with a `GitError`. */
export type GitRunner = (args: string[], options?: GitOptions) => Promise<string>;

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly stderr: string,
    readonly exitCode: number | string | undefined,
  ) {
    super(`git ${args.join(" ")} failed${exitCode === undefined ? "" : ` (${exitCode})`}: ${stderr.trim() || "no output"}`);
    this.name = "GitError";
  }
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/** The real runner. Never prompts for credentials, so an unattended run fails fast instead of hanging. */
export function createGitRunner(timeoutMs: number = DEFAULT_TIMEOUT_MS): GitRunner {
  return (args, options = {}) =>
    new Promise((resolve, reject) => {
      execFile(
        "git",
        args,
        {
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          env: { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: "0" },
          maxBuffer: 64 * 1024 * 1024,
          timeout: timeoutMs,
        },
        (error, stdout, stderr) => {
          if (error === null) return resolve(stdout);
          const code = (error as NodeJS.ErrnoException & { code?: number | string }).code;
          reject(new GitError(args, stderr || error.message, code));
        },
      );
    });
}
