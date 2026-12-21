export type SonarIssue = {
  key: string;
  rule: string;
  component: string;
  line?: number;
  message: string;
  textRange?: { startLine: number; endLine: number };
};

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal; method?: string; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  json(): Promise<unknown>;
}>;

export class SonarApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "SonarApiError";
  }
}

export type SonarClientOptions = {
  baseUrl: string;
  organization: string;
  token?: string | undefined;
  fetch?: FetchLike;
  pageSize?: number;
  timeoutMs?: number;
};

export type OpenIssues = { issues: SonarIssue[]; total: number; truncated: boolean };

/** SonarQube Cloud allows at most 10,000 results per search (page * pageSize). */
export const SONAR_RESULT_CAP = 10_000;

type Page = { total?: unknown; issues?: unknown; paging?: { total?: unknown } };

/** Reads open issues from the SonarQube Cloud Web API. Public projects need no token. */
export class SonarClient {
  private readonly fetchFn: FetchLike;
  private readonly pageSize: number;

  constructor(private readonly options: SonarClientOptions) {
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
    this.pageSize = options.pageSize ?? 500;
  }

  /** Every unresolved issue (open, confirmed, reopened) of the project, across pages. */
  async fetchOpenIssues(projectKey: string): Promise<OpenIssues> {
    const issues: SonarIssue[] = [];
    let total: number;
    for (let page = 1; ; page++) {
      const data = await this.getPage(projectKey, page);
      const batch = Array.isArray(data.issues) ? (data.issues as SonarIssue[]) : [];
      total = Number(data.paging?.total ?? data.total ?? issues.length + batch.length);
      issues.push(...batch);
      if (batch.length === 0 || issues.length >= total) break;
      if (page * this.pageSize >= SONAR_RESULT_CAP) return { issues, total, truncated: true };
    }
    return { issues, total, truncated: false };
  }

  private async getPage(projectKey: string, page: number): Promise<Page> {
    const params = new URLSearchParams({
      organization: this.options.organization,
      componentKeys: projectKey,
      resolved: "false",
      ps: String(this.pageSize),
      p: String(page),
    });
    const url = `${this.options.baseUrl}/api/issues/search?${params.toString()}`;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.options.token) headers.Authorization = `Bearer ${this.options.token}`;
    let response;
    try {
      response = await this.fetchFn(url, { headers, signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000) });
    } catch (error) {
      throw new SonarApiError(`SonarQube request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!response.ok) {
      throw new SonarApiError(`SonarQube returned HTTP ${response.status} ${response.statusText ?? ""}`.trim(), response.status);
    }
    try {
      return (await response.json()) as Page;
    } catch {
      throw new SonarApiError("SonarQube returned a body that is not JSON", response.status);
    }
  }
}
