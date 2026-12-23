import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Playbook } from "../src/playbook/playbook.js";
import { FIRST_NIGHT, compare, comparisonSummary, loadPrevious, snapshotOf, snapshotPath } from "../src/report/compare.js";
import { computeReport } from "../src/report/compute.js";
import { writeReport } from "../src/report/reporter.js";
import type { GroupRecord } from "../src/state/ledger.js";
import { DATE, cleanNight, failureNight, writeNight } from "./report-fixtures.js";

const NEXT = "2026-12-22";

const finalGroup = (key: string, state: GroupRecord["state"], reason?: string, file = `src/${key}.ts`): GroupRecord => ({
  key,
  target: "Atharva2026/fabric.js",
  rule: "typescript:S7773",
  files: [file],
  issueKeys: [key],
  lines: 1,
  state,
  ...(reason === undefined ? {} : { reason }),
  createdAt: "2026-12-21T00:00:00Z",
  updatedAt: "2026-12-21T00:00:00Z",
});

async function playbookWith(path: string, groups: GroupRecord[]): Promise<Playbook> {
  const book = await Playbook.open(path);
  await book.sync(groups);
  return book;
}

describe("snapshots and the comparison", () => {
  const data = (night = cleanNight()) => computeReport({ date: DATE, records: night.records, ledger: night.ledger });

  it("says so clearly on the first night", async () => {
    const book = await Playbook.open(join(writeNight(cleanNight()).dir, "p.json"));
    const c = compare(snapshotOf(data(), book.snapshot()), undefined);
    expect(c.previous).toBeUndefined();
    expect(c.rows.every((r) => r.last === "n/a")).toBe(true);
    expect(comparisonSummary(c)).toContain(FIRST_NIGHT);
    expect(FIRST_NIGHT).toBe("first night, nothing to compare");
  });

  it("puts tonight's counts and playbook movement beside last night's", async () => {
    const dir = writeNight(cleanNight()).dir;
    const before = await playbookWith(join(dir, "a.json"), [finalGroup("a", "rejected", "tests failed", "src/hot.ts"), finalGroup("b", "pr_open")]);
    const after = await playbookWith(join(dir, "b.json"), [finalGroup("a", "rejected", "tests failed", "src/hot.ts"), finalGroup("b", "pr_open"), finalGroup("c", "pr_open"), finalGroup("d", "rejected", "tests failed", "src/hot.ts"), finalGroup("e", "rejected", "tests failed")]);
    const last = snapshotOf(data(failureNight()), before.snapshot());
    const tonight = snapshotOf(data(cleanNight()), after.snapshot());
    const c = compare(tonight, { ...last, date: "2026-12-20" });
    expect(c.previous).toBe("2026-12-20");
    expect(comparisonSummary(c)).toContain("2026-12-20");
    const fixed = c.rows.find((r) => r.label === "Fixed")!;
    expect(fixed).toEqual({ label: "Fixed", tonight: String(tonight.counts.Fixed), last: String(last.counts.Fixed) });
    expect(c.rows.find((r) => r.label === "Cost (notional)")).toMatchObject({ tonight: "$0.25" });
    expect(c.rules).toEqual([{ label: "typescript:S7773", tonight: "2/5 fixed (40%)", last: "1/2 fixed (50%)" }]);
    expect(c.fragile).toEqual({ tonight: 1, last: 0 });
    // a rule only one night has data for
    const lone = compare({ ...tonight, playbook: { rules: [], files: [] } }, last);
    expect(lone.rules[0]!.tonight).toBe("no data");
  });
});

describe("the Reporter's Tonight vs last night block", () => {
  it("writes the snapshot, says first night, then compares with it the next night", async () => {
    const n = writeNight(cleanNight());
    const playbookPath = join(n.dir, "playbook.memory.json");
    const first = await writeReport({ date: DATE, runsDir: n.runsDir, stateDir: n.stateDir, webhookUrl: undefined, discord: false, playbookPath });
    expect(first.comparison.previous).toBeUndefined();
    expect(first.markdown).toContain("## Tonight vs last night");
    expect(first.markdown).toContain("first night, nothing to compare");
    expect(first.html).toContain("Tonight vs last night");
    expect(first.html).toContain("first night, nothing to compare");
    expect(existsSync(snapshotPath(n.runsDir, DATE))).toBe(true);

    // the playbook learns between the nights
    const book = await Playbook.open(playbookPath);
    await book.sync([finalGroup("a", "pr_open"), finalGroup("b", "rejected", "tests failed")]);
    copyFileSync(join(n.runsDir, `${DATE}.jsonl`), join(n.runsDir, `${NEXT}.jsonl`));
    const second = await writeReport({ date: NEXT, runsDir: n.runsDir, stateDir: n.stateDir, webhookUrl: undefined, discord: false, playbookPath });
    expect(second.comparison.previous).toBe(DATE);
    expect(second.markdown).toContain(`Compared with the night of ${DATE}`);
    expect(second.markdown).toContain("| Playbook typescript:S7773 | 1/2 fixed (50%) | no data |");
    expect(second.markdown).toContain("| Fixed |");
    expect(second.html).toContain("Playbook typescript:S7773");
    expect(second.html).not.toContain("first night");
  });

  describe("rebuilding a past night without a playbook path", () => {
    const base = (n: ReturnType<typeof writeNight>) => ({ date: DATE, runsDir: n.runsDir, stateDir: n.stateDir, webhookUrl: undefined, discord: false });
    const playbookOf = (n: ReturnType<typeof writeNight>, name: string) => playbookWith(join(n.dir, name), [finalGroup("a", "pr_open"), finalGroup("b", "rejected", "tests failed", "src/hot.ts")]);

    it("keeps the playbook rows and leaves the snapshot's playbook as that night left it", async () => {
      const n = writeNight(cleanNight());
      const playbookPath = join(n.dir, "playbook.memory.json");
      await playbookOf(n, "playbook.memory.json");
      await writeReport({ ...base(n), playbookPath });
      const saved = readFileSync(snapshotPath(n.runsDir, DATE), "utf8");
      expect(JSON.parse(saved).playbook.rules).toHaveLength(1);

      // today's playbook has moved on; a rebuild must not use it
      await (await Playbook.open(playbookPath)).sync([finalGroup("c", "pr_open"), finalGroup("d", "pr_open")]);
      const rebuilt = await writeReport(base(n));
      expect(rebuilt.comparison.rules).toEqual([{ label: "typescript:S7773", tonight: "1/2 fixed (50%)", last: "n/a" }]);
      expect(readFileSync(snapshotPath(n.runsDir, DATE), "utf8")).toBe(saved);
    });

    it("still works with no snapshot for that date, or one that is broken", async () => {
      const n = writeNight(cleanNight());
      expect((await writeReport(base(n))).comparison.rules).toEqual([]);
      for (const bad of ["{ torn", JSON.stringify({ date: DATE }), "null"]) {
        writeFileSync(snapshotPath(n.runsDir, DATE), bad);
        const report = await writeReport(base(n));
        expect(report.comparison.rules).toEqual([]);
        expect(JSON.parse(readFileSync(snapshotPath(n.runsDir, DATE), "utf8")).playbook).toEqual({ rules: [], files: [] });
      }
    });

    it("lets a given playbook path win over the snapshot", async () => {
      const n = writeNight(cleanNight());
      const playbookPath = join(n.dir, "playbook.memory.json");
      await playbookOf(n, "playbook.memory.json");
      await writeReport({ ...base(n), playbookPath });
      await (await Playbook.open(playbookPath)).sync([finalGroup("c", "pr_open"), finalGroup("d", "pr_open")]);
      const live = await writeReport({ ...base(n), playbookPath });
      expect(live.comparison.rules).toEqual([{ label: "typescript:S7773", tonight: "3/4 fixed (75%)", last: "n/a" }]);
      expect(JSON.parse(readFileSync(snapshotPath(n.runsDir, DATE), "utf8")).playbook.rules[0].attempts).toBe(4);
    });
  });

  it("goes on without a playbook file, an unreadable one, or a torn snapshot", async () => {
    const n = writeNight(cleanNight());
    expect((await writeReport({ date: DATE, runsDir: n.runsDir, stateDir: n.stateDir, webhookUrl: undefined, discord: false })).comparison.rules).toEqual([]);

    const broken = join(n.dir, "broken.json");
    writeFileSync(broken, "{ not json");
    const readable = await writeReport({ date: DATE, runsDir: n.runsDir, stateDir: n.stateDir, webhookUrl: undefined, discord: false, playbookPath: broken });
    expect(readable.comparison.rules).toEqual([]);

    writeFileSync(snapshotPath(n.runsDir, "2026-12-01"), "{ torn");
    writeFileSync(snapshotPath(n.runsDir, "2026-12-02"), JSON.stringify({ date: "2026-12-02" }));
    expect(loadPrevious(n.runsDir, DATE)).toBeUndefined();
    writeFileSync(snapshotPath(n.runsDir, "2026-12-03"), readFileSync(snapshotPath(n.runsDir, DATE)));
    expect(loadPrevious(n.runsDir, DATE)?.date).toBe(DATE);
    expect(loadPrevious(n.runsDir, "2026-12-03")).toBeUndefined();
    mkdirSync(join(n.dir, "empty"));
    expect(loadPrevious(join(n.dir, "missing"), DATE)).toBeUndefined();
  });
});
