import type { LogRecord } from "../log/run-logger.js";
import { isBreakerPause, STOP_LABEL, STOP_STEPS } from "./compute.js";

export type NodeKind = "start" | "resume" | "end" | "stop" | "crash" | "fix" | "pr" | "reject" | "retry" | "giveup" | "wait" | "timeout" | "idle" | "switch" | "skip" | "info";

/** The lane name of the shift itself; every other lane is a target. */
export const MAIN = "-";

/** Kinds that mean something went wrong or stopped: they never merge with a success kind. */
export const PROBLEM_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>(["stop", "crash", "reject", "retry", "giveup", "wait", "timeout", "switch", "skip"]);

/** What one record contributes to the graph. `many` holds `{n}` for the count of a merged node. */
export type Milestone = { kind: NodeKind; key: string; one: string; many: string; lane: string };

export const flat = (text: string | undefined, max = 100): string => {
  const one = (text ?? "").replaceAll(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

const words = (text: string): string => text.replaceAll("_", " ");

const withDetail = (head: string, detail: string | undefined): string => {
  const rest = flat(detail);
  return rest === "" ? head : `${head}: ${rest}`;
};

function make(r: LogRecord, kind: NodeKind, key: string, one: string, many: string, lane: string = r.target): Milestone {
  return { kind, key, one, many, lane };
}

const BAD_VISIT_ENDS = new Set(["pass_failed", "unhealthy", "disk_low"]);

function shiftMilestone(r: LogRecord): Milestone | undefined {
  if (r.step === "night_sleep") return make(r, "idle", "idle", "idle: polling again later", "{n} idle waits", MAIN);
  if (r.step === "target_start" && r.outcome === "skipped_unhealthy") return make(r, "skip", "unhealthy", "visit skipped: target unhealthy", "{n} visits skipped: target unhealthy");
  if (r.step === "target_end" && BAD_VISIT_ENDS.has(r.outcome)) return make(r, "reject", `visit_${r.outcome}`, `visit ended: ${words(r.outcome)}`, `{n} visits ended: ${words(r.outcome)}`);
  if (r.step === "round" && r.outcome === "error") return make(r, "reject", "round_error", withDetail("round error", r.detail), "{n} round errors");
  if (r.step.startsWith("pass_") && r.outcome === "failed") return make(r, "reject", "pass_failed", withDetail(`${words(r.step)} failed`, r.detail), "{n} passes failed");
  return undefined;
}

function stopMilestone(r: LogRecord): Milestone | undefined {
  if (isBreakerPause(r)) return make(r, "wait", "breaker_pause", withDetail("circuit breaker paused the shift", r.detail), "{n} circuit breaker pauses", MAIN);
  const kind = STOP_STEPS[r.step];
  if (kind === undefined || !((r.agent === "guard" && r.outcome === "stopped") || r.step === "disk_stop")) return undefined;
  return make(r, "stop", r.step, withDetail(STOP_LABEL[kind], r.detail), `{n} stops: ${STOP_LABEL[kind]}`, MAIN);
}

const FINALS: Record<string, [NodeKind, string, string]> = {
  gave_up: ["giveup", "gave up", "{n} gave up"],
  rejected: ["reject", "rejected", "{n} rejected"],
  skipped: ["skip", "skipped", "{n} skipped"],
};

function groupMilestone(r: LogRecord): Milestone | undefined {
  if (r.step === "committed" && r.outcome === "ok") {
    return (r.detail ?? "").startsWith("retry") ? make(r, "fix", "fix_retry", "fix amended after a retry", "{n} fixes amended after retries") : make(r, "fix", "fix", "fix committed", "{n} fixes committed");
  }
  if (r.step === "group_final") {
    if (r.outcome === "pr_open") return make(r, "pr", "pr", "PR passed the gate", "{n} PRs passed the gate");
    const [kind, one, many] = FINALS[r.outcome] ?? (["skip", words(r.outcome), `{n} ${words(r.outcome)}`] as [NodeKind, string, string]);
    return make(r, kind, `final_${r.outcome}`, withDetail(one, r.detail), many);
  }
  if (r.step === "pr_open" && r.outcome === "reopen_failed") return make(r, "retry", "reopen_failed", "PR reopen failed, trying again", "{n} PR reopen failures");
  if (r.step === "pr_open" && r.outcome === "reopen_gave_up") return make(r, "giveup", "reopen_gave_up", "PR could not be reopened", "{n} PRs could not be reopened");
  return undefined;
}

const CHECKS: Record<string, [string, string, string]> = {
  tests: ["tests", "tests failed", "{n} test failures"],
  lint: ["lint", "lint failed", "{n} lint failures"],
  sonar_verdict: ["gate", "SonarQube gate failed", "{n} SonarQube gate failures"],
  diff_check: ["diff", "diff check rejected", "{n} diff checks rejected"],
};

function checkMilestone(r: LogRecord): Milestone | undefined {
  const check = CHECKS[r.step];
  if (check !== undefined && (r.outcome === "failed" || (r.step === "diff_check" && r.outcome === "rejected"))) return make(r, "reject", check[0], withDetail(check[1], r.detail), check[2]);
  if (r.step === "sonar_wait" && r.outcome === "timeout") return make(r, "timeout", "sonar_timeout", "SonarQube analysis timed out", "{n} SonarQube timeouts");
  if (r.step === "retry" && r.outcome === "requested") return make(r, "retry", "retry", withDetail("retry requested", r.detail), "{n} retries requested");
  return undefined;
}

function workerMilestone(r: LogRecord): Milestone | undefined {
  if (r.step === "tirion_run" && r.outcome === "failed") return make(r, "reject", "worker_failed", withDetail("worker run failed", r.detail), "{n} worker runs failed");
  if (r.step === "tirion_run" && r.outcome === "waiting_for_model") return make(r, "wait", "model", "waiting for the model", "{n} waits for the model");
  if (r.step === "network_wait") return make(r, "wait", "network", "waiting for the network", "{n} waits for the network");
  if (r.step === "worker_switch") return make(r, "switch", r.outcome, `${words(r.outcome)}${r.model === undefined ? "" : ` (${r.model})`}`, `{n} worker switches (${words(r.outcome)})`, r.target);
  if (r.step === "preflight" && r.outcome === "preflight_failed") return make(r, "reject", "preflight", withDetail(`preflight of ${r.worker ?? "a worker"} failed`, r.detail), "{n} preflights failed");
  if (r.step === "preflight_retry") return make(r, "retry", "preflight_retry", withDetail("preflight failed, trying again", r.detail), "{n} preflight retries", MAIN);
  if (r.step === "identity_missing") return make(r, "reject", "identity", withDetail("git identity missing", r.detail), "{n} identity failures");
  if (r.agent === "triage" && r.step === "triage_skipped" && r.outcome === "needs_you") return make(r, "skip", "needs_you", withDetail("needs you", r.detail), "{n} groups need you");
  return undefined;
}

/** The milestone of one record, or undefined for a routine step that only the log shows. Shift start and end are the graph builder's. */
export function classify(r: LogRecord): Milestone | undefined {
  if (r.agent === "reporter") return undefined;
  if (r.agent === "shift") {
    if (r.step === "shift_start" || r.step === "shift_end") return undefined;
    const own = shiftMilestone(r);
    if (own !== undefined) return own;
  }
  return stopMilestone(r) ?? groupMilestone(r) ?? checkMilestone(r) ?? workerMilestone(r);
}

const PROBLEM_OUTCOMES = new Set(["failed", "error", "rejected", "gave_up", "could_not_fix", "timeout", "stopped", "skipped", "needs_you", "preflight_failed", "reopen_failed", "reopen_gave_up", "after_failed", "lost", "held", "not_blocking", "requested"]);

/** True for a record the "problems only" filter keeps: a failure, rejection, retry, stop, wait, skip or give-up. */
export function recordIsProblem(r: LogRecord): boolean {
  if (PROBLEM_OUTCOMES.has(r.outcome) || r.outcome.startsWith("waiting")) return true;
  if (r.agent === "shift" && r.step === "shift_end") return r.outcome !== "ok";
  const m = classify(r);
  return m !== undefined && PROBLEM_KINDS.has(m.kind);
}
