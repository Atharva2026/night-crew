import type { GroupRecord } from "../state/ledger.js";
import { SonarApiError, type FetchLike, type SonarIssue } from "./client.js";

export type GateCondition = { metric: string; status: string; actual?: string; threshold?: string };

/** What SonarQube Cloud says about one pull request once it has analysed it. */
export type PrAnalysis = {
  /** `OK`, `ERROR` or `WARN`. */
  gate: string;
  conditions: GateCondition[];
  /** Every unresolved issue of the PR analysis. */
  open: SonarIssue[];
  /** Unresolved issues on new code only. */
  newIssues: SonarIssue[];
};

export type SonarPrOptions = {
  baseUrl: string;
  organization: string;
  token?: string | undefined;
  fetch?: FetchLike;
  timeoutMs?: number;
  pageSize?: number;
};

type Reply = { status: number; body: unknown };

/** Reads the pull request analysis through the SonarQube Cloud Web API (public projects need no token). */
export class SonarPrClient {
  private readonly fetchFn: FetchLike;

  constructor(private readonly options: SonarPrOptions) {
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  }

  /** A 404 is an answer (`status` 404); a network error, 429 or 5xx throws a `SonarApiError` the caller treats as transient. */
  private async get(path: string, params: Record<string, string>): Promise<Reply> {
    const query = new URLSearchParams(params);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.options.token) headers.Authorization = `Bearer ${this.options.token}`;
    let response;
    try {
      response = await this.fetchFn(`${this.options.baseUrl}${path}?${query.toString()}`, { headers, signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000) });
    } catch (error) {
      throw new SonarApiError(`SonarQube request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 404 || response.status === 400) return { status: response.status, body: undefined };
    if (!response.ok) throw new SonarApiError(`SonarQube returned HTTP ${response.status} ${response.statusText ?? ""}`.trim(), response.status);
    try {
      return { status: response.status, body: await response.json() };
    } catch {
      throw new SonarApiError("SonarQube returned a body that is not JSON", response.status);
    }
  }

  /**
   * Whether the analysis of `sha` (when known) is there: the pull request is listed with an analysis date and, when
   * the listing names a commit, it is the pushed one. Anything the listing cannot tell is left to the gate.
   */
  private async analysed(projectKey: string, pr: number, sha: string | undefined): Promise<boolean> {
    const listing = await this.get("/api/project_pull_requests/list", { project: projectKey });
    const list = (listing.body as { pullRequests?: { key?: string; analysisDate?: string; commit?: { sha?: string } }[] } | undefined)?.pullRequests;
    if (!Array.isArray(list)) return true;
    const entry = list.find((p) => p.key === String(pr));
    if (entry === undefined || entry.analysisDate === undefined) return false;
    return sha === undefined || entry.commit?.sha === undefined || entry.commit.sha === sha;
  }

  private async issues(projectKey: string, pr: number, extra: Record<string, string>): Promise<SonarIssue[]> {
    const pageSize = this.options.pageSize ?? 500;
    const found: SonarIssue[] = [];
    for (let page = 1; page <= 20; page++) {
      const reply = await this.get("/api/issues/search", {
        organization: this.options.organization,
        componentKeys: projectKey,
        pullRequest: String(pr),
        resolved: "false",
        ps: String(pageSize),
        p: String(page),
        ...extra,
      });
      const body = reply.body as { issues?: SonarIssue[]; paging?: { total?: number }; total?: number } | undefined;
      const batch = Array.isArray(body?.issues) ? body.issues : [];
      found.push(...batch);
      const total = Number(body?.paging?.total ?? body?.total ?? found.length);
      if (batch.length === 0 || found.length >= total) break;
    }
    return found;
  }

  /** The PR analysis, or undefined while SonarQube has not produced one for `sha` yet. */
  async analysis(projectKey: string, pr: number, sha?: string): Promise<PrAnalysis | undefined> {
    if (!(await this.analysed(projectKey, pr, sha))) return undefined;
    const gate = await this.get("/api/qualitygates/project_status", { projectKey, pullRequest: String(pr) });
    const status = (gate.body as { projectStatus?: { status?: string; conditions?: { metricKey?: string; status?: string; actualValue?: string; errorThreshold?: string }[] } } | undefined)?.projectStatus;
    if (gate.status !== 200 || status?.status === undefined || status.status === "NONE") return undefined;
    const conditions = (status.conditions ?? []).map((c) => ({
      metric: c.metricKey ?? "?",
      status: c.status ?? "?",
      ...(c.actualValue === undefined ? {} : { actual: c.actualValue }),
      ...(c.errorThreshold === undefined ? {} : { threshold: c.errorThreshold }),
    }));
    const open = await this.issues(projectKey, pr, {});
    const newIssues = await this.issues(projectKey, pr, { inNewCodePeriod: "true" });
    return { gate: status.status, conditions, open, newIssues };
  }
}

export type SonarJudgement = {
  gate: string;
  /** Original issues that the PR analysis still reports as open. */
  stillOpen: string[];
  newIssues: { rule: string; message: string; key: string }[];
  failures: string[];
};

const fileOf = (component: string): string => component.slice(component.indexOf(":") + 1);

/** Whether an open PR issue is one of the group's originals: the same key, or the same rule, file and message. */
function isOriginal(issue: SonarIssue, group: Pick<GroupRecord, "issueKeys" | "rule" | "files" | "issues">): boolean {
  if (group.issueKeys.includes(issue.key)) return true;
  return issue.rule === group.rule && group.files.includes(fileOf(issue.component)) && (group.issues ?? []).some((i) => i.message === issue.message);
}

/** Applies the Verifier's rules: originals closed, gate OK, no new issues. `failures` is empty when the PR passes. */
export function judgeAnalysis(group: Pick<GroupRecord, "issueKeys" | "rule" | "files" | "issues">, analysis: PrAnalysis): SonarJudgement {
  const stillOpen = analysis.open.filter((i) => isOriginal(i, group)).map((i) => i.key);
  const newIssues = analysis.newIssues.filter((i) => !isOriginal(i, group)).map((i) => ({ rule: i.rule, message: i.message, key: i.key }));
  const failures: string[] = [];
  if (stillOpen.length > 0) failures.push(`SonarQube still reports ${stillOpen.length} of the original issue(s) open in the PR analysis: ${stillOpen.join(", ")}`);
  if (newIssues.length > 0) {
    failures.push(`the PR introduces ${newIssues.length} new SonarQube issue(s): ${newIssues.slice(0, 10).map((i) => `${i.rule} "${i.message}" (${i.key})`).join("; ")}`);
  }
  if (analysis.gate !== "OK") {
    const failed = analysis.conditions.filter((c) => c.status !== "OK").map((c) => `${c.metric} is ${c.actual ?? "?"} (limit ${c.threshold ?? "?"})`);
    failures.push(`the PR quality gate is ${analysis.gate}${failed.length === 0 ? "" : `: ${failed.join(", ")}`}`);
  }
  return { gate: analysis.gate, stillOpen, newIssues, failures };
}
