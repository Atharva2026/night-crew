import { readFileSync } from "node:fs";

export type Rules = {
  /** Full rule keys such as "typescript:S7773". */
  allowlist: string[];
  /** Rule ids (without the language prefix) that are never touched. */
  denyRules: string[];
  denyPathPrefixes: string[];
  denyFileNames: string[];
  maxLinesPerGroup: number;
  maxFilesPerGroup: number;
};

function stringList(data: Record<string, unknown>, field: string): string[] {
  const value = data[field];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new Error(`rules.${field} must be an array of strings`);
  }
  return value as string[];
}

function positiveInt(data: Record<string, unknown>, field: string): number {
  const value = data[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`rules.${field} must be a positive integer`);
  }
  return value;
}

export function parseRules(json: string): Rules {
  const data: unknown = JSON.parse(json);
  if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Error("rules file must be an object");
  const record = data as Record<string, unknown>;
  return {
    allowlist: stringList(record, "allowlist"),
    denyRules: stringList(record, "denyRules"),
    denyPathPrefixes: stringList(record, "denyPathPrefixes"),
    denyFileNames: stringList(record, "denyFileNames"),
    maxLinesPerGroup: positiveInt(record, "maxLinesPerGroup"),
    maxFilesPerGroup: positiveInt(record, "maxFilesPerGroup"),
  };
}

export function loadRules(path: string): Rules {
  return parseRules(readFileSync(path, "utf8"));
}
