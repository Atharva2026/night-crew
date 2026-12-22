import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readJsonOr, writeJsonAtomic } from "./json-file.js";

/** Where one target's passes stand. A pass that was started and not finished is resumed, never numbered again. */
export type PassCursor = { n: number; done: boolean };

export type NightDoc = {
  date: string;
  startedAt: string;
  /** `running` until the night ends for good (the budget or the wall clock). A kill, a signal or a breaker stop leaves it running. */
  status: "running" | "finished";
  endReason?: string;
  /** How many times the night was started again after the first start. */
  restarts: number;
  /** Epoch ms when the sleeping loop wakes. Persisted so a restart goes on with the same schedule. */
  nextWakeAt?: number;
  wakeReason?: string;
  rounds: number;
  completedPasses: number;
  passes: Record<string, PassCursor>;
};

const fileFor = (stateDir: string, date: string): string => join(stateDir, `night-${date}.json`);

/**
 * The newest night that has not ended for good and started less than `maxAgeMs` ago, so a restart without `--date`
 * continues it (the date of a night that runs past midnight is the one it started on).
 */
export function activeNightDate(stateDir: string, now: number, maxAgeMs: number): string | undefined {
  if (!existsSync(stateDir)) return undefined;
  let best: { date: string; at: number } | undefined;
  for (const name of readdirSync(stateDir)) {
    const match = /^night-(\d{4}-\d{2}-\d{2}(?:-[\w-]+)?)\.json$/.exec(name);
    if (match === null) continue;
    const doc = readJsonOr<Partial<NightDoc>>(join(stateDir, name), () => ({})).value;
    const at = Date.parse(doc.startedAt ?? "");
    if (doc.status !== "running" || !Number.isFinite(at) || now - at >= maxAgeMs) continue;
    if (best === undefined || at > best.at) best = { date: match[1]!, at };
  }
  return best?.date;
}

/** The unattended night's own state (state/night-<date>.json): its schedule, its pass numbers and whether it was cut short. */
export class NightState {
  private doc: NightDoc;
  /** The document as the previous process left it, or undefined on the first start of the night. */
  readonly previous: Readonly<NightDoc> | undefined;

  constructor(
    private readonly stateDir: string,
    readonly date: string,
    private readonly now: () => number = Date.now,
  ) {
    const path = fileFor(stateDir, date);
    const loaded = existsSync(path) ? readJsonOr<Partial<NightDoc>>(path, () => ({})).value : undefined;
    const valid = loaded !== undefined && typeof loaded.startedAt === "string" && loaded.passes !== undefined && typeof loaded.passes === "object";
    this.previous = valid ? { ...(loaded as NightDoc) } : undefined;
    const fresh: NightDoc = { date, startedAt: new Date(this.now()).toISOString(), status: "running", restarts: 0, rounds: 0, completedPasses: 0, passes: {} };
    this.doc = valid ? { ...fresh, ...(loaded as NightDoc), passes: { ...(loaded as NightDoc).passes } } : fresh;
  }

  /** True when an earlier process started this night and it did not finish: this start continues it. */
  get resumed(): boolean {
    return this.previous !== undefined && this.previous.status === "running";
  }

  get(): Readonly<NightDoc> {
    return this.doc;
  }

  /** Marks the night running (again) and counts the restart. */
  begin(): void {
    if (this.resumed) this.doc.restarts += 1;
    this.doc.status = "running";
    delete this.doc.endReason;
    this.save();
  }

  /** The pass number to run for a target: the unfinished one when there is one, else the next. */
  nextPass(slug: string): number {
    const cursor = this.doc.passes[slug];
    const n = cursor === undefined ? 1 : cursor.done ? cursor.n + 1 : cursor.n;
    this.doc.passes[slug] = { n, done: false };
    this.save();
    return n;
  }

  completePass(slug: string): void {
    const cursor = this.doc.passes[slug];
    if (cursor === undefined || cursor.done) return;
    cursor.done = true;
    this.doc.completedPasses += 1;
    this.save();
  }

  startRound(): number {
    this.doc.rounds += 1;
    this.save();
    return this.doc.rounds;
  }

  setWake(at: number | undefined, reason?: string): void {
    if (at === undefined) {
      delete this.doc.nextWakeAt;
      delete this.doc.wakeReason;
    } else {
      this.doc.nextWakeAt = at;
      if (reason !== undefined) this.doc.wakeReason = reason;
    }
    this.save();
  }

  finish(reason: string): void {
    this.doc.status = "finished";
    this.doc.endReason = reason;
    delete this.doc.nextWakeAt;
    this.save();
  }

  private save(): void {
    writeJsonAtomic(fileFor(this.stateDir, this.date), this.doc);
  }
}
