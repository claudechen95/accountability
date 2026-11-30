import type { TargetChange } from "./types";

// Pure geometry and formatting for the "target over time" chart. Kept out of lib/kv.ts so the
// step-line maths can be tested without Redis, and out of the component so the component is only
// SVG.

const DAY_MS = 86_400_000;

function toMs(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function fromMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((toMs(to) - toMs(from)) / DAY_MS);
}

export function shiftDate(date: string, days: number): string {
  return fromMs(toMs(date) + days * DAY_MS);
}

/**
 * Times per week a target works out to. Daily and weekly targets have to share one axis, and
 * per-week is the only unit both convert into cleanly: moving Salad from 6x/week to daily is an
 * increase (6 → 7), which plotting raw targetCount would draw as a collapse from 6 to 1.
 */
export function weeklyEquivalent(target: Pick<TargetChange, "frequency" | "targetCount">): number {
  return target.frequency === "daily" ? target.targetCount * 7 : target.targetCount;
}

/** A target on its own, with no date attached - what a habit was being asked for. */
export type TargetSpec = Pick<TargetChange, "frequency" | "targetCount">;

/**
 * The target the habit was being held to on `date`.
 *
 * This is what makes a past period scorable against what was actually asked of the user at the
 * time, rather than against whatever the target happens to be today. Raising a 3x/week habit to
 * 5x used to retroactively turn every 3x and 4x week behind it into a miss, which wiped out a
 * streak as the reward for aiming higher - the single thing that made streaks read as broken.
 *
 * `changes` must be in chronological order (`getTargetHistory` sorts them). Three cases:
 *   - no records at all (a habit whose target has never moved): the current target, which is the
 *     only one it has ever had.
 *   - a date before the first record: that first record. It's either the habit's real start
 *     (`created`) or the target it already had when we first noticed a change (`backfilled`) -
 *     either way it's the best evidence for everything earlier, and the chart draws that run
 *     open-ended for the same reason.
 *   - otherwise the last record on or before the date. Several edits in one day collapse to the
 *     last, since they're sorted by `at` within the day - and a `backfilled` record is written
 *     just before the edit that revealed it, so the edit wins its own date.
 */
export function targetAsOf(changes: TargetChange[], date: string, current: TargetSpec): TargetSpec {
  if (changes.length === 0) return current;
  let answer = changes[0];
  for (const change of changes) {
    if (change.date > date) break;
    answer = change;
  }
  return { frequency: answer.frequency, targetCount: answer.targetCount };
}

export function formatTarget(target: Pick<TargetChange, "frequency" | "targetCount">): string {
  return `${target.targetCount}x/${target.frequency === "daily" ? "day" : "week"}`;
}

export function sameTarget(
  a: Pick<TargetChange, "frequency" | "targetCount">,
  b: Pick<TargetChange, "frequency" | "targetCount">
): boolean {
  return a.frequency === b.frequency && a.targetCount === b.targetCount;
}

/** A run of days a vacation plan asked something other than the habit's normal target. */
export interface VacationTargetSpan extends TargetSpec {
  start: string; // YYYY-MM-DD, inclusive
  end: string;   // YYYY-MM-DD, inclusive
}

/** A vacation span as the chart draws it, on the same per-week axis as the segments. */
export interface VacationSegment {
  start: string;
  end: string;
  perWeek: number;
  /** A week planned off: the line drops to zero rather than to a count. */
  paused: boolean;
  label: string;
}

export interface TargetSegment {
  start: string;      // YYYY-MM-DD this target took effect (clamped to the chart's domain)
  end: string;        // YYYY-MM-DD it stopped applying, or today for the current target
  frequency: "daily" | "weekly";
  targetCount: number;
  perWeek: number;
  label: string;
}

export interface TargetStep {
  date: string;
  from: TargetSegment;
  to: TargetSegment;
  direction: "up" | "down";
}

export interface TargetTrend {
  segments: TargetSegment[];
  steps: TargetStep[];
  domainStart: string;
  domainEnd: string;
  /** What vacation weeks asked instead, clipped to the domain; empty when there were none. */
  vacation: VacationSegment[];
  /** The first segment has no known start date, so the chart draws it running off the left edge. */
  openStart: boolean;
  minPerWeek: number;
  maxPerWeek: number;
}

// How much empty runway to leave before the first change, so the first step reads as a step
// rather than as the line starting part-way up the axis.
const LEAD_IN_DAYS = 14;

/**
 * Collapse a raw record list into the step line to draw, or null when there's no trend to show -
 * a habit whose target never moved is a flat line, which is just noise on the card.
 *
 * Records with the same date collapse to the last one written that day: changing 3x → 4x → 3x in
 * one sitting is not two steps, it's no change at all, and drawing zero-width segments for it
 * would be a lie about a day the user never actually spent at 4x.
 *
 * `endDate` is where the line stops - today for a tracked habit, its graduation date for a
 * graduated one, so the chart covers the same span as the grid above it.
 */
export function buildTargetTrend(
  changes: TargetChange[],
  endDate: string,
  vacation: VacationTargetSpan[] = [],
  current?: TargetSpec
): TargetTrend | null {
  const ordered = [...changes].sort((a, b) => (a.date === b.date ? a.at - b.at : a.date < b.date ? -1 : 1));

  const perDate: TargetChange[] = [];
  for (const change of ordered) {
    const prev = perDate[perDate.length - 1];
    // A backfilled record shares its date with the change that revealed it but describes the run
    // *before* it, so it's never the loser of a same-day collapse - dropping it would leave the
    // first change with nothing to step down from, which is every habit older than this feature.
    if (prev && prev.date === change.date && prev.origin !== "backfilled") perDate.pop();
    perDate.push(change);
  }

  const distinct: TargetChange[] = [];
  for (const change of perDate) {
    if (distinct.length > 0 && sameTarget(distinct[distinct.length - 1], change)) continue;
    distinct.push(change);
  }

  // Only vacation days that have happened, or are happening: the line stops at `endDate`.
  const visibleVacation = vacation.filter((v) => v.start <= endDate).sort((a, b) => (a.start < b.start ? -1 : 1));

  // A target that never moved is a flat line, which is just noise - unless a vacation week asked
  // for something else, when the flat line is the baseline that makes the vacation line readable.
  if (distinct.length < 2 && visibleVacation.length === 0) return null;
  if (distinct.length === 0 && !current) return null;

  const first = distinct[0] ?? { ...current!, date: visibleVacation[0].start, at: 0, origin: "backfilled" as const };
  if (distinct.length === 0) distinct.push(first);

  const openStart = first.origin !== "created";
  const anchor = distinct[1]?.date ?? visibleVacation[0]?.start;
  let domainStart = openStart ? shiftDate(anchor, -LEAD_IN_DAYS) : first.date;
  // A vacation can predate the first change on record; the chart still has to reach it.
  if (visibleVacation[0] && visibleVacation[0].start < domainStart) domainStart = visibleVacation[0].start;
  // Never behind the last change: an endDate earlier than it would draw that segment backwards.
  const lastChange = distinct[distinct.length - 1].date;
  const domainEnd = endDate > lastChange ? endDate : lastChange;

  const segments: TargetSegment[] = distinct.map((change, i) => {
    const next = distinct[i + 1];
    return {
      start: i === 0 ? domainStart : change.date,
      end: next ? next.date : domainEnd,
      frequency: change.frequency,
      targetCount: change.targetCount,
      perWeek: weeklyEquivalent(change),
      label: formatTarget(change),
    };
  });

  // A reshape that lands on the same per-week level (7x/week → 1x/day) counts as "up": it's a
  // tightening - every day now has to carry one - even though the weekly total is unchanged.
  const steps: TargetStep[] = segments.slice(1).map((segment, i) => ({
    date: segment.start,
    from: segments[i],
    to: segment,
    direction: segment.perWeek >= segments[i].perWeek ? "up" : "down",
  }));

  const vacationSegments: VacationSegment[] = visibleVacation.filter((v) => v.end >= domainStart).map((v) => ({
    start: v.start < domainStart ? domainStart : v.start,
    end: v.end > domainEnd ? domainEnd : v.end,
    perWeek: weeklyEquivalent(v),
    paused: v.targetCount === 0,
    label: v.targetCount === 0 ? "off" : formatTarget(v),
  }));

  const levels = [...segments.map((s) => s.perWeek), ...vacationSegments.map((v) => v.perWeek)];
  return {
    segments,
    steps,
    vacation: vacationSegments,
    domainStart,
    domainEnd,
    openStart,
    minPerWeek: Math.min(...levels),
    maxPerWeek: Math.max(...levels),
  };
}

/**
 * The distinct y levels to label, each carrying the most recent wording used at that level - two
 * targets can land on the same per-week level (7x/week and 1x/day) and the newer one is the one
 * worth showing.
 */
export function targetLevels(trend: TargetTrend): { perWeek: number; label: string }[] {
  const byLevel = new Map<number, string>();
  for (const segment of trend.segments) byLevel.set(segment.perWeek, segment.label);
  // A level only a vacation week reaches is labelled by the vacation's wording ("off" at zero).
  for (const v of trend.vacation) if (!byLevel.has(v.perWeek)) byLevel.set(v.perWeek, v.label);
  return Array.from(byLevel, ([perWeek, label]) => ({ perWeek, label }))
    .sort((a, b) => a.perWeek - b.perWeek);
}

/** Month boundaries inside the domain, for the x-axis ticks. */
export function monthTicks(trend: TargetTrend): { date: string; label: string }[] {
  const ticks: { date: string; label: string }[] = [];
  const [sy, sm] = trend.domainStart.split("-").map(Number);
  for (let i = 0; i < 60; i++) {
    const date = fromMs(Date.UTC(sy, sm - 1 + i, 1));
    if (date < trend.domainStart) continue;
    if (date > trend.domainEnd) break;
    ticks.push({
      date,
      label: new Date(date + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", timeZone: "UTC" }),
    });
  }
  return ticks;
}
