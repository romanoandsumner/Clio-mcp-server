// Pure helpers for the weekly goal sheets (generate_weekly_goals,
// download_weekly_goals, download_all_weekly_goals). No Clio or Box I/O here,
// so the week arithmetic and roster filtering are unit-testable with synthetic
// data. Classification (billable vs nonbillable) is NOT touched here — see
// classifiedHours.ts for that.

import { emptyTotals, type HoursTotals } from "./classifiedHours";
import { round1 } from "../utils/num";

// ─── Week arithmetic (Monday–Sunday weeks, server-local dates at noon) ──────

const DAY_MS = 24 * 60 * 60 * 1000;

/** A YYYY-MM-DD string (or Date) as a local-time Date at noon, so DST shifts
 *  can never push it across a day boundary. */
export function atNoon(d: string | Date): Date {
  if (typeof d === "string") return new Date(d.slice(0, 10) + "T12:00:00");
  const out = new Date(d);
  out.setHours(12, 0, 0, 0);
  return out;
}

/** Monday (local noon) of the Monday–Sunday week containing `d`. */
export function mondayOf(d: string | Date): Date {
  const x = atNoon(d);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
}

export function addDays(d: Date, n: number): Date {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

/** Local YYYY-MM-DD (never toISOString, which can shift the day). */
export function ymd(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** The "M/D-M/D" label the sheets and the weekly array use for a week. */
export function weekLabel(monday: Date): string {
  const sun = addDays(monday, 6);
  return `${monday.getMonth() + 1}/${monday.getDate()}-${sun.getMonth() + 1}/${sun.getDate()}`;
}

/** Monday of the most recent COMPLETED Monday–Sunday week as of `now`, i.e. the
 *  week before the one `now` falls in. The week the call is made in is never
 *  complete — on a Monday the last completed week is the one that ended the
 *  day before. */
export function lastCompletedWeekMonday(now: Date = new Date()): Date {
  return addDays(mondayOf(now), -7);
}

/** True when the week starting `monday` ended before the week containing `now`. */
export function isCompletedWeek(monday: Date, now: Date = new Date()): boolean {
  return atNoon(monday).getTime() <= lastCompletedWeekMonday(now).getTime();
}

/**
 * Trailing average over the `n` most recent COMPLETED weeks among `weekMondays`
 * (chronological). The in-progress week is never counted. When fewer than `n`
 * completed weeks exist (early January), averages over those available; returns
 * avg null when there are none.
 */
export function trailingCompletedAverage(
  weekMondays: Date[],
  valueFor: (monday: Date, index: number) => number,
  now: Date = new Date(),
  n = 4,
): { avg: number | null; indices: number[] } {
  let last = -1;
  for (let i = 0; i < weekMondays.length; i++) {
    if (isCompletedWeek(weekMondays[i], now)) last = i;
  }
  if (last < 0) return { avg: null, indices: [] };
  const indices: number[] = [];
  for (let j = Math.max(0, last - n + 1); j <= last; j++) indices.push(j);
  const sum = indices.reduce((s, j) => s + valueFor(weekMondays[j], j), 0);
  return { avg: sum / indices.length, indices };
}

/**
 * The contiguous run of week Mondays a person's weekly array must cover: from
 * the week of their first entry through the last completed week (capped at the
 * last week that starts in `year`), extended to include any later week that
 * already has entries (the in-progress week). Gaps — weeks with no time — are
 * included, so the caller emits a 0.0 row for them. Chronological, so the
 * cross-year week (e.g. 12/29–1/4) sorts first, not last.
 */
export function weeksToReport(entryMondays: Date[], year: number, now: Date = new Date()): Date[] {
  if (entryMondays.length === 0) return [];
  const times = entryMondays.map((d) => atNoon(d).getTime());
  const first = new Date(Math.min(...times));
  const maxEntry = Math.max(...times);
  const lastMondayOfYear = mondayOf(new Date(year, 11, 31, 12));
  const lastCompleted = lastCompletedWeekMonday(now);
  const endTime = Math.max(
    Math.min(lastCompleted.getTime(), lastMondayOfYear.getTime()),
    maxEntry,
  );
  const out: Date[] = [];
  // Step by calendar day (not ms) so DST never drifts the Monday.
  for (let d = atNoon(first); d.getTime() <= endTime + DAY_MS / 2; d = addDays(d, 7)) out.push(d);
  return out;
}

// ─── Roster filtering: drop people who have left ────────────────────────────

export type GoalsRosterMember = { name: string; user_id: number; goal: number; group: string };
export type ClioUserStatus = { id: number; name?: string; enabled?: boolean | null };

export type ExcludedTimekeeper = {
  name: string;
  user_id: number;
  group: string;
  reason: "inactive_in_clio" | "former_timekeeper_list";
};

/** Former-timekeeper user IDs from FORMER_TIMEKEEPER_IDS (comma/space
 *  separated). Lets the firm drop someone before Clio deactivates them. */
export function formerTimekeeperIdsFromEnv(raw: string | undefined = process.env.FORMER_TIMEKEEPER_IDS): Set<number> {
  const ids = new Set<number>();
  for (const tok of String(raw ?? "").split(/[\s,;]+/)) {
    const n = Number(tok);
    if (tok && Number.isFinite(n) && n > 0) ids.add(n);
  }
  return ids;
}

/**
 * Split the goals roster into the people who get a sheet and the people who
 * are dropped. A member is dropped when Clio reports them disabled
 * (enabled === false) or their user ID is on the former-timekeeper list. A
 * member Clio doesn't return at all is kept (absence is not proof of
 * departure). include_inactive restores the old behavior: everyone gets a sheet
 * and nobody is listed as excluded.
 */
export function partitionGoalsRoster<T extends GoalsRosterMember>(
  roster: readonly T[],
  users: readonly ClioUserStatus[] | null,
  formerIds: ReadonlySet<number>,
  includeInactive = false,
): { active: T[]; excluded_inactive: ExcludedTimekeeper[] } {
  if (includeInactive) return { active: [...roster], excluded_inactive: [] };
  const enabledById = new Map<number, boolean | null | undefined>();
  for (const u of users ?? []) enabledById.set(Number(u.id), u.enabled);
  const active: T[] = [];
  const excluded_inactive: ExcludedTimekeeper[] = [];
  for (const m of roster) {
    const reason: ExcludedTimekeeper["reason"] | null =
      enabledById.get(m.user_id) === false ? "inactive_in_clio"
        : formerIds.has(m.user_id) ? "former_timekeeper_list"
          : null;
    if (reason) excluded_inactive.push({ name: m.name, user_id: m.user_id, group: m.group, reason });
    else active.push(m);
  }
  return { active, excluded_inactive };
}

// ─── generate_weekly_goals weekly array ─────────────────────────────────────


export type WeeklyGoalsRow = {
  week: string;
  week_start: string;
  billable: number;
  billable_raw: number;
  internal_reclassified: number;
  nonbillable: number;
  total_tracked: number;
  billable_goal: number;
  over_under: number;
};

/**
 * The `weekly` array for generate_weekly_goals. `weeks` is keyed by the
 * week's Monday (YYYY-MM-DD). Every week from the person's first week through
 * the last completed week gets a row — a week with no time reads billable 0.0,
 * nonbillable 0.0, over_under = −goal — and rows are in date order.
 */
export function buildWeeklyRows(
  weeks: ReadonlyMap<string, HoursTotals>,
  year: number,
  goal: number,
  now: Date = new Date(),
): WeeklyGoalsRow[] {
  const mondays = weeksToReport([...weeks.keys()].map((k) => atNoon(k)), year, now);
  return mondays.map((mon) => {
    const data = weeks.get(ymd(mon)) ?? emptyTotals();
    return {
      week: weekLabel(mon),
      week_start: ymd(mon),
      billable: round1(data.billable),
      billable_raw: round1(data.billableRaw),
      internal_reclassified: round1(data.internalHours),
      nonbillable: round1(data.nonbillable),
      total_tracked: round1(data.billable + data.nonbillable),
      billable_goal: goal,
      over_under: round1(data.billable - goal),
    };
  });
}
