import { readJsonOr, writeJsonAtomic } from "../state/json-file.js";

/** What the worker pool remembers between groups and across restarts (state/worker.json). */
export type WorkerState = {
  /** The profile that takes the next attempt: "primary" or "fallback". */
  active: "primary" | "fallback";
  /** Transient failures in a row on the active profile. */
  consecutiveTransient: number;
  /** Position in the backoff schedule; resets after a success. */
  backoffIndex: number;
  /** Epoch ms before which no attempt starts. */
  nextAttemptAt?: number;
  /** Epoch ms of the last primary probe (or of the switch), while on the fallback. */
  lastProbeAt?: number;
  switchedAt?: number;
  switchReason?: string;
};

const FRESH: WorkerState = { active: "primary", consecutiveTransient: 0, backoffIndex: 0 };

/** Persisted worker-pool state: waiting, backoff and fallback survive a restart without a human. */
export class WorkerStateStore {
  private state: WorkerState;

  constructor(private readonly path: string) {
    const loaded = readJsonOr<Partial<WorkerState>>(path, () => ({})).value;
    this.state = { ...FRESH, ...(loaded.active === "fallback" ? { active: "fallback" as const } : {}) };
    if (typeof loaded.consecutiveTransient === "number") this.state.consecutiveTransient = loaded.consecutiveTransient;
    if (typeof loaded.backoffIndex === "number") this.state.backoffIndex = loaded.backoffIndex;
    for (const field of ["nextAttemptAt", "lastProbeAt", "switchedAt"] as const) {
      if (typeof loaded[field] === "number") this.state[field] = loaded[field];
    }
    if (typeof loaded.switchReason === "string") this.state.switchReason = loaded.switchReason;
  }

  get(): Readonly<WorkerState> {
    return this.state;
  }

  /** Merges a patch and saves. A field set to undefined is cleared. */
  update(patch: { [K in keyof WorkerState]?: WorkerState[K] | undefined }): WorkerState {
    const next: Record<string, unknown> = { ...this.state };
    for (const [field, value] of Object.entries(patch)) {
      if (value === undefined) delete next[field];
      else next[field] = value;
    }
    this.state = next as WorkerState;
    writeJsonAtomic(this.path, this.state);
    return this.state;
  }
}
