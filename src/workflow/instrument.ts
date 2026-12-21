import type { ToolDefinition } from "@future-agi/omega-core";
import type { RunLogger } from "../log/run-logger.js";

/** The target the shift is working on, read by instrumented tools when they log. */
export type RunContext = { target: string };

export type Described = { issueKeys?: string[]; detail?: string; openIssues?: number };

/** Wraps a tool so every call is logged with its agent, target, outcome and duration. */
export function instrument<T extends ToolDefinition>(
  definition: T,
  options: { logger: RunLogger; ctx: RunContext; agent: string; describe?: (output: unknown) => Described; /** Runs after the call is logged, for extra lines. */ after?: (output: unknown) => void },
): T {
  const execute = definition.execute.bind(definition) as (input: never, context: never) => unknown;
  const wrapped = async (input: never, context: never) => {
    const started = performance.now();
    try {
      const output = await execute(input, context);
      options.logger.log({
        agent: options.agent,
        target: options.ctx.target,
        step: definition.name,
        outcome: "ok",
        durationMs: Math.round(performance.now() - started),
        ...(options.describe?.(output) ?? {}),
      });
      options.after?.(output);
      return output;
    } catch (error) {
      options.logger.log({
        agent: options.agent,
        target: options.ctx.target,
        step: definition.name,
        outcome: "error",
        durationMs: Math.round(performance.now() - started),
        detail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  };
  return { ...definition, execute: wrapped } as unknown as T;
}
