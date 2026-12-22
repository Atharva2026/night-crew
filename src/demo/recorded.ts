import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { GitRunner } from "../git/runner.js";
import type { FetchLike } from "../sonar/client.js";
import type { FileGroupLedger } from "../state/ledger.js";
import type { WorkerRunner, WorkerSpec } from "../worker/profile.js";

/** What the demo says on every fix that a recorded patch made. Never worded as if a model did it. */
export const RECORDED_FIX_NOTE = "fix: recorded patch (offline demo, no model)";

/** The worker the ledger and the logs name when a recorded patch made the fix. */
export const RECORDED_WORKER: WorkerSpec = {
  id: "demo",
  kind: "tirion",
  command: "recorded-patch",
  baseArgs: [],
  extraArgs: [],
  model: "none (recorded patch)",
  timeoutMs: 60_000,
  needsOllama: false,
};

/** True for a worker that is the recorded-patch stand-in, not a model. */
export const isRecordedWorker = (worker: { id: string } | undefined): boolean => worker?.id === RECORDED_WORKER.id;

const notFound = { ok: false, status: 404, statusText: "not recorded", json: async () => ({}) };

/**
 * A `fetch` that answers SonarQube's `/api/issues/search` from the recorded response file and nothing else.
 * It is handed to the real `SonarClient`, so the recorded issues go through the same paging and parsing code
 * as a live fetch; no socket is ever opened.
 */
export function recordedSonarFetch(file: string): FetchLike {
  return async (url) => {
    if (new URL(url).pathname !== "/api/issues/search") return notFound;
    const body: unknown = JSON.parse(readFileSync(file, "utf8"));
    return { ok: true, status: 200, json: async () => body };
  };
}

/** The offline demo's `fetch`: any call is a bug, so it fails loudly. */
export const offlineFetch: FetchLike = async (url) => {
  throw new Error(`the offline demo never uses the network (${url})`);
};

/** For `--live`: the only address the crew may reach is the local Ollama server of the fallback worker. */
export function localOnlyFetch(allowedBase: string): FetchLike {
  return async (url, init) => {
    if (!url.startsWith(allowedBase)) throw new Error(`the demo only reaches ${allowedBase}, not ${url}`);
    return fetch(url, init);
  };
}

/** `<issue key>.patch` for the first attempt, `<issue key>.retry.patch` for the retry the Verifier asks for. */
export function patchFile(patchesDir: string, issueKey: string, retry: boolean): string {
  return join(patchesDir, `${issueKey}${retry ? ".retry" : ""}.patch`);
}

/**
 * The default Fixer worker: instead of a model it applies the recorded patch of the group's issue with `git apply`
 * in the group's worktree, then answers in the format of a real worker (`RESULT: fixed`). The Fixer around it is the
 * real one: it enforces the caps, commits and saves its checkpoints exactly as it does for a model.
 */
export function recordedPatchRunner(deps: { patchesDir: string; ledger: Pick<FileGroupLedger, "get">; git: GitRunner }): WorkerRunner {
  return async (input) => {
    const started = performance.now();
    const failed = (stderr: string) => ({ status: "failed" as const, exitCode: 1, stdout: "", stderr, answer: "", durationMs: Math.round(performance.now() - started) });
    const record = deps.ledger.get(input.key);
    const issueKey = record?.issueKeys[0];
    if (record === undefined || issueKey === undefined) return failed(`no group ${input.key} to fix`);
    const retry = record.retry !== undefined;
    const file = patchFile(deps.patchesDir, issueKey, retry);
    if (!existsSync(file)) return failed(`no recorded ${retry ? "retry " : ""}patch for ${issueKey} (${file})`);
    try {
      await deps.git(["apply", "--whitespace=nowarn", file], { cwd: input.worktree });
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error));
    }
    const answer = `${RECORDED_FIX_NOTE}\nRESULT: fixed — applied the recorded ${retry ? "retry " : ""}patch for ${issueKey}`;
    return { status: "succeeded", exitCode: 0, stdout: answer, stderr: "", answer, durationMs: Math.round(performance.now() - started) };
  };
}
