import { describe, expect, it } from "vitest";
import { buildWorkerArgs } from "../src/worker/profile.js";
import { buildTask } from "../src/worker/task.js";
import { PRIMARY } from "./fixer-helpers.js";
import { rules } from "./helpers.js";

const input = { worktree: "/w/t/k", prompt: "do it", answerPath: "/w/t/k.answer.md" };

describe("worker sessions", () => {
  it("names the Tirion session so a Verifier retry resumes it", () => {
    const args = buildWorkerArgs(PRIMARY, { ...input, sessionId: "nc-k-primary" });
    expect(args.slice(args.indexOf("--session-id"), args.indexOf("--prompt"))).toEqual(["--session-id", "nc-k-primary", "--resume-existing"]);
    expect(buildWorkerArgs(PRIMARY, input)).not.toContain("--session-id");
  });

  it("does not pass a session to Claude Code", () => {
    expect(buildWorkerArgs({ ...PRIMARY, kind: "claude-code" }, { ...input, sessionId: "x" })).not.toContain("--session-id");
  });
});

describe("buildTask for a retry", () => {
  const base = { repo: "a/b", branch: "main", group: { rule: "typescript:S7773", files: ["a.ts"], issueKeys: ["i1"] }, guidelines: [], rules };

  it("carries the exact reason the Verifier gave", () => {
    const prompt = buildTask({ ...base, retry: { reason: "tests fail: src/x.test.ts > y", attempt: 2 } });
    expect(prompt).toContain("retry 2 of 2");
    expect(prompt).toContain("--- reason ---\ntests fail: src/x.test.ts > y\n--- end reason ---");
    expect(prompt).toContain("Leave your edit uncommitted");
  });

  it("has no retry section on a first attempt", () => {
    expect(buildTask(base)).not.toContain("independent verifier");
  });
});
