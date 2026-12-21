import { createShellSubagentProfile } from "@future-agi/omega-core";
import type { Config } from "../config/env.js";

/**
 * The model provider switch. Phase 0 has no model step; this is the seam where later phases
 * pick how a model-backed step runs. `cli` runs a supervised command worker and needs no API key.
 */
export type ModelSelection =
  | { kind: "cli"; worker: "tirion" | "claude-code"; command: string; promptArgs: string[] }
  | { kind: "anthropic"; apiKeyConfigured: boolean }
  | { kind: "ollama"; baseUrl: string };

export function selectModel(config: Pick<Config, "provider" | "cliWorker" | "ollamaBaseUrl" | "anthropicApiKeyConfigured">): ModelSelection {
  switch (config.provider) {
    case "anthropic":
      return { kind: "anthropic", apiKeyConfigured: config.anthropicApiKeyConfigured };
    case "ollama":
      return { kind: "ollama", baseUrl: config.ollamaBaseUrl };
    case "cli":
      return config.cliWorker === "tirion"
        ? { kind: "cli", worker: "tirion", command: "tirion", promptArgs: ["--prompt"] }
        : { kind: "cli", worker: "claude-code", command: "claude", promptArgs: ["-p"] };
  }
}

/** Builds the Omega subagent profile for a command worker. Other providers need code that phase 0 does not ship. */
export function buildWorkerProfile(selection: ModelSelection, options: { prompt: string; cwd?: string; timeoutMs?: number }) {
  if (selection.kind !== "cli") {
    throw new Error(`model provider "${selection.kind}" is reserved for a later phase; use MODEL_PROVIDER=cli`);
  }
  return createShellSubagentProfile({
    id: `night-crew-${selection.worker}`,
    name: `night-crew ${selection.worker} worker`,
    command: selection.command,
    args: [...selection.promptArgs, options.prompt],
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}
