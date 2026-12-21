import { readJsonOr, writeJsonAtomic } from "./json-file.js";

export type GroupState = "queued" | "fixing" | "verifying" | "pr_open" | "rejected" | "gave_up" | "skipped";

export type GroupRecord = {
  /** Idempotency key: stable for the same project, files, rule and issues. */
  key: string;
  target: string;
  rule: string;
  files: string[];
  issueKeys: string[];
  lines: number;
  state: GroupState;
  reason?: string;
  createdAt: string;
  updatedAt: string;
};

export type NewGroup = Pick<GroupRecord, "key" | "target" | "rule" | "files" | "issueKeys" | "lines">;

/** Legal moves. `fixing -> queued` lets a restarted shift retry work that a crash interrupted. */
export const TRANSITIONS: Record<GroupState, readonly GroupState[]> = {
  queued: ["fixing", "skipped", "rejected"],
  fixing: ["verifying", "gave_up", "rejected", "skipped", "queued"],
  verifying: ["pr_open", "rejected", "gave_up"],
  pr_open: [],
  rejected: [],
  gave_up: [],
  skipped: [],
};

export const FINAL_STATES: readonly GroupState[] = ["pr_open", "rejected", "gave_up", "skipped"];

type Doc = { groups: Record<string, GroupRecord> };

/** Group states in state/groups.json, written atomically after every change. */
export class FileGroupLedger {
  private doc: Doc;
  /** True when the file was corrupt at load and was moved aside. */
  readonly recovered: boolean;

  constructor(
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    const read = readJsonOr<Doc>(path, () => ({ groups: {} }), () => this.now().getTime());
    this.doc = read.value.groups && typeof read.value.groups === "object" ? read.value : { groups: {} };
    this.recovered = read.recovered;
  }

  get(key: string): GroupRecord | undefined {
    return this.doc.groups[key];
  }

  list(filter?: { target?: string; state?: GroupState }): GroupRecord[] {
    return Object.values(this.doc.groups).filter(
      (g) => (filter?.target === undefined || g.target === filter.target) && (filter?.state === undefined || g.state === filter.state),
    );
  }

  /** Adds the group as queued. A key already in the ledger, in any state, is left alone. Returns true when added. */
  enqueue(group: NewGroup): boolean {
    if (this.doc.groups[group.key] !== undefined) return false;
    const at = this.now().toISOString();
    this.doc.groups[group.key] = { ...group, state: "queued", createdAt: at, updatedAt: at };
    this.save();
    return true;
  }

  transition(key: string, to: GroupState, reason?: string): GroupRecord {
    const group = this.doc.groups[key];
    if (group === undefined) throw new Error(`unknown group ${key}`);
    if (!TRANSITIONS[group.state].includes(to)) throw new Error(`illegal transition ${group.state} -> ${to} for ${key}`);
    group.state = to;
    group.updatedAt = this.now().toISOString();
    if (reason === undefined) delete group.reason;
    else group.reason = reason;
    this.save();
    return group;
  }

  private save(): void {
    writeJsonAtomic(this.path, this.doc);
  }
}
