import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fixer } from "../src/agents/fixer.js";
import { Verifier, type VerifierDeps } from "../src/agents/verifier.js";
import { loadConfig, type Config } from "../src/config/env.js";
import { CheckoutManager } from "../src/git/checkouts.js";
import { GitError } from "../src/git/runner.js";
import { WorktreeManager } from "../src/git/worktrees.js";
import { GhError, type GhRunner } from "../src/github/gh.js";
import { RunLogger } from "../src/log/run-logger.js";
import type { FetchLike, SonarIssue } from "../src/sonar/client.js";
import { SonarPrClient } from "../src/sonar/pr.js";
import { FileGroupLedger } from "../src/state/ledger.js";
import { BaselineStore } from "../src/verify/baseline.js";
import type { CommandRequest, CommandResult, CommandRunner } from "../src/verify/commands.js";
import type { WorkerOutcome, WorkerRunInput } from "../src/worker/profile.js";
import { WorkerStateStore } from "../src/worker/state.js";
import { PRIMARY, FIXED, done } from "./fixer-helpers.js";
import { FABRIC, SHA, fakeGit, type Call, type Handler } from "./git-helpers.js";
import { readJsonl, rules } from "./helpers.js";

/** Thrown by a fake at an armed point to simulate the process dying right there. */
export class CrashError extends Error {
  constructor(point: string) {
    super(`crash at ${point}`);
    this.name = "CrashError";
  }
}

/** Arms one crash: the nth time (default the first) a fake reaches `point` in `phase`, it throws. */
export class Crasher {
  private armed: { point: string; phase: "before" | "after"; nth: number } | undefined;
  private seen = 0;
  arm(point: string, phase: "before" | "after" = "after", nth = 1): void {
    this.armed = { point, phase, nth };
    this.seen = 0;
  }
  disarm(): void {
    this.armed = undefined;
  }
  hit(point: string, phase: "before" | "after"): void {
    if (this.armed?.point !== point || this.armed.phase !== phase) return;
    if (++this.seen === this.armed.nth) {
      this.armed = undefined;
      throw new CrashError(`${phase} ${point}`);
    }
  }
}

// ---- GitHub ----------------------------------------------------------------------------------

export type FakePr = { number: number; url: string; head: string; base: string; title: string; body: string; draft: boolean; state: "OPEN" | "CLOSED"; labels: string[]; comments: string[] };

/** An in-memory GitHub behind `gh`: understands the handful of commands the Verifier sends. */
export class FakeGithub {
  prs: FakePr[] = [];
  labels = new Set<string>();
  calls: string[][] = [];
  /** Repos named with --repo; must only ever be the fork. */
  repos = new Set<string>();
  /** Failures to inject: the first `times` calls whose command starts with `match` throw `error`. */
  failures: { match: string; times: number; error: GhError }[] = [];
  readonly crash: Crasher;

  constructor(crash: Crasher = new Crasher()) {
    this.crash = crash;
  }

  /** How many times `command` (for example `pr create`) was sent. */
  count(command: string): number {
    return this.calls.filter((a) => a.join(" ").startsWith(command)).length;
  }

  failNext(match: string, stderr: string, times = 1): void {
    this.failures.push({ match, times, error: new GhError([match], stderr) });
  }

  readonly runner: GhRunner = async (args) => {
    this.calls.push(args);
    const command = args.slice(0, 2).join(" ");
    const repoAt = args.indexOf("--repo");
    if (repoAt !== -1) this.repos.add(args[repoAt + 1]!);
    const flag = (name: string) => args[args.indexOf(name) + 1]!;
    const failure = this.failures.find((f) => command.startsWith(f.match) && f.times > 0);
    if (failure !== undefined) {
      failure.times--;
      throw failure.error;
    }
    this.crash.hit(command, "before");
    const result = this.handle(command, args, flag);
    this.crash.hit(command, "after");
    return result;
  };

  private handle(command: string, args: string[], flag: (name: string) => string): string {
    const byNumber = () => this.prs.find((p) => p.number === Number(args[2]))!;
    const json = (p: FakePr) => ({ number: p.number, url: p.url, state: p.state, isDraft: p.draft, title: p.title, labels: p.labels.map((name) => ({ name })) });
    switch (command) {
      case "auth status":
        return "Logged in\n";
      case "pr list":
        return JSON.stringify(this.prs.filter((p) => p.head === flag("--head") && p.state === "OPEN").map(json));
      case "pr view":
        return JSON.stringify(json(byNumber()));
      case "label list":
        return JSON.stringify([...this.labels].map((name) => ({ name })));
      case "label create":
        this.labels.add(args[2]!);
        return "";
      case "pr create": {
        const number = this.prs.length + 1;
        const label = flag("--label");
        if (!this.labels.has(label)) throw new GhError(args, `could not add label: '${label}' not found`);
        const repo = flag("--repo");
        this.prs.push({ number, url: `https://github.com/${repo}/pull/${number}`, head: flag("--head"), base: flag("--base"), title: flag("--title"), body: flag("--body"), draft: args.includes("--draft"), state: "OPEN", labels: [label], comments: [] });
        return `https://github.com/${repo}/pull/${number}\n`;
      }
      case "pr edit": {
        const pr = byNumber();
        pr.body = flag("--body");
        const label = flag("--add-label");
        if (!pr.labels.includes(label)) pr.labels.push(label);
        return "";
      }
      case "pr ready":
        byNumber().draft = false;
        return "";
      case "pr close": {
        const pr = byNumber();
        if (pr.state === "CLOSED") throw new GhError(args, "Pull request is already closed");
        pr.state = "CLOSED";
        if (args.includes("--comment")) pr.comments.push(flag("--comment"));
        return "";
      }
      case "pr reopen": {
        const pr = byNumber();
        if (pr.state === "OPEN") throw new GhError(args, "Pull request is already open");
        pr.state = "OPEN";
        return "";
      }
      default:
        throw new GhError(args, `unknown fake gh command ${command}`);
    }
  }
}

// ---- SonarQube Cloud -------------------------------------------------------------------------

export type FakeAnalysis = { sha?: string; gate: string; conditions?: { metricKey: string; status: string; actualValue?: string; errorThreshold?: string }[]; open: SonarIssue[]; newIssues: SonarIssue[] };

/** A fake SonarQube Cloud PR analysis API. An analysis shows up after `appearsAfter` project-status looks. */
export class FakeSonar {
  analyses = new Map<number, FakeAnalysis>();
  /** Looks at the PR listing before an analysis shows up (default: the first look finds it). */
  appearsAfter = 0;
  looks = 0;
  urls: string[] = [];
  /** The next calls fail with this: a thrown network error, or an HTTP status. */
  failures: ("network" | number)[] = [];
  readonly crash: Crasher;

  constructor(crash: Crasher = new Crasher()) {
    this.crash = crash;
  }

  set(pr: number, analysis: FakeAnalysis): void {
    this.analyses.set(pr, analysis);
  }

  readonly fetch: FetchLike = async (url) => {
    this.urls.push(url);
    const failure = this.failures.shift();
    if (failure === "network") throw new Error("fetch failed");
    if (failure !== undefined) return { ok: false, status: failure, statusText: "Service Unavailable", json: async () => ({}) };
    const u = new URL(url);
    const pr = Number(u.searchParams.get("pullRequest") ?? 0);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    const missing = { ok: false, status: 404, statusText: "Not Found", json: async () => ({}) };
    this.crash.hit("sonar", "before");
    if (u.pathname.endsWith("project_pull_requests/list")) this.looks++;
    const analysis = this.analyses.get(pr);
    const visible = this.looks > this.appearsAfter;
    let response;
    if (u.pathname.endsWith("project_pull_requests/list")) {
      const entries = visible ? [...this.analyses.entries()] : [];
      response = ok({ pullRequests: entries.map(([key, a]) => ({ key: String(key), analysisDate: "2026-12-21T00:00:00+0000", ...(a.sha === undefined ? {} : { commit: { sha: a.sha } }) })) });
    } else if (analysis === undefined || !visible) {
      response = missing;
    } else if (u.pathname.endsWith("project_status")) {
      response = ok({ projectStatus: { status: analysis.gate, conditions: analysis.conditions ?? [] } });
    } else {
      const issues = u.searchParams.get("inNewCodePeriod") === "true" ? analysis.newIssues : analysis.open;
      response = ok({ paging: { total: issues.length }, issues });
    }
    this.crash.hit("sonar", "after");
    return response;
  };
}

// ---- git -------------------------------------------------------------------------------------

export type Repo = {
  head: string;
  commitCount: number;
  status: string;
  /** `git diff --numstat base...HEAD` */
  numstat: string;
  /** `git diff --cached --numstat base` (the Fixer's retry). */
  cachedNumstat: string;
  subject: string;
  body: string;
  author: [string, string];
  committer: [string, string];
  identity: [string, string];
  /** File text at `base` and at HEAD, by path. */
  files: Record<string, { base: string; head: string }>;
  /** The fork's branch tip, or undefined when the branch is not there. */
  remote: string | undefined;
  originUrl: string;
  pushes: string[][];
  deletes: string[][];
  amends: number;
};

export const ME: [string, string] = ["Ada Lovelace", "ada@example.com"];
export const FILE = "src/util/misc.ts";
export const BASE_TEXT = "export function parse(text: string): number {\n  return parseInt(text, 10);\n}\n";
export const HEAD_TEXT = "export function parse(text: string): number {\n  return Number.parseInt(text, 10);\n}\n";

export function newRepo(): Repo {
  return {
    head: SHA,
    commitCount: 1,
    status: "",
    numstat: `1\t1\t${FILE}\n`,
    cachedNumstat: `1\t1\t${FILE}\n`,
    subject: "fix(sonar): resolve typescript:S7773 in src/util/misc.ts",
    body: "",
    author: ME,
    committer: ME,
    identity: ME,
    files: { [FILE]: { base: BASE_TEXT, head: HEAD_TEXT } },
    remote: undefined,
    originUrl: "https://github.com/Atharva2026/fabric.js.git",
    pushes: [],
    deletes: [],
    amends: 0,
  };
}

/** A fake git that behaves like a repository whose state the test controls. */
export function repoGit(repo: Repo, crash: Crasher, extra: Record<string, Handler> = {}) {
  const nextSha = () => `${(repo.amends + 1).toString(16)}`.repeat(40).slice(0, 40);
  const fake = fakeGit({
    ...extra,
    "-c": ({ args }) => (args.includes("--cached") ? repo.cachedNumstat : repo.numstat),
    "rev-parse": ({ args }) => `${args.includes("HEAD") ? repo.head : SHA}\n`,
    status: () => repo.status,
    "rev-list": () => {
      crash.hit("rev-list", "after");
      return `${repo.commitCount}\n`;
    },
    log: ({ args }) => (args.includes("--format=%s") ? `${repo.subject}\n` : [repo.author[0], repo.author[1], repo.committer[0], repo.committer[1], `${repo.subject}\n\n${repo.body}`].join("\u001F")),
    show: ({ args }) => {
      const [ref, ...rest] = args[1]!.split(":");
      const file = repo.files[rest.join(":")];
      if (file === undefined) throw new GitError(args, "fatal: path does not exist", 128);
      return ref === "HEAD" ? file.head : file.base;
    },
    config: ({ args }) => `${args[1] === "user.name" ? repo.identity[0] : repo.identity[1]}\n`,
    "remote get-url": () => `${repo.originUrl}\n`,
    "ls-remote": ({ args }) => {
      crash.hit("ls-remote", "before");
      return repo.remote === undefined ? "" : `${repo.remote}\t${args.at(-1)}\n`;
    },
    push: ({ args }) => {
      crash.hit("push", "before");
      if (args.includes("--delete")) {
        repo.deletes.push(args);
        repo.remote = undefined;
        crash.hit("push --delete", "after");
        return "";
      }
      repo.pushes.push(args);
      repo.remote = args.at(-1)!.split(":")[0];
      crash.hit("push", "after");
      return "";
    },
    commit: ({ args }) => {
      crash.hit("commit", "before");
      if (args.includes("--amend")) {
        repo.amends++;
        repo.head = nextSha();
      }
      crash.hit("commit", "after");
      return "";
    },
  });
  return fake;
}

// ---- commands --------------------------------------------------------------------------------

export const PASS_OUTPUT = " Test Files  2 passed (2)\n      Tests  12 passed (12)\n";
export const ok = (output = "", extra: Partial<CommandResult> = {}): CommandResult => ({ exitCode: 0, output, durationMs: 1500, timedOut: false, ...extra });
export const bad = (output: string, extra: Partial<CommandResult> = {}): CommandResult => ({ exitCode: 1, output, durationMs: 900, timedOut: false, ...extra });

/** What a command saw: its kind (install, test or lint), the directory and the call number of that kind. */
export type CommandCall = { kind: "install" | "test" | "lint"; request: CommandRequest; baseline: boolean; n: number };
export type CommandScript = (call: CommandCall) => CommandResult | undefined;

// ---- the whole harness -----------------------------------------------------------------------

/** What a restart keeps: the disk, the fake GitHub and Sonar, the remote repository and the clock. */
export type HarnessState = {
  dir: string;
  crash: Crasher;
  repo: Repo;
  gh: FakeGithub;
  sonar: FakeSonar;
  fake: { registered: Set<string> };
  clock: { now: number };
  sleeps: number[];
  count: { value: number; worker: number };
  commandLog: CommandCall[];
  workerRuns: WorkerRunInput[];
};

export type VerifierHarnessOptions = {
  repo?: Repo;
  commands?: CommandScript;
  worker?: (call: WorkerRunInput, n: number) => WorkerOutcome;
  /** Reuse the directory, ledger, fakes and clock of an earlier harness: a restart. */
  restartOf?: HarnessState;
  config?: Partial<Config>;
  free?: () => number;
  groupExtra?: Record<string, unknown>;
  /** Extra verifying groups. */
  moreGroups?: number;
  /** Handlers for git commands the fake does not answer itself (`cat-file`, `fetch`), keyed like `fakeGit`'s. */
  git?: Record<string, Handler>;
};

export const TARGET = FABRIC;
export const PROJECT = TARGET.sonarProjectKey;
export const ISSUE = { key: "g1-i1", rule: "typescript:S7773", component: `${PROJECT}:${FILE}`, message: "Use Number.parseInt instead of the global" };

export function verifierHarness(options: VerifierHarnessOptions = {}) {
  const prior = options.restartOf;
  const dir = prior?.dir ?? mkdtempSync(join(tmpdir(), "nc-verifier-"));
  const crash = prior?.crash ?? new Crasher();
  const repo = prior?.repo ?? options.repo ?? newRepo();
  const gh = prior?.gh ?? new FakeGithub(crash);
  const sonar = prior?.sonar ?? new FakeSonar(crash);
  const fake = repoGit(repo, crash, options.git);
  for (const path of prior?.fake.registered ?? []) fake.registered.add(path);
  const logger = new RunLogger(join(dir, "runs"));
  // Every log line is a step boundary: a crash armed at `log:<agent>:<step>` dies just before that line is written.
  const writeLog = logger.log.bind(logger);
  logger.log = (entry) => {
    crash.hit(`log:${entry.agent}:${entry.step}`, "before");
    return writeLog(entry);
  };
  const checkouts = new CheckoutManager({ git: fake.git, logger, workdirDir: join(dir, "workdir") });
  const worktrees = new WorktreeManager({ git: fake.git, logger, checkouts, worktreesDir: join(dir, "worktrees") });
  const ledger = new FileGroupLedger(join(dir, "groups.json"));
  const config: Config = { ...loadConfig({ STATE_DIR: "state", RUNS_DIR: "runs" }, dir), ...options.config };
  const clock = prior?.clock ?? { now: Date.parse("2026-12-21T00:00:00Z") };
  const sleeps: number[] = prior?.sleeps ?? [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    clock.now += ms;
  };
  const count = prior?.count ?? { value: 0, worker: 0 };
  const commandLog: CommandCall[] = prior?.commandLog ?? [];
  const kindOf = (command: string): CommandCall["kind"] => (command === TARGET.install ? "install" : command === TARGET.test ? "test" : "lint");
  const commands: CommandRunner = async (request) => {
    const kind = kindOf(request.command);
    const call: CommandCall = { kind, request, baseline: request.cwd.endsWith("_baseline"), n: commandLog.filter((c) => c.kind === kind).length + 1 };
    commandLog.push(call);
    crash.hit(kind, "before");
    const scripted = options.commands?.(call);
    const result = scripted ?? ok(kind === "test" ? PASS_OUTPUT : "");
    clock.now += result.durationMs;
    crash.hit(kind, "after");
    return result;
  };

  const workerRuns: WorkerRunInput[] = prior?.workerRuns ?? [];
  const fixer = new Fixer({
    logger,
    ledger,
    worktrees,
    git: fake.git,
    runner: async (input) => {
      workerRuns.push(input);
      crash.hit("worker", "before");
      const outcome = options.worker?.(input, count.worker++) ?? FIXED;
      crash.hit("worker", "after");
      return outcome;
    },
    state: new WorkerStateStore(join(dir, "worker.json")),
    workers: { primary: PRIMARY, fallback: undefined },
    rules: { ...rules, ruleNames: {} },
    fetch: async () => {
      throw new Error("offline");
    },
    targets: [TARGET],
    config: { backoffMinutes: [1, 5, 15, 30], fallbackAfterFailures: 2, fallbackProbeMinutes: 30, ollamaBaseUrl: "http://ollama" },
    sleep,
    now: () => clock.now,
  });

  const total = 1 + (options.moreGroups ?? 0);
  if (prior === undefined) {
    for (let i = 1; i <= total; i++) {
      const key = `g${i}`;
      ledger.enqueue({ key, target: TARGET.repo, rule: "typescript:S7773", files: [FILE], issueKeys: [`${key}-i1`], lines: 3, issues: [{ key: `${key}-i1`, startLine: 2, endLine: 2, message: ISSUE.message }], ...options.groupExtra });
      ledger.transition(key, "fixing");
      ledger.update(key, {
        step: "committed",
        branch: `night-crew/s7773/src-util-misc-ts-${key}`,
        commit: SHA,
        diff: { files: [{ path: FILE, added: 1, deleted: 1 }], lines: 2 },
        answer: { result: "fixed", explanation: "used Number.parseInt", text: "Edited the file.\nRESULT: fixed — used Number.parseInt" },
        worker: { id: "primary", model: "claude-sonnet" },
      });
      ledger.transition(key, "verifying");
    }
  }

  const deps: VerifierDeps = {
    logger,
    ledger,
    worktrees,
    git: fake.git,
    gh: gh.runner,
    sonar: new SonarPrClient({ baseUrl: config.sonarBaseUrl, organization: config.sonarOrg, fetch: sonar.fetch }),
    commands,
    fixer,
    baselines: new BaselineStore(join(dir, "baseline.json")),
    rules,
    targets: [TARGET],
    config,
    date: "2026-12-21",
    sleep,
    now: () => clock.now,
    env: { HOME: "/home/u", USER: "u" },
    commandPath: () => "/usr/bin:/bin",
    ...(options.free === undefined ? {} : { disk: { low: async () => options.free!() < config.minFreeDiskBytes, pruneStore: () => false } }),
  };
  const verifier = new Verifier(deps);

  return {
    dir,
    crash,
    repo,
    gh,
    sonar,
    fake,
    ledger,
    verifier,
    fixer,
    deps,
    clock,
    sleeps,
    count,
    commandLog,
    workerRuns,
    config,
    group: (key = "g1") => ledger.get(key)!,
    rows: () => readJsonl(join(dir, "runs")),
    steps: () => readJsonl(join(dir, "runs")).map((r) => `${r.agent}:${r.step}:${r.outcome}`),
    commands: () => fake.commands(),
    calls: (name: string): Call[] => fake.calls.filter((c) => c.args[0] === name),
    kinds: (kind: CommandCall["kind"]) => commandLog.filter((c) => c.kind === kind),
    /** The analysis a passing PR gets. */
    passing: (pr = 1, sha?: string) => sonar.set(pr, { gate: "OK", open: [], newIssues: [], ...(sha === undefined ? {} : { sha }) }),
  };
}

export type VerifierHarness = ReturnType<typeof verifierHarness>;

/** A harness whose branch already has a draft PR #1 on the fork (opened by older code), with a passing analysis. */
export function draftHarness(options: VerifierHarnessOptions = {}): VerifierHarness {
  const h = verifierHarness(options);
  h.passing(1);
  h.gh.labels.add("night-shift");
  h.gh.prs.push({ number: 1, url: "https://github.com/Atharva2026/fabric.js/pull/1", head: h.group().branch!, base: "master", title: "t", body: "", draft: true, state: "OPEN", labels: ["night-shift"], comments: [] });
  return h;
}

export const answered = (text: string) => done(text);
