import type { RunLogger } from "../log/run-logger.js";
import type { ShiftControl } from "../shift.js";

/** The slice of `process` the signal handlers use; tests pass a fake. */
export type SignalProcess = {
  once(signal: NodeJS.Signals, handler: () => void): unknown;
  off(signal: NodeJS.Signals, handler: () => void): unknown;
  exit(code: number): unknown;
};

const SIGNALS: { name: NodeJS.Signals; code: number }[] = [
  { name: "SIGINT", code: 130 },
  { name: "SIGTERM", code: 143 },
];

/**
 * On SIGINT or SIGTERM: tells the guard (so every wait and loop stops), logs the end of the shift, runs the
 * Reporter so the night's report holds what is known, then exits with the conventional code (130, 143). A group in
 * flight stays in its saved step and resumes on the next start. Returns a function that removes the handlers.
 */
export function installSignalReporter(options: { proc: SignalProcess; logger: RunLogger; control: ShiftControl; report: () => Promise<unknown>; unlock?: () => void }): () => void {
  const { proc, logger, control } = options;
  let handling = false;
  const handlers = SIGNALS.map(({ name, code }) => {
    const handler = () => {
      if (handling) return;
      handling = true;
      void (async () => {
        const detail = `received ${name}`;
        if (control.guard === undefined) logger.log({ agent: "guard", target: "-", step: "signal", outcome: "stopped", detail });
        else control.guard.requestStop(detail);
        try {
          options.unlock?.();
        } catch {
          // a lock that cannot be removed is stale once this process exits
        }
        logger.log({ agent: "shift", target: "-", step: "shift_end", outcome: "signal", detail });
        try {
          await options.report();
        } catch (error) {
          logger.log({ agent: "reporter", target: "-", step: "report_written", outcome: "error", detail: error instanceof Error ? error.message : String(error) });
        }
        proc.exit(code);
      })();
    };
    proc.once(name, handler);
    return { name, handler };
  });
  return () => {
    for (const { name, handler } of handlers) proc.off(name, handler);
  };
}
