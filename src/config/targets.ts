import { readFileSync } from "node:fs";

export type Target = {
  priority: number;
  /** Fork the crew pushes to, "owner/name". Also the target's display name. */
  repo: string;
  upstream: string;
  sonarProjectKey: string;
  branch: string;
  install: string;
  test: string;
  lint: string;
};

export type TargetsFile = { organization: string; targets: Target[] };

const STRING_FIELDS = ["repo", "upstream", "sonarProjectKey", "branch", "install", "test", "lint"] as const;

function parseTarget(raw: unknown, index: number): Target {
  if (typeof raw !== "object" || raw === null) throw new Error(`targets[${index}] must be an object`);
  const record = raw as Record<string, unknown>;
  if (typeof record.priority !== "number" || !Number.isFinite(record.priority)) {
    throw new Error(`targets[${index}].priority must be a number`);
  }
  const out: Record<string, string | number> = { priority: record.priority };
  for (const field of STRING_FIELDS) {
    const value = record[field];
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`targets[${index}].${field} must be a non-empty string`);
    }
    out[field] = value;
  }
  return out as unknown as Target;
}

/** Parses and validates targets JSON; targets come back in priority order (lowest number first). */
export function parseTargets(json: string): TargetsFile {
  const data: unknown = JSON.parse(json);
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("targets file must be an object");
  const { organization, targets } = data as { organization?: unknown; targets?: unknown };
  if (typeof organization !== "string" || organization === "") throw new Error("organization must be a non-empty string");
  if (!Array.isArray(targets) || targets.length === 0) throw new Error("targets must be a non-empty array");
  const parsed = targets.map((raw, index) => parseTarget(raw, index)).sort((a, b) => a.priority - b.priority);
  const names = new Set(parsed.map((t) => t.repo));
  if (names.size !== parsed.length) throw new Error("target repos must be unique");
  return { organization, targets: parsed };
}

export function loadTargets(path: string): TargetsFile {
  return parseTargets(readFileSync(path, "utf8"));
}

/** A filesystem- and key-safe slug of a repo name. */
export function targetSlug(target: Pick<Target, "repo">): string {
  return target.repo.replace(/[^A-Za-z0-9._-]+/g, "_");
}
