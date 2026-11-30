import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ─── Mocks: no Clio, no Box ─────────────────────────────────────────────────
const cls = vi.hoisted(() => ({ classify: vi.fn() }));
vi.mock("../src/dashboard/classifiedHours", async (orig) => ({
  ...(await orig<typeof import("../src/dashboard/classifiedHours")>()),
  classifyYtdTimeEntries: cls.classify,
}));
vi.mock("../src/utils/box", () => ({
  uploadToBox: vi.fn(), createBoxFile: vi.fn(), findBoxFileId: vi.fn(),
  downloadFromBox: vi.fn(async () => { throw new Error("no Box in tests"); }),
}));

import { emptyTotals, type ClassifiedTimeEntry } from "../src/dashboard/classifiedHours";
import {
  lastCompletedWeekMonday, isCompletedWeek, trailingCompletedAverage, weeksToReport,
  buildWeeklyRows, partitionGoalsRoster, formerTimekeeperIdsFromEnv, ymd, atNoon,
} from "../src/dashboard/weeklyGoals";
import { downloadWeeklyGoals, runAllWeeklyGoals } from "../src/tools/documents";
import { registerScorecardTools } from "../src/tools/scorecard";

const UID = 900000001;
let nextId = 1;
const entry = (date: string, hours: number, billable = true): ClassifiedTimeEntry => ({
  id: nextId++, uid: UID, userName: "Synthetic Timekeeper", date, hours,
  cls: billable ? "billable" : "nonbillable", clsRaw: billable ? "billable" : "nonbillable",
  internal: false, internalAny: false, contingency: false,
});

// ─── Item 3: trailing 4-week average uses COMPLETED weeks only ─────────────
describe("trailing 4-week average — completed weeks only", () => {
  it("last completed week on a Monday is the week that ended yesterday", () => {
    const mon = atNoon("2026-11-30"); // a Monday
    expect(ymd(lastCompletedWeekMonday(mon))).toBe("2026-11-23");
    expect(isCompletedWeek(atNoon("2026-11-23"), mon)).toBe(true);
    expect(isCompletedWeek(atNoon("2026-11-30"), mon)).toBe(false);
    // Sunday: the week is still in progress.
    expect(ymd(lastCompletedWeekMonday(atNoon("2026-11-29")))).toBe("2026-11-16");
  });

  it("never counts the in-progress week", () => {
    const mondays = ["2026-11-02", "2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30"].map(atNoon);
    const vals = [30, 34, 32, 28, 0];
    const r = trailingCompletedAverage(mondays, (_m, j) => vals[j], atNoon("2026-11-30"));
    expect(r.avg).toBe(31);
    expect(r.indices).toEqual([0, 1, 2, 3]);
  });

  it("returns null when no week of the year has completed", () => {
    const r = trailingCompletedAverage([atNoon("2025-12-29")], () => 10, atNoon("2026-01-02"));
    expect(r.avg).toBeNull();
  });

  it("weekly goals figures: 30/34/32/28 completed + 0.0 current, called Monday → 31.0 (was 23.5)", async () => {
    const entries = [
      entry("2026-11-03", 30), entry("2026-11-10", 34), entry("2026-11-17", 32), entry("2026-11-24", 28),
      entry("2026-11-24", 3, false), entry("2026-11-30", 2, false), // nonbillable only in the current week → billable 0.0
    ];
    const res = await downloadWeeklyGoals({
      user_id: UID, year: 2026, weekly_billable_goal: 30, entries, now: atNoon("2026-11-30"),
    });
    expect(res.figures.current_week).toBe("11/30-12/6");
    expect(res.figures.week_billable).toBe(0);
    expect(res.figures.trailing_4wk_avg_billable).toBe(31);
    expect(res.figures.trailing_4wk_avg_billable_raw).toBe(31);
    expect(res.figures.trailing_4wk_weeks).toEqual(["11/2-11/8", "11/9-11/15", "11/16-11/22", "11/23-11/29"]);
  });
});

// ─── Item 4: no missing weeks, date order ──────────────────────────────────
describe("weekly array — zero-filled and chronological", () => {
  it("fills gaps through the last completed week", () => {
    const m = weeksToReport([atNoon("2026-01-05")], 2026, atNoon("2026-02-11"));
    expect(m.map(ymd)).toEqual(["2026-01-05", "2026-01-12", "2026-01-19", "2026-01-26", "2026-02-02"]);
  });

  it("stops at the last week of a past year", () => {
    const m = weeksToReport([atNoon("2025-12-15")], 2025, atNoon("2026-11-30"));
    expect(m.map(ymd)).toEqual(["2025-12-15", "2025-12-22", "2025-12-29"]);
  });

  it("builds a 0.0 row with over_under = −goal for an empty week", () => {
    const rows = buildWeeklyRows(new Map(), 2026, 30, atNoon("2026-03-02"));
    expect(rows).toEqual([]); // no entries → no first week
    const t = { ...emptyTotals(), billable: 10, billableRaw: 10 };
    const r2 = buildWeeklyRows(new Map([["2026-02-09", t]]), 2026, 30, atNoon("2026-03-02"));
    expect(r2.map((r) => r.week)).toEqual(["2/9-2/15", "2/16-2/22", "2/23-3/1"]);
    expect(r2[1]).toMatchObject({ billable: 0, nonbillable: 0, total_tracked: 0, over_under: -30 });
  });

  describe("generate_weekly_goals tool", () => {
    let handler: (p: any) => Promise<any>;
    beforeEach(() => {
      const server: any = { tool: (name: string, _d: string, _s: any, h: any) => { if (name === "generate_weekly_goals") handler = h; } };
      registerScorecardTools(server);
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-28T12:00:00")); // Wednesday; last completed week = 1/19–1/25
    });
    afterEach(() => vi.useRealTimers());

    it("entries in weeks 1, 2, 4 → week 3 present as 0.0; cross-year week first", async () => {
      cls.classify.mockResolvedValueOnce([
        entry("2026-01-19", 31),            // week 4
        entry("2026-01-02", 12),            // week 1 (12/29–1/4, straddles the prior year)
        entry("2026-01-06", 25), entry("2026-01-07", 2, false), // week 2
      ]);
      const out = JSON.parse((await handler({ user_id: UID, year: 2026, weekly_billable_goal: 30, exclude_internal: true })).content[0].text);
      expect(out.weekly.map((w: any) => w.week)).toEqual(["12/29-1/4", "1/5-1/11", "1/12-1/18", "1/19-1/25"]);
      expect(out.weekly[0]).toMatchObject({ week_start: "2025-12-29", billable: 12, over_under: -18 });
      expect(out.weekly[2]).toMatchObject({ billable: 0, nonbillable: 0, total_tracked: 0, billable_goal: 30, over_under: -30 });
      expect(out.weekly[3]).toMatchObject({ billable: 31, over_under: 1 });
    });

    it("keeps the in-progress week when it already has time", async () => {
      cls.classify.mockResolvedValueOnce([entry("2026-01-13", 20), entry("2026-01-27", 4)]);
      const out = JSON.parse((await handler({ user_id: UID, year: 2026, weekly_billable_goal: 30, exclude_internal: true })).content[0].text);
      expect(out.weekly.map((w: any) => w.week)).toEqual(["1/12-1/18", "1/19-1/25", "1/26-2/1"]);
      expect(out.weekly[1].billable).toBe(0);
    });
  });
});

// ─── Item 2: drop departed timekeepers from the batch ──────────────────────
describe("download_all_weekly_goals — inactive timekeepers", () => {
  const roster = Array.from({ length: 9 }, (_, i) => ({
    name: `Timekeeper ${i + 1}`, user_id: 800000000 + i, goal: 30, group: i < 5 ? "A" : "B",
  }));
  const users = roster.map((r, i) => ({ id: r.user_id, name: r.name, enabled: !(i === 2 || i === 7) }));

  it("partition: disabled in Clio or on the former list → excluded; missing from Clio → kept", () => {
    const p = partitionGoalsRoster(roster, users.filter((u) => u.id !== roster[0].user_id), new Set([roster[4].user_id]));
    expect(p.active.map((r) => r.user_id)).toEqual([0, 1, 3, 5, 6, 8].map((i) => roster[i].user_id));
    expect(p.excluded_inactive.map((x) => [x.name, x.reason])).toEqual([
      ["Timekeeper 3", "inactive_in_clio"],
      ["Timekeeper 5", "former_timekeeper_list"],
      ["Timekeeper 8", "inactive_in_clio"],
    ]);
  });

  it("FORMER_TIMEKEEPER_IDS parses comma/space separated IDs", () => {
    expect([...formerTimekeeperIdsFromEnv("123, 456 789,,x")]).toEqual([123, 456, 789]);
    expect(formerTimekeeperIdsFromEnv(undefined).size).toBe(0);
  });

  const run = async (includeInactive: boolean, fetchUsers = async () => users) => {
    const generateSheet = vi.fn(async (p: any) => ({ filename: `${p.user_id}.xlsx`, box_file_id: "1", box_url: "u" }));
    const classify = vi.fn(async () => []);
    const res = await runAllWeeklyGoals(
      { year: 2026, folderId: "", excludeInternal: true, includeInactive, roster },
      { generateSheet: generateSheet as any, classify: classify as any, fetchUsers, formerIds: () => new Set() },
    );
    return { out: JSON.parse(res.content[0].text), generateSheet, classify };
  };

  it("roster of 9 with 2 inactive → 7 sheets; excluded_inactive lists the 2", async () => {
    const { out, generateSheet, classify } = await run(false);
    expect(generateSheet).toHaveBeenCalledTimes(7);
    expect(out.count).toBe(7);
    expect(out.excluded_inactive.map((x: any) => x.name)).toEqual(["Timekeeper 3", "Timekeeper 8"]);
    expect((classify.mock.calls[0] as any)[0].userIds).not.toContain(roster[2].user_id);
  });

  it("include_inactive=true → 9 sheets, nothing excluded", async () => {
    const { out, generateSheet } = await run(true);
    expect(generateSheet).toHaveBeenCalledTimes(9);
    expect(out.count).toBe(9);
    expect(out.excluded_inactive).toEqual([]);
  });

  it("a failed /users lookup does not sink the batch and is reported", async () => {
    const { out, generateSheet } = await run(false, async () => { throw new Error("503"); });
    expect(generateSheet).toHaveBeenCalledTimes(9);
    expect(out.inactive_check_error).toMatch(/503/);
  });
});

