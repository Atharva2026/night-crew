import { readJsonOr, writeJsonAtomic } from "./json-file.js";

export type FailureKind = "install" | "test_baseline" | "sonar_api" | "workflow";

export type TargetHealth = {
  consecutiveFailures: number;
  lastFailure?: FailureKind;
  unhealthy: boolean;
  /** True once the one later retry of an unhealthy target has been used. */
  retried: boolean;
};

type Doc = { targets: Record<string, TargetHealth> };

/** Consecutive-failure tracking per target, persisted so a restarted shift keeps it. */
export class HealthTracker {
  private doc: Doc;

  constructor(
    private readonly path: string,
    /** Consecutive failures that make a target unhealthy. */
    private readonly threshold = 2,
  ) {
    this.doc = readJsonOr<Doc>(path, () => ({ targets: {} })).value;
    this.doc.targets ??= {};
  }

  get(target: string): TargetHealth {
    return this.doc.targets[target] ?? { consecutiveFailures: 0, unhealthy: false, retried: false };
  }

  isUnhealthy(target: string): boolean {
    return this.get(target).unhealthy;
  }

  /** Records a failure and returns true when the target has just become (or already is) unhealthy. */
  recordFailure(target: string, kind: FailureKind): boolean {
    const h = { ...this.get(target) };
    h.consecutiveFailures += 1;
    h.lastFailure = kind;
    if (h.consecutiveFailures >= this.threshold) h.unhealthy = true;
    this.set(target, h);
    return h.unhealthy;
  }

  /** A success resets the streak. It does not clear an unhealthy flag; only `startRetry` does. */
  recordSuccess(target: string): void {
    const h = { ...this.get(target), consecutiveFailures: 0 };
    delete h.lastFailure;
    this.set(target, h);
  }

  canRetry(target: string): boolean {
    const h = this.get(target);
    return h.unhealthy && !h.retried;
  }

  /** Spends the single later retry: the target is healthy again with a clean streak. */
  startRetry(target: string): void {
    if (!this.canRetry(target)) throw new Error(`${target} has no retry left`);
    this.set(target, { consecutiveFailures: 0, unhealthy: false, retried: true });
  }

  /** Forgets the failures of a target (the unattended night tries an unhealthy target again after each wait). */
  clear(target: string): void {
    this.set(target, { consecutiveFailures: 0, unhealthy: false, retried: false });
  }

  private set(target: string, health: TargetHealth): void {
    this.doc.targets[target] = health;
    writeJsonAtomic(this.path, this.doc);
  }
}
