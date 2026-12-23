import { readJsonOr, writeJsonAtomic } from "../state/json-file.js";

/** The default branch's own test and lint result, recorded once per night per target on a clean checkout. */
export type Baseline = {
  /** The night (YYYY-MM-DD) it was recorded for. */
  day: string;
  /** The commit of the default branch that was tested. */
  sha: string;
  installOk: boolean;
  installError?: string;
  testExit: number;
  testTimedOut: boolean;
  /** Ids of the tests that fail on the default branch. */
  testFailures: string[];
  lintExit: number;
  /** Lint problem lines on the default branch, without line numbers. */
  lintProblems: string[];
  /** Why the lint could not run on the default branch (exit 2 or higher and no problem lines), when that is so. Older records have none. */
  lintNotRun?: string;
  recordedAt: string;
};

type Doc = { targets: Record<string, Baseline> };

/** state/baseline.json: one entry per target, valid for the night it was recorded. */
export class BaselineStore {
  private doc: Doc;

  constructor(private readonly path: string) {
    const loaded = readJsonOr<Doc>(path, () => ({ targets: {} })).value;
    this.doc = loaded.targets && typeof loaded.targets === "object" ? loaded : { targets: {} };
  }

  /** The target's baseline for `day`, or undefined when none was recorded that night. */
  get(target: string, day: string): Baseline | undefined {
    const entry = this.doc.targets[target];
    return entry?.day === day ? entry : undefined;
  }

  put(target: string, baseline: Baseline): void {
    this.doc.targets[target] = baseline;
    writeJsonAtomic(this.path, this.doc);
  }
}
