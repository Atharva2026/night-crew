import { STEP_COUNT, stepNumber, type StepName } from "./steps.js";

/** Thrown by the narrator after the Nth step line when a test asks for a simulated kill. Nothing catches it but the demo runner. */
export class DemoInterrupted extends Error {
  constructor(readonly after: number) {
    super(`simulated kill after step ${after}`);
    this.name = "DemoInterrupted";
  }
}

export type StepStatus = "ok" | "REJECTED" | "retry" | "GAVE UP";

export type NarratorOptions = {
  out: (line: string) => void;
  /** Where an issue stands: its 1-based position and the number of issues. Undefined for an unknown group. */
  position: (key: string) => { issue: number; total: number } | undefined;
  /** Pause after every step line, so a person has time to pull the plug. */
  pauseMs: number;
  sleep?: (ms: number) => Promise<void>;
  /** Tests: stop (as if killed) after this many step lines of this run. */
  stopAfter?: number;
};

/** What the crew's agents call to say a step is done: one line each, then a pause. */
export type Stage = { report(key: string, step: StepName, status: StepStatus, text: string): Promise<void> };

/** Prints the step lines (`[issue 3/6] step 4/6 VERIFY ...`), paces them and, for a test, cuts the run short. */
export class Narrator implements Stage {
  private lines = 0;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: NarratorOptions) {
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Step lines printed in this run. */
  get count(): number {
    return this.lines;
  }

  async report(key: string, step: StepName, status: StepStatus, text: string): Promise<void> {
    const at = this.options.position(key);
    const issue = at === undefined ? "[issue ?/?]" : `[issue ${at.issue}/${at.total}]`;
    this.options.out(`${issue} step ${stepNumber(step)}/${STEP_COUNT} ${step.padEnd(8)} ${status.padEnd(8)} ${text}`);
    this.lines++;
    if (this.options.pauseMs > 0) await this.sleep(this.options.pauseMs);
    if (this.options.stopAfter !== undefined && this.lines >= this.options.stopAfter) throw new DemoInterrupted(this.lines);
  }
}
