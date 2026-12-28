import { Redis } from "@upstash/redis";
import type { Goal, GoalStatus, NudgeCandidate, CheckInRecord, WeeklyNote, MoodEntry, ReflectionPrompt, TargetChange } from "./types";
import { sameTarget, targetAsOf, type TargetSpec, type VacationTargetSpan } from "./target-history";
import { CARRYOVER_WINDOW_MIN, toMinutes } from "./nudges";
import { addDaysToDateStr, dayOfWeek, weekKeyForDate, weeksInRange } from "./dates";

export { addDaysToDateStr };
import { HIDEABLE_TABS } from "./tabs";
import { MAX_PUSH_SUBSCRIPTIONS, type PushSubscriptionRecord } from "./push";
import { instrumentRedis, span } from "./perf";
import { cached, peek, prime, invalidate } from "./request-cache";

// Every command is its own HTTPS round trip to Upstash, so command *count* is the thing that
// decides how slow a request feels. `instrumentRedis` counts them per request - see lib/perf.ts.
const kv = instrumentRedis(
  new Redis({
    url: process.env.UPSTASH_REDIS_REST_URL!,
    token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    cache: "no-store",
  })
);

// Normalize the ?user= param: "alan" and empty both map to undefined (un-prefixed namespace).
// Call this in every API route when reading the user query param.
export function resolveUser(param: string | null | undefined): string | undefined {
  if (!param || param === "alan") return undefined;
  return param;
}

// Namespace Redis keys by user. No userId → Alan's existing un-prefixed keys (backward compat).
function k(userId: string | undefined, key: string): string {
  return userId ? `${userId}:${key}` : key;
}

// --- Default goals seeded on first run ---
const DEFAULT_GOALS: Goal[] = [
  {
    id: "gym",
    name: "Gym session",
    emoji: "🏋️",
    frequency: "weekly",
    targetCount: 1,
  },
  {
    id: "protein",
    name: "Protein drink",
    emoji: "🥤",
    frequency: "weekly",
    targetCount: 5,
  },
  {
    id: "sleep",
    name: "7+ hr sleep",
    emoji: "😴",
    frequency: "daily",
    targetCount: 1,
  },
];

// --- Settings ---
export async function getRemindHour(userId?: string): Promise<number> {
  const val = await kv.get<number>(k(userId, "settings:remindHour"));
  return val ?? 20; // default 8 PM PST
}

export async function setRemindHour(hour: number, userId?: string): Promise<void> {
  await kv.set(k(userId, "settings:remindHour"), hour);
}

// --- Vacation mode ---
// Windows are kept forever (not just the active one) so streak walks that later pass back
// over an old vacation window still know to treat those days as neutral, not missed.
/**
 * What one habit is being asked for during one week of a vacation.
 *
 * `targetCount` is in the habit's own unit - times that week for a weekly habit, times a day for
 * a daily one - and **0 is the pause**: the habit is not expected at all that week, its days are
 * neutral in the grid and in every streak walk, and it sends nothing. A non-zero target is a
 * habit the user has decided to keep going at some level while away, so it is scored and nudged
 * like any other week, just against this number.
 *
 * The nudge fields override the habit's own for the week, which is the other half of planning a
 * vacation deliberately: a 21:00 reminder is for an ordinary evening at home, not for one three
 * time zones away.
 */
export interface VacationGoalPlan {
  targetCount: number;
  // For a daily habit only: `targetCount` is a count for the whole week ("4 days this week")
  // rather than per day. The week is scored the way a weekly habit's is, and every other week of
  // the habit is untouched. Ignored on a weekly habit, whose count is already per week.
  perWeek?: boolean;
  nudgeTime?: string;      // "HH:MM" PST
  nudgeDays?: number[];    // 0=Sun…6=Sat, weekly habits
  nudgeEnabled?: boolean;  // false silences the habit for the week without excusing it
}

/** One ISO week of a vacation, with an entry for every habit tracked when it was planned. */
export interface VacationWeekPlan {
  week: string; // "2026-W43"
  goals: Record<string, VacationGoalPlan>;
}

export interface VacationWindow {
  startDate: string; // YYYY-MM-DD PST, inclusive
  endDate: string; // YYYY-MM-DD PST, inclusive
  // The habits this window pauses outright - every habit planned at 0 for at least one of its
  // weeks. Derived from `plan` on write, and kept as a field because it's what the banners count
  // and what windows written before planning existed carry instead of a plan.
  goalIds: string[];
  // One entry per ISO week the window touches. Absent on windows written before the planner,
  // which is why every reader falls back to `goalIds` rather than treating a missing plan as
  // "nothing was paused".
  plan?: VacationWeekPlan[];
  // An open-ended pause of the single habit in `goalIds`, made from its card rather than planned
  // as a trip. It is stored beside the trips so every scoring path (grid, streak walks, nudges,
  // reflection prompts) treats it as a vacation of that habit with no plan, which is excused.
  // Everything that manages *trips* must skip these.
  pause?: boolean;
}

// An open pause has no end date; this sorts after every real one.
const PAUSE_OPEN_END = "9999-12-31";

// Every save of a plan, appended rather than overwritten. `settings:vacation` only ever holds
// the live window - scheduling fresh "always replaces any window that hasn't fully ended yet" -
// and the planner never prefills a habit's existing choice, so re-opening it to fix one thing
// means re-deciding everything. Without this log, whatever a habit was actually asked for that
// week is gone the moment the plan is edited again, with nothing left to show it ever existed.
export interface VacationPlanVersion {
  startDate: string;
  endDate: string;
  plan: VacationWeekPlan[];
  savedAt: number;
}

export async function getVacationHistory(userId?: string): Promise<VacationPlanVersion[]> {
  const key = k(userId, "vacation-history");
  const raw = await kv.lrange<string | VacationPlanVersion>(key, 0, -1);
  return raw.map((entry) => (typeof entry === "string" ? JSON.parse(entry) : entry));
}

// A window with no plan pauses the habits it lists outright, which is the same thing as planning
// them at 0 for every week it covers. Collapsing the two here is what lets the readers below -
// the vacation grid colour, the target resolver and the nudge overrides - each be one lookup.
const PAUSED_FOR_WEEK: VacationGoalPlan = { targetCount: 0 };

/**
 * What a vacation says about this habit on this day, or null if no vacation covers it.
 *
 * A window covers the dates it names, no more. A plan is still decided a whole ISO week at a
 * time, because a weekly habit's target is one number for the week, so for a weekly habit (or a
 * daily one planned as "N days this week") the plan governs every day of its week, including the
 * days outside the window. A daily habit is held to the plan only on the days inside the window;
 * the rest of that week runs at its normal target.
 */
function vacationPlanFor(
  goalId: string,
  dateStr: string,
  windows: VacationWindow[],
  frequency: "daily" | "weekly" = "daily"
): VacationGoalPlan | null {
  const week = weekKeyForDate(dateStr);
  for (const w of windows) {
    const inRange = dateStr >= w.startDate && dateStr <= w.endDate;
    const entry = w.plan?.find((p) => p.week === week)?.goals[goalId];
    if (entry && (inRange || frequency === "weekly" || (entry.perWeek && entry.targetCount > 0))) {
      return entry;
    }
    if (!inRange) continue;
    // A habit created after the plan was written has no entry in it, so it falls back to the
    // window's own list rather than being silently treated as planned-and-kept.
    if (!entry && w.goalIds.includes(goalId)) return PAUSED_FOR_WEEK;
  }
  return null;
}

/** Whether a vacation plan - of any kind, paused or kept - governs this habit on this day. */
function isVacationPlanned(
  goalId: string,
  dateStr: string,
  windows: VacationWindow[],
  frequency: "daily" | "weekly" = "daily"
): boolean {
  return vacationPlanFor(goalId, dateStr, windows, frequency) !== null;
}

/**
 * Whether a vacation window covers this habit on this day, whatever target the plan gave it. This
 * is what the grid shades. It is deliberately broader than `isVacationDay`: a habit kept running
 * at a reduced target during a trip is still on a trip, so its days are drawn as vacation even
 * though they are scored rather than excused.
 */
function inVacationWindow(dateStr: string, windows: VacationWindow[], goalId: string): boolean {
  const week = weekKeyForDate(dateStr);
  return windows.some(
    (w) =>
      dateStr >= w.startDate &&
      dateStr <= w.endDate &&
      (!!w.plan?.find((p) => p.week === week)?.goals[goalId] || w.goalIds.includes(goalId))
  );
}

/**
 * Whether this day is excused for this habit - neutral in the grid, and neither counted nor
 * broken by any streak walk. A vacation week the user chose to keep the habit running in is
 * *not* excused: they planned to do it, so it's scored.
 */
function isVacationDay(dateStr: string, windows: VacationWindow[], goalId: string): boolean {
  // Only the dates a window names are excused, whatever the habit's frequency: a weekly habit
  // planned off for a week is scored as that week's target, but the grid shades the trip itself.
  for (const w of windows) {
    if (dateStr < w.startDate || dateStr > w.endDate) continue;
    const entry = w.plan?.find((p) => p.week === weekKeyForDate(dateStr))?.goals[goalId];
    if (entry) return entry.targetCount === 0;
    if (w.goalIds.includes(goalId)) return true;
  }
  return false;
}

/**
 * The target this habit was being held to on this day - the one number every past period is
 * judged against. Two layers, in order:
 *   1. a vacation week's plan, which is the user deciding in advance what this week would ask
 *      for (0 = not at all);
 *   2. the target history, i.e. what the habit's target was at the time (`targetAsOf`).
 *
 * The plan moves the count, and shape only in one case: a daily habit planned as "N days this
 * week" (`perWeek`) resolves as weekly for that week and no other. Anything else leaves the shape
 * alone, because the streak walks read the frequency to know whether they're still looking at the
 * same habit - a real daily-to-weekly change ends the run, a per-week plan must not.
 */
function targetOn(
  goal: Goal,
  changes: TargetChange[],
  dateStr: string,
  windows: VacationWindow[]
): TargetSpec {
  const base = targetAsOf(changes, dateStr, goal);
  const planned = vacationPlanFor(goal.id, dateStr, windows, base.frequency);
  if (!planned) return base;
  // A week can say "N days this week" about a daily habit, which is the one place a plan changes
  // the shape. The reshape lasts for that week and no longer; `perWeekPlanned` is how the day
  // walk tells it apart from a daily habit that really became a weekly one.
  if (perWeekPlanned(goal, changes, dateStr, windows)) {
    return { frequency: "weekly", targetCount: planned.targetCount };
  }
  return { frequency: base.frequency, targetCount: planned.targetCount };
}

/** Whether a vacation plan holds this daily habit to a count for the whole week on this day. */
function perWeekPlanned(
  goal: Goal,
  changes: TargetChange[],
  dateStr: string,
  windows: VacationWindow[]
): boolean {
  const planned = vacationPlanFor(goal.id, dateStr, windows);
  return (
    !!planned?.perWeek &&
    planned.targetCount > 0 &&
    targetAsOf(changes, dateStr, goal).frequency === "daily"
  );
}

/**
 * How a per-week plan stands for the week containing `dateStr`: how many days carry a check-in,
 * whether the week is over, and whether it reached its number. One read of the week's keys, which
 * the request cache usually already holds.
 */
async function perWeekStanding(
  goal: Goal,
  dateStr: string,
  targetCount: number,
  userId?: string
): Promise<{ closed: boolean; met: boolean }> {
  const weekDates = getWeekDatesForDate(dateStr);
  const daysDone = await getWeeklyDaysCompleted(goal.id, weekDates, userId);
  return { closed: weekDates[weekDates.length - 1] < getTodayDate(), met: daysDone >= targetCount };
}

// Read 26 times in one `GET /api/goals` before the cache existed - once per goal by each of
// getDailyStreak, getWeeklyStreak and getReflectionPrompt. It's one small key that cannot change
// mid-request, so it's the clearest case there is for reading it once.
async function getVacationWindows(userId?: string): Promise<VacationWindow[]> {
  const key = k(userId, "settings:vacation");
  const stored = await cached(key, () => kv.get<VacationWindow[]>(key));
  // Pauses go first: the resolvers return at the first window that names a habit, and a habit
  // paused outright must not be overruled by a trip plan that keeps it running.
  return [...(stored ?? [])].sort((a, b) => Number(!!b.pause) - Number(!!a.pause));
}

// `date` defaults to today; the nudge dispatch passes an explicit one so a ladder still running
// after midnight is judged against the vacation state of the day it started on.
export async function getActiveVacation(userId?: string, date?: string): Promise<VacationWindow | null> {
  const on = date ?? getTodayDate();
  const windows = (await getVacationWindows(userId)).filter((w) => !w.pause);
  return windows.find((w) => w.startDate <= on && on <= w.endDate) ?? null;
}

// A window scheduled to start later — not yet in effect, so it doesn't pause anything yet.
export async function getUpcomingVacation(userId?: string): Promise<VacationWindow | null> {
  const today = getTodayDate();
  const windows = (await getVacationWindows(userId)).filter((w) => !w.pause);
  return windows.filter((w) => w.startDate > today).sort((a, b) => a.startDate.localeCompare(b.startDate))[0] ?? null;
}

/**
 * Schedule (or start) a vacation from a week-by-week plan.
 *
 * `goalIds` isn't passed in any more - it's whichever habits the plan puts at 0 in at least one
 * of its weeks. Deriving it rather than taking it is what keeps "paused" a single fact: the
 * banners count that list, and windows written before the planner existed carry only that list.
 */
export async function startVacation(
  startDate: string,
  endDate: string,
  plan: VacationWeekPlan[],
  userId?: string
): Promise<VacationWindow> {
  const today = getTodayDate();
  const windows = await getVacationWindows(userId);
  // Scheduling fresh always replaces any window that hasn't fully ended yet (active or
  // upcoming) — keep only windows that already ended.
  const past = windows.filter((w) => w.pause || w.endDate < today);
  const goalIds = Array.from(
    new Set(
      plan.flatMap((week) =>
        Object.entries(week.goals).filter(([, g]) => g.targetCount === 0).map(([id]) => id)
      )
    )
  );
  const window: VacationWindow = { startDate, endDate, goalIds, plan };
  past.push(window);
  await kv.set(k(userId, "settings:vacation"), past);
  invalidate(k(userId, "settings:vacation"));
  await kv.rpush(k(userId, "vacation-history"), JSON.stringify({ startDate, endDate, plan, savedAt: Date.now() }));
  return window;
}

// Ends an active vacation early (trims to yesterday, preserving vacation-day history) or
// cancels a not-yet-started scheduled one outright (nothing to preserve — it never began).
export async function endVacationNow(userId?: string): Promise<void> {
  const today = getTodayDate();
  const windows = await getVacationWindows(userId);
  const idx = windows.findIndex((w) => !w.pause && w.startDate <= today && today <= w.endDate);
  if (idx !== -1) {
    // Days already spent on vacation stay tagged vacation; today onward behaves normally again.
    windows[idx] = { ...windows[idx], endDate: addDaysToDateStr(today, -1) };
    await kv.set(k(userId, "settings:vacation"), windows.filter((w) => w.startDate <= w.endDate));
    invalidate(k(userId, "settings:vacation"));
    return;
  }
  const upcomingIdx = windows.findIndex((w) => !w.pause && w.startDate > today);
  if (upcomingIdx !== -1) {
    windows.splice(upcomingIdx, 1);
    await kv.set(k(userId, "settings:vacation"), windows);
    invalidate(k(userId, "settings:vacation"));
  }
}

/** Whether this habit is under an open pause on this day. */
function isPausedOn(goalId: string, dateStr: string, windows: VacationWindow[]): boolean {
  return windows.some(
    (w) => w.pause && w.goalIds.includes(goalId) && w.startDate <= dateStr && dateStr <= w.endDate
  );
}

/**
 * Pause one habit from today until it is resumed. A paused day is excused like a vacation day:
 * no nudges, no reflection prompt, and neither counted nor broken by a streak walk. Pausing an
 * already-paused habit changes nothing.
 */
export async function pauseGoal(goalId: string, userId?: string): Promise<void> {
  const today = getTodayDate();
  const key = k(userId, "settings:vacation");
  const stored = (await kv.get<VacationWindow[]>(key)) ?? [];
  if (isPausedOn(goalId, today, stored)) return;
  stored.push({ startDate: today, endDate: PAUSE_OPEN_END, goalIds: [goalId], pause: true });
  await kv.set(key, stored);
  invalidate(key);
}

/**
 * End a habit's open pause. Days already spent paused stay excused (the pause is trimmed to
 * yesterday); a pause begun today and undone today leaves no trace.
 */
export async function resumeGoal(goalId: string, userId?: string): Promise<void> {
  const yesterday = addDaysToDateStr(getTodayDate(), -1);
  const key = k(userId, "settings:vacation");
  const stored = (await kv.get<VacationWindow[]>(key)) ?? [];
  const next = stored
    .map((w) =>
      w.pause && w.goalIds.includes(goalId) && w.endDate === PAUSE_OPEN_END ? { ...w, endDate: yesterday } : w
    )
    .filter((w) => w.startDate <= w.endDate);
  await kv.set(key, next);
  invalidate(key);
}

// --- Escalating text nudges ---
function secondsUntilMidnightPST(): number {
  const now = new Date();
  const pstNow = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  const msSinceMidnight =
    pstNow.getHours() * 3600000 + pstNow.getMinutes() * 60000 + pstNow.getSeconds() * 1000;
  return Math.ceil((86400000 - msSinceMidnight) / 1000);
}

/**
 * How long a nudge claim has to survive. Not midnight: a habit nudging at 23:30 is still being
 * called about at 00:10, all of it filed under the
 * date the evening started on. Expiring at midnight would drop that ladder's "already sent"
 * record mid-flight, and the next tick would cheerfully start it again from slot 0.
 *
 * Carries the same CARRYOVER_WINDOW_MIN the dispatch route stops looking back at, so the keys
 * outlive the last tick that can read them by exactly the margin they need and no more.
 */
function nudgeClaimTtl(): number {
  return secondsUntilMidnightPST() + CARRYOVER_WINDOW_MIN * 60;
}

// "This habit is finished nudging for today." Set when the user answers - by text (the inbound
// webhook) or by picking up the phone (the dispatch route) - and it's a full exit for that
// habit: no further texts, no calls.
//
// Keyed per goal, and that is the whole point. The flag it replaced was per *user*, so a reply
// to a habit nudging at 11am silenced a habit that wouldn't have said a word until 9pm - which
// is not something the user can have meant, since that habit hadn't asked them anything yet.
// Answering mutes what was actually asking at the time; anything whose nudge time is still
// ahead runs its own ladder later, untouched.
export async function isNudgeMuted(userId: string | undefined, goalId: string, date: string): Promise<boolean> {
  return !!(await kv.get(k(userId, `nudge:muted:${goalId}:${date}`)));
}

export async function setNudgeMuted(userId: string | undefined, goalId: string, date: string): Promise<void> {
  await kv.set(k(userId, `nudge:muted:${goalId}:${date}`), 1, { ex: nudgeClaimTtl() });
}

// "Hold this habit until this minute, then carry on." Set by a text reply of the shape
// `1 2 until 15:30` (see lib/snooze.ts). It is not a mute: texts and calls wait until the
// minute and then the ladder resumes.
//
// `untilMin` is minutes from midnight of the nudge day named by `date`, the same frame as
// every other deadline in the ladder, so a hold that ends after midnight stores 1500 rather
// than 60. A later reply for the same habit overwrites it.
export async function getNudgeSnoozedUntil(
  userId: string | undefined,
  goalId: string,
  date: string
): Promise<number | null> {
  const v = await kv.get<number>(k(userId, `nudge:snoozed-until:${goalId}:${date}`));
  return typeof v === "number" ? v : null;
}

export async function setNudgeSnoozedUntil(
  userId: string | undefined,
  goalId: string,
  date: string,
  untilMin: number
): Promise<void> {
  await kv.set(k(userId, `nudge:snoozed-until:${goalId}:${date}`), untilMin, { ex: nudgeClaimTtl() });
}

// Atomically claims one of a habit's three text slots for the day (slot times come from
// nudgeSlots in lib/nudges.ts). Returns true if this call claimed it, false if an earlier tick
// already sent that reminder. Claiming BEFORE sending — rather than checking a "last sent"
// timestamp and writing after — means two overlapping or retried dispatch runs can't both pass
// the check. Keyed per goal rather than per user so each habit escalates on its own schedule.
export async function claimNudgeSlot(
  userId: string | undefined,
  goalId: string,
  date: string,
  slotIndex: number
): Promise<boolean> {
  const result = await kv.set(k(userId, `nudge:sent:${goalId}:${date}:${slotIndex}`), 1, {
    nx: true,
    ex: nudgeClaimTtl(),
  });
  return result !== null;
}

// `atMin` on every call attempt below is minutes from midnight of the *nudge day* named by
// `date`, so a step that happens after midnight stores 1450 rather than the "00:10" that would
// sort before everything else in its own ladder. See the header of lib/nudges.ts.

// One record per call attempt (step 4 rings up to MAX_CALL_ATTEMPTS times). `sid` is filled in
// after Twilio accepts the call, so a later tick can ask what became of it; it's absent when the
// claim succeeded but the send then failed.
export interface CallAttempt {
  at: number; // minutes from midnight of the nudge day; >= 1440 means after midnight
  sid?: string;
}

// Claims attempt number `attempt` before dialling, the same before-not-after discipline as
// claimNudgeSlot: two overlapping dispatch runs must not both ring the phone. Keyed per goal,
// like the text slots, since each habit runs its own call ladder off its own third text.
export async function claimCallAttempt(
  userId: string | undefined,
  goalId: string,
  date: string,
  attempt: number,
  atMin: number
): Promise<boolean> {
  const result = await kv.set(k(userId, `nudge:call:${goalId}:${date}:${attempt}`), { at: atMin }, {
    nx: true,
    ex: nudgeClaimTtl(),
  });
  return result !== null;
}

// Safe to overwrite without nx: only the tick that won the claim above ever gets here. Several
// habits due on the same tick share one placed call, so they share its sid too.
export async function recordCallSid(
  userId: string | undefined,
  goalId: string,
  date: string,
  attempt: number,
  atMin: number,
  sid: string
): Promise<void> {
  await kv.set(k(userId, `nudge:call:${goalId}:${date}:${attempt}`), { at: atMin, sid }, {
    ex: nudgeClaimTtl(),
  });
}

// One habit's attempts so far, oldest first. Reads the whole fixed-size range in one round trip
// and stops at the first gap, so the array length is the attempt count.
export async function getCallAttempts(
  userId: string | undefined,
  goalId: string,
  date: string,
  maxAttempts: number
): Promise<CallAttempt[]> {
  const keys = Array.from({ length: maxAttempts }, (_, i) =>
    k(userId, `nudge:call:${goalId}:${date}:${i}`)
  );
  const raw = await kv.mget<CallAttempt[]>(...keys);
  const attempts: CallAttempt[] = [];
  for (const entry of raw) {
    if (!entry) break;
    attempts.push(entry);
  }
  return attempts;
}

// --- Period helpers ---
export function getTodayDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
  }).format(new Date()); // YYYY-MM-DD in PST/PDT
}

// "HH:MM" 24hr in PST/PDT, comparable lexicographically against Goal.nudgeTime.
/** Minutes since PST midnight. The nudge ladder's clock - see the header of lib/nudges.ts. */
export function getPstMinutesNow(): number {
  return toMinutes(getPstTimeHHMM());
}

export function getPstTimeHHMM(): string {
  const now = new Date();
  const hour = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hour12: false }).format(now);
  const minute = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", minute: "numeric" }).format(now);
  return `${String(Number(hour) % 24).padStart(2, "0")}:${String(Number(minute)).padStart(2, "0")}`;
}

// The ISO-8601 week a date falls in, defaulting to today in PST. The arithmetic itself lives in
// lib/dates.ts, because the notes page and the vacation planner both need it in the browser and
// a second copy of it drifted out of step with the stored notes once already.
//
// It must agree with getWeekDatesForDate (which weekly goals are scored over) and with
// getWeekLabel (which renders a key back into "Week of <Monday>"). Both are Monday-based and
// anchored on Jan 4, so ISO is the convention that makes all three line up.
export function getWeekKey(date?: string): string {
  return weekKeyForDate(date ?? getTodayDate());
}

// The pre-ISO week numbering this app used until Aug 2026: weeks were phased off whatever
// weekday Jan 4 landed on, so in 2026 they ran Sunday–Saturday and drifted a week out from the
// Monday-based labels. Kept solely to read back the handful of weekly check-in keys written
// while it was live - data written under a broken scheme still has to be read under it.
function legacyWeekKey(dateStr: string): string {
  const local = new Date(dateStr + "T12:00:00");
  const jan4 = new Date(local.getFullYear(), 0, 4);
  const daysDiff = Math.floor((local.getTime() - jan4.getTime()) / 86400000);
  const week = Math.ceil((daysDiff + jan4.getDay() + 1) / 7);
  return `${local.getFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function getPeriodKey(frequency: "daily" | "weekly"): string {
  return frequency === "daily" ? getTodayDate() : getWeekKey();
}

// Returns the 7 YYYY-MM-DD dates (Mon–Sun) for the week containing dateStr
function getWeekDatesForDate(dateStr: string): string[] {
  const [y, m, d] = dateStr.split("-").map(Number);
  const ref = new Date(Date.UTC(y, m - 1, d, 12));
  const dayOfWeek = (ref.getUTCDay() + 6) % 7; // 0=Mon
  ref.setUTCDate(ref.getUTCDate() - dayOfWeek); // rewind to Monday
  return Array.from({ length: 7 }, (_, i) => {
    const day = new Date(ref);
    day.setUTCDate(ref.getUTCDate() + i);
    return [
      day.getUTCFullYear(),
      String(day.getUTCMonth() + 1).padStart(2, "0"),
      String(day.getUTCDate()).padStart(2, "0"),
    ].join("-");
  });
}

/**
 * The one way check-in counts are read. Every caller - the current period, a streak walk, the
 * 91-day history grid - goes through here, which is what makes the request cache effective:
 * whichever caller asks first pays for the round trip and the rest are free.
 *
 * One `mget` for whatever isn't cached, and nothing at all when it all is. Returns counts keyed
 * by date (not by Redis key), since that's what every caller actually wants.
 */
async function readCheckins(goalId: string, dates: string[], userId?: string): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const missing: string[] = [];

  await Promise.all(
    dates.map(async (date) => {
      const hit = peek<number | null>(k(userId, `checkin:${goalId}:${date}`));
      if (hit) counts.set(date, (await hit) ?? 0);
      else missing.push(date);
    })
  );

  if (missing.length > 0) {
    const keys = missing.map((d) => k(userId, `checkin:${goalId}:${d}`));
    const fetched = await kv.mget<(number | null)[]>(...keys);
    missing.forEach((date, i) => {
      const value = fetched[i] ?? null;
      prime(keys[i], value);
      counts.set(date, value ?? 0);
    });
  }

  return counts;
}

/** A single date's count, read through the same batch/cache path as everything else. */
async function readCheckin(goalId: string, date: string, userId?: string): Promise<number> {
  return (await readCheckins(goalId, [date], userId)).get(date) ?? 0;
}

// Count how many days in the given week had ≥1 check-in.
// Falls back to the legacy weekly key (checkin:{id}:{YYYY-WXX}) for data recorded before the
// switch to daily storage, counting it as 1 day if the weekly key has ≥1 check-in.
async function getWeeklyDaysCompleted(goalId: string, weekDates: string[], userId?: string): Promise<number> {
  const counts = await readCheckins(goalId, weekDates, userId);
  const fromDaily = weekDates.filter((d) => (counts.get(d) ?? 0) >= 1).length;
  if (fromDaily > 0) return fromDaily;

  // Legacy fallback: weekly key stored before per-day tracking, under the old week numbering.
  const legacyKey = k(userId, `checkin:${goalId}:${legacyWeekKey(weekDates[0])}`);
  const legacy = await cached(legacyKey, () => kv.get<number>(legacyKey));
  return (legacy ?? 0) >= 1 ? 1 : 0;
}

// Unified: completed count for the period containing `date` (days for weekly goals, raw count
// for daily). `date` defaults to today - the nudge dispatch is the only caller that passes one,
// so a ladder that ran past midnight scores the evening it belongs to rather than the fresh day.
export async function getCompletedThisPeriod(goal: Goal, userId?: string, date?: string): Promise<number> {
  const on = date ?? getTodayDate();
  if (goal.frequency === "daily") {
    return getCheckInsForPeriod(goal.id, on, userId);
  }
  return getWeeklyDaysCompleted(goal.id, getWeekDatesForDate(on), userId);
}

/**
 * The habits a nudge tick has to judge, scored against one nudge day. Deliberately much
 * narrower than getGoalStatuses: the ladder needs two counts per habit, where a full status also
 * walks the streak and builds a reflection prompt - work a cron tick throws away.
 *
 * Vacation is resolved for the same date, so a ladder still running at 00:30 isn't suddenly
 * paused by a vacation window that began at midnight.
 */
export async function getNudgeCandidates(date: string, userId?: string): Promise<NudgeCandidate[]> {
  const [goals, windows] = await Promise.all([getGoals(userId), getVacationWindows(userId)]);
  // A vacation week can move a habit's reminder time, change which days it nudges on, silence it
  // for the week, or drop it entirely (target 0). Applying all of that here, to the candidate
  // the ladder is built from, means nothing downstream - the pending predicate, the slot maths,
  // the call script - has to know a vacation is on.
  return Promise.all(
    goals
      .filter((g) => !isGraduated(g) && !isVacationDay(date, windows, g.id))
      .map(async (goal) => {
        const planned = vacationPlanFor(goal.id, date, windows, goal.frequency);
        // "N days this week" on a daily habit: the ladder sees a weekly habit for that week, so
        // it's pending until the week's number is met and a texted done is one check-in.
        const perWeek = !!planned?.perWeek && planned.targetCount > 0 && goal.frequency === "daily";
        const effective: Goal = planned
          ? {
              ...goal,
              ...(perWeek ? { frequency: "weekly" as const } : {}),
              targetCount: planned.targetCount,
              ...(planned.nudgeTime ? { nudgeTime: planned.nudgeTime } : {}),
              ...(planned.nudgeDays ? { nudgeDays: planned.nudgeDays } : {}),
              ...(planned.nudgeEnabled === false ? { nudgeEnabled: false } : {}),
            }
          : goal;
        const [completedThisPeriod, todayCount] = await Promise.all([
          getCompletedThisPeriod(effective, userId, date),
          getCheckInsForPeriod(goal.id, date, userId),
        ]);
        return { ...effective, completedThisPeriod, todayCount };
      })
  );
}

// Stable per-user 1..N ids used by text nudges ("reply 2") — reassigned compactly by current
// array order whenever a goal is added or removed, so numbers never have gaps.
export function renumberGoals(goals: Goal[]): void {
  goals.forEach((g, i) => {
    g.nudgeNumber = i + 1;
  });
}

// --- Goals ---
export async function getGoals(userId?: string): Promise<Goal[]> {
  return span("getGoals", () => loadGoals(userId));
}

async function loadGoals(userId?: string): Promise<Goal[]> {
  let goals = await kv.get<Goal[]>(k(userId, "goals"));
  if (!goals) {
    // Only seed Alan's default goals for his namespace; other users start empty
    if (!userId) {
      await kv.set("goals", DEFAULT_GOALS);
      return DEFAULT_GOALS;
    }
    return [];
  }

  // Migrations — Alan's namespace only
  if (!userId) {
    let changed = false;

    if (!goals.find((g) => g.id === "sleep")) {
      goals.push({ id: "sleep", name: "7+ hr sleep", emoji: "😴", frequency: "daily", targetCount: 1 });
      changed = true;
    }

    if (!goals.find((g) => g.id === "emotional-checkin")) {
      goals.push({
        id: "emotional-checkin",
        name: "Emotional Check-in",
        emoji: "🧠",
        frequency: "daily",
        targetCount: 1,
        type: "mood",
      });
      changed = true;
    }

    // Eye ointment bumped from 5x to 6x/week (June 2026)
    const eyeGoal = goals.find((g) => g.name === "Eye ointment" && g.targetCount === 5);
    if (eyeGoal) {
      eyeGoal.targetCount = 6;
      changed = true;
    }

    // Salad upgraded from 6x/week to daily (June 2026); preserve weekly streak as offset
    const saladGoal = goals.find((g) => g.id === "salad" && g.frequency === "weekly");
    if (saladGoal) {
      const oldWeeklyStreak = await getWeeklyStreak(saladGoal, userId);
      saladGoal.streakOffset = oldWeeklyStreak * 7;
      saladGoal.frequency = "daily";
      saladGoal.targetCount = 1;
      changed = true;
    }

    if (changed) await kv.set(k(userId, "goals"), goals);
  }

  // Backfill nudgeNumber for all users (not just Alan) — runs whenever any goal is missing it,
  // e.g. after the migrations above added a goal, or for pre-existing goals from before this
  // field existed.
  if (goals.some((g) => g.nudgeNumber == null)) {
    renumberGoals(goals);
    await kv.set(k(userId, "goals"), goals);
  }

  return goals;
}

export async function saveGoals(goals: Goal[], userId?: string): Promise<void> {
  await kv.set(k(userId, "goals"), goals);
}

/**
 * Whether each goal has ever been checked in, for every goal in one round trip.
 *
 * `getReflectionPrompt` needs this per goal, which was 13 separate `llen`s - the second largest
 * block of round trips in `GET /api/goals` once the duplicate reads were gone. Priming the cache
 * up front means the per-goal calls read it for free, and nothing about `getReflectionPrompt`
 * had to learn it's being called in a batch.
 */
async function primeHistoryLengths(goals: Goal[], userId?: string): Promise<void> {
  const keys = goals.filter((g) => !isGraduated(g)).map((g) => k(userId, `history:${g.id}`));
  if (keys.length === 0) return;
  // The list's tail is the habit's first ever check-in (nothing trims these lists), which bounds
  // the reflection lookback to days the habit actually existed for. It rides in this pipeline
  // rather than being read per goal, so it's free: two commands in one round trip, not two.
  const pipeline = kv.pipeline();
  for (const key of keys) {
    pipeline.llen(key);
    pipeline.lrange(key, -1, -1);
  }
  const results = await pipeline.exec();
  keys.forEach((key, i) => {
    prime(key, (results[i * 2] as number) ?? 0);
    prime(firstCheckInSlot(key), checkInRecordDate((results[i * 2 + 1] as unknown[])?.[0]));
  });
}

/**
 * Cache slot for a history list's oldest entry. Distinct from the list key itself, which holds
 * that list's `llen` - two different reads of one key, so they can't share a slot.
 */
function firstCheckInSlot(historyKey: string): string {
  return `${historyKey}#first`;
}

/** The `date` off a stored `CheckInRecord`, which Upstash may hand back parsed or as JSON. */
function checkInRecordDate(raw: unknown): string | null {
  if (!raw) return null;
  const record = (typeof raw === "string" ? JSON.parse(raw) : raw) as CheckInRecord;
  return record?.date ?? null;
}

/** The day this habit was first checked in, or null if it never has been. */
async function getFirstCheckInDate(goalId: string, userId?: string): Promise<string | null> {
  const historyKey = k(userId, `history:${goalId}`);
  return cached(firstCheckInSlot(historyKey), async () =>
    checkInRecordDate((await kv.lrange(historyKey, -1, -1))[0])
  );
}

/**
 * Every per-day key the fan-out below will ask for, in one `mget`, before the per-goal work
 * starts: each goal's current week, plus the reflection lookback window for the daily ones.
 *
 * `getCompletedThisPeriod`, `getCheckInsForPeriod` and the first block of the streak walk all
 * want the current week, and they run inside one `Promise.all` - so they ask concurrently, all
 * miss the cache, and each issues its own read. Priming first turns those into cache hits. This
 * is the one place that has to know the fan-out is happening; everything downstream stays
 * unaware.
 *
 * The lookback window rides along rather than being a second batch because an `mget`'s cost is
 * the round trip and almost nothing else - measured flat at ~10ms from 13 keys to 390 - so the
 * number that matters is that this stays *one* command however many habits and days it covers.
 */
async function primeDayKeys(goals: Goal[], userId?: string): Promise<void> {
  const tracked = goals.filter((g) => !isGraduated(g));
  if (tracked.length === 0) return;
  const thisWeek = getWeekDatesForDate(getTodayDate());
  const lookback = reflectionWindowDates();
  const keys = tracked.flatMap((g) => {
    // Only daily goals sweep the window. A weekly goal's prompt is scored against one week and
    // names a day inside it, so it never looks further back than these seven days - and unlike
    // the daily one it doesn't check for an existing reflection, so it reads no reflection keys.
    const days =
      g.frequency === "daily"
        ? Array.from(new Set(thisWeek.concat(lookback)))
        : thisWeek;
    return [
      ...days.map((d) => k(userId, `checkin:${g.id}:${d}`)),
      ...(g.frequency === "daily" ? lookback.map((d) => k(userId, `reflection:${g.id}:${d}`)) : []),
    ];
  });
  const values = await kv.mget<(unknown | null)[]>(...keys);
  keys.forEach((key, i) => prime(key, values[i] ?? null));
}

export async function getGoalStatuses(userId?: string): Promise<GoalStatus[]> {
  // The vacation key doesn't depend on the goals list, so it rides in the same wave rather than
  // waiting for one. Its readers are the streak walks two waves later, and the request cache
  // hands them this promise.
  const [goals] = await Promise.all([getGoals(userId), getVacationWindows(userId)]);
  // Target history joins the priming wave now that the streak walks and the reflection prompt
  // all score past periods against it - one pipeline for every habit, rather than an `lrange`
  // each from inside the per-goal fan-out below.
  await Promise.all([
    primeHistoryLengths(goals, userId),
    primeDayKeys(goals, userId),
    primeTargetHistories(goals, userId),
  ]);
  return Promise.all(
    goals.map(async (goal) => {
      // A graduated habit isn't tracked any more, so there's nothing to recompute - its run was
      // frozen the day it graduated. Reporting it as complete keeps every existing "is this
      // outstanding?" check (nudges, done-filtering) answering "no" without needing to know
      // about graduation at all.
      if (isGraduated(goal)) {
        return {
          ...goal,
          completedThisPeriod: goal.targetCount,
          periodTarget: goal.targetCount,
          periodFrequency: goal.frequency,
          vacationOverride: false,
          paused: false,
          isDone: true,
          streak: goal.graduatedRun ?? 0,
          todayCount: 0,
          reflection: null,
          canGraduate: false,
        };
      }

      const todayStr = getTodayDate();
      const [changes, windows] = await Promise.all([
        getTargetHistory(goal.id, userId),
        getVacationWindows(userId),
      ]);
      // A vacation week substitutes its own target. Zero is "paused", not "already done".
      // The stored target stays on the habit so the editor cannot persist the vacation number.
      const periodTarget = targetOn(goal, changes, todayStr, windows).targetCount;
      // The shape of *this* period, which only differs from the habit's own for a daily habit
      // planned as "N days this week". The habit itself keeps its frequency, so the editor still
      // opens on the real one.
      const periodFrequency = perWeekPlanned(goal, changes, todayStr, windows) ? "weekly" : goal.frequency;
      const [completed, streak, todayCount, reflection] = await Promise.all([
        span("completedThisPeriod", () =>
          getCompletedThisPeriod({ ...goal, frequency: periodFrequency }, userId)
        ),
        span("streak", () => getStreak(goal, userId)),
        span("todayCount", () => getCheckInsForPeriod(goal.id, getTodayDate(), userId)),
        span("reflectionPrompt", () => getReflectionPrompt(goal, userId)),
      ]);
      return {
        ...goal,
        completedThisPeriod: completed,
        periodTarget,
        periodFrequency,
        vacationOverride: isVacationPlanned(goal.id, todayStr, windows, goal.frequency),
        paused: isPausedOn(goal.id, todayStr, windows),
        isDone: periodTarget > 0 && completed >= periodTarget,
        streak,
        todayCount,
        reflection,
        canGraduate: canGraduate(goal, streak),
      };
    })
  );
}

// --- Target history ---
// What each habit has been asked to hit, and since when. Appended only, never rewritten.
// Past periods are scored against it (`targetAsOf`, then a vacation week via `targetOn`),
// including the home screen's current period. The ladder does not read it: a nudge uses the
// live target, with that week's vacation plan applied on top.

function sortTargetChanges(raw: (string | TargetChange)[]): TargetChange[] {
  const changes = raw.map((entry) => (typeof entry === "string" ? (JSON.parse(entry) as TargetChange) : entry));
  return changes.sort((a, b) => (a.date === b.date ? a.at - b.at : a.date < b.date ? -1 : 1));
}

export async function getTargetHistory(goalId: string, userId?: string): Promise<TargetChange[]> {
  const key = k(userId, `target-history:${goalId}`);
  const raw = await span("targetHistory", () =>
    cached(key, () => kv.lrange<string | TargetChange>(key, 0, -1))
  );
  return sortTargetChanges(raw);
}

/**
 * Every goal's target history in one round trip, for the history page which draws all of them.
 *
 * These are lists, so `mget` can't batch them - a pipeline can. Thirteen separate `lrange`s was
 * the last unbatched fan-out in `GET /api/history`.
 */
export async function primeTargetHistories(goals: Goal[], userId?: string): Promise<void> {
  if (goals.length <= 1) return; // one `lrange` is cheaper than a pipeline round trip
  const keys = goals.map((g) => k(userId, `target-history:${g.id}`));
  const pipeline = kv.pipeline();
  for (const key of keys) pipeline.lrange(key, 0, -1);
  const lists = (await pipeline.exec()) as (string | TargetChange)[][];
  keys.forEach((key, i) => prime(key, lists[i] ?? []));
}

async function appendTargetChange(
  goalId: string,
  target: Pick<Goal, "frequency" | "targetCount">,
  origin: TargetChange["origin"],
  userId?: string
): Promise<void> {
  const record: TargetChange = {
    date: getTodayDate(),
    at: Date.now(),
    frequency: target.frequency,
    targetCount: target.targetCount,
    origin,
  };
  await kv.rpush(k(userId, `target-history:${goalId}`), JSON.stringify(record));
}

/**
 * Record what a habit's target became, if it in fact became anything new. Called on every goal
 * write, so the no-change case (renaming a habit, moving its nudge time) has to be a no-op -
 * otherwise the chart fills with steps the user never took.
 *
 * `previous` is undefined for a habit being created, which is the one case where we know a real
 * start date. When an existing habit changes and we have no record of what it was before - every
 * habit predating this feature, and anything a migration edited behind the API's back - the old
 * target is written first as a `backfilled` record so the chart has something to step down from.
 * Its date is wrong (it's the change date, not the true start), which is exactly why the trend
 * builder draws the segment before the first change as open-ended.
 */
export async function recordTargetChange(goal: Goal, previous: Goal | undefined, userId?: string): Promise<void> {
  if (!previous) {
    await appendTargetChange(goal.id, goal, "created", userId);
    return;
  }
  if (sameTarget(previous, goal)) return;

  const history = await getTargetHistory(goal.id, userId);
  const last = history[history.length - 1];
  if (!last || !sameTarget(last, previous)) {
    await appendTargetChange(goal.id, previous, "backfilled", userId);
  }
  await appendTargetChange(goal.id, goal, "edited", userId);
}

// --- Check-in records (individual events with timestamps) ---
export async function getCheckInRecords(goalId: string, limit = 200, userId?: string): Promise<CheckInRecord[]> {
  const raw = await kv.lrange<CheckInRecord>(k(userId, `history:${goalId}`), 0, limit - 1);
  return raw.sort((a, b) => b.timestamp - a.timestamp);
}

// --- Check-ins ---
export async function getCheckInsForPeriod(
  goalId: string,
  period: string,
  userId?: string
): Promise<number> {
  return readCheckin(goalId, period, userId);
}

export async function addCheckIn(goalId: string, date?: string, userId?: string): Promise<{ count: number }> {
  const goals = await getGoals(userId);
  const goal = goals.find((g) => g.id === goalId);
  if (!goal) throw new Error("Goal not found");
  // Graduated means untracked, so this is a real error rather than a no-op - the UI never
  // offers the check-in, and the history grid's backfill cells stop at the graduation date.
  // Anything still asking is out of date and should be told so.
  if (isGraduated(goal)) throw new GraduatedGoalError(goalId);

  const targetDate = date || getTodayDate();
  const checkinKey = k(userId, `checkin:${goalId}:${targetDate}`);
  const newCount = await kv.incr(checkinKey);
  invalidate(checkinKey, k(userId, `history:${goalId}`));

  const record: CheckInRecord = {
    goalId,
    timestamp: Date.now(),
    date: targetDate,
    week: getWeekKey(targetDate),
  };
  await kv.lpush(k(userId, `history:${goalId}`), JSON.stringify(record));

  return { count: newCount };
}

/**
 * Marks a past day done: tops it up to the target that day was scored against, which is what the
 * history grid's "mark this day as completed" promises. A single check-in is not enough for a
 * habit that asks for several a day - the cell would stay gray and the tap would look like it did
 * nothing. A day already at its target is left alone, so a repeated tap can't overshoot.
 */
export async function backfillDay(goalId: string, date: string, userId?: string): Promise<{ count: number }> {
  const goals = await getGoals(userId);
  const goal = goals.find((g) => g.id === goalId);
  if (!goal) throw new Error("Goal not found");

  const [current, changes, windows] = await Promise.all([
    readCheckin(goalId, date, userId),
    getTargetHistory(goalId, userId),
    getVacationWindows(userId),
  ]);
  const target = targetOn(goal, changes, date, windows);
  // Same rule `buildHistory` colours the cell by.
  // A day that asked for nothing (a vacation day) still takes one check-in when the user taps it
  // on purpose, which is what turns the cell green-and-sky rather than leaving the tap a no-op.
  const needed =
    target.targetCount === 0
      ? 1
      : target.frequency === "daily"
      ? target.targetCount
      : Math.min(1, target.targetCount);
  let count = current;
  for (; count < needed; count++) await addCheckIn(goalId, date, userId);
  return { count };
}

export async function undoCheckIn(goalId: string, userId?: string): Promise<{ count: number }> {
  const goals = await getGoals(userId);
  const goal = goals.find((g) => g.id === goalId);
  if (!goal) throw new Error("Goal not found");

  const today = getTodayDate();
  const key = k(userId, `checkin:${goalId}:${today}`);
  const current = await readCheckin(goalId, today, userId);
  if (current <= 0) return { count: 0 };

  const newCount = await kv.decr(key);
  invalidate(key);
  return { count: Math.max(0, newCount) };
}

// --- History ---
/** One day of a habit's history grid. `paused` is a single-habit pause, drawn apart from a trip. */
export interface HistoryCell {
  period: string;
  count: number;
  done: boolean;
  vacation: boolean;
  paused: boolean;
}

export async function getHistory(
  goal: Goal,
  periods: number,
  userId?: string
): Promise<HistoryCell[]> {
  return span("history.grid", () => buildHistory(goal, periods, userId));
}

/**
 * The grid's date labels, oldest first, ending on `endDate`. Shared with the priming pass so
 * they can't diverge.
 */
function historyLabels(periods: number, endDate: string = getTodayDate()): string[] {
  const [ty, tm, td] = endDate.split("-").map(Number);
  const labels: string[] = [];
  for (let i = periods - 1; i >= 0; i--) {
    const utcDate = new Date(Date.UTC(ty, tm - 1, td - i));
    labels.push([
      utcDate.getUTCFullYear(),
      String(utcDate.getUTCMonth() + 1).padStart(2, "0"),
      String(utcDate.getUTCDate()).padStart(2, "0"),
    ].join("-"));
  }
  return labels;
}

/**
 * The window one habit's grid covers.
 *
 * A graduated habit's window **ends at `graduatedAt`** rather than at today. The habit isn't
 * tracked any more - `addCheckIn` throws for it, so neither a check-in nor a backfill can ever
 * land - which means every day after graduation is a cell that could never hold anything. A
 * rolling window would therefore render a habit graduated more than `HISTORY_PERIODS` days ago as
 * a blank grid, needing a third "graduated" cell colour and a carve-out in anything that counts
 * cells.
 *
 * Freezing the window is the fix at the root: the card becomes the record of the run that earned
 * the graduation, and every cell in it is a day that was really tracked.
 */
function goalHistoryLabels(goal: Goal, periods: number): string[] {
  return historyLabels(periods, goal.graduatedAt);
}

async function buildHistory(
  goal: Goal,
  periods: number,
  userId?: string
): Promise<HistoryCell[]> {
  const labels = goalHistoryLabels(goal, periods);

  // Each day is judged against the target that was in effect *that* day, same as the streak
  // walk - otherwise raising a target repaints months of green grid gray, and the grid and the
  // streak start telling the user two different stories about the same week.
  const [counts, vacationWindows, changes] = await Promise.all([
    readCheckins(goal.id, labels, userId),
    getVacationWindows(userId),
    getTargetHistory(goal.id, userId),
  ]);
  // A day skipped on purpose is excused by the same kind of window as a pause, and its
  // reflection is what tells them apart: a paused day is never asked about, so it has none.
  const reflections = await getReflectionsForGoal(goal.id, labels, userId);
  return labels.map((period) => {
    const count = counts.get(period) ?? 0;
    const target = targetOn(goal, changes, period, vacationWindows);
    // `excused` is the scoring question (a day the plan asked nothing of); `vacation` is the
    // drawing question (a trip covers the day, even for a habit kept running at a reduced target).
    const excused = isVacationDay(period, vacationWindows, goal.id);
    const covered = excused || inVacationWindow(period, vacationWindows, goal.id);
    // A pause is stored as a vacation window so every scoring path excuses it, but it is not a
    // trip: it is drawn and named separately, and a trip covering the same day wins.
    const skipped = reflections[period] === SKIPPED_ON_PURPOSE;
    const pausedDay = vacationWindows.some(
      (w) => w.pause && period >= w.startDate && period <= w.endDate && w.goalIds.includes(goal.id)
    );
    const tripDay = vacationWindows.some(
      (w) =>
        !w.pause &&
        period >= w.startDate &&
        period <= w.endDate &&
        (!!w.plan?.find((pl) => pl.week === weekKeyForDate(period))?.goals[goal.id] || w.goalIds.includes(goal.id))
    );
    const vacation = covered && !(pausedDay && !tripDay);
    const paused = pausedDay && !tripDay && !skipped;
    // An excused day can't be *scored* done, but a check-in made anyway is still a check-in, and
    // the grid draws it as both. A weekly habit's week can also be planned at 0 while the days
    // outside the window are ordinary.
    const done = excused
      ? count >= 1
      : target.frequency === "daily"
      ? target.targetCount > 0 && count >= target.targetCount
      : count >= 1;
    return { period, count, done, vacation, paused };
  });
}

/** One habit's entry in the history page's payload. */
export interface GoalHistory {
  paused: boolean; // under an open pause today
  goal: Goal;
  entries: Awaited<ReturnType<typeof getHistory>>;
  streak: number;
  reflections: Record<string, string>;
  targetHistory: TargetChange[];
  /** What each vacation stretch asked of this habit, for the target chart's second line. */
  vacationTargets: VacationTargetSpan[];
}

/**
 * Runs of days a vacation plan held this habit to a target other than its normal one, merged
 * while consecutive days ask for the same thing. `targetCount: 0` is a week planned off. A week
 * kept at the habit's standing target is left out: it would draw on top of the normal line and
 * say nothing the normal line doesn't.
 */
export function vacationTargetSpans(
  goal: Goal,
  changes: TargetChange[],
  windows: VacationWindow[]
): VacationTargetSpan[] {
  const spans: VacationTargetSpan[] = [];
  // A pause or a skipped day is not a trip, so neither belongs on the vacation line.
  const trips = windows.filter((w) => !w.pause);
  // Plans are decided whole weeks at a time, so walk Monday to Sunday: the tail of a trip's
  // last week is governed by its plan even past the window's own endDate. A set, because two
  // trips in one week would otherwise report that week twice.
  const days = new Set<string>();
  for (const w of trips) {
    const from = addDaysToDateStr(w.startDate, -((dayOfWeek(w.startDate) + 6) % 7));
    const to = addDaysToDateStr(w.endDate, (7 - dayOfWeek(w.endDate)) % 7);
    for (let day = from; day <= to; day = addDaysToDateStr(day, 1)) days.add(day);
  }
  for (const day of Array.from(days).sort()) {
    if (!vacationPlanFor(goal.id, day, trips, goal.frequency)) continue;
    const spec = targetOn(goal, changes, day, trips);
    if (sameTarget(spec, targetAsOf(changes, day, goal))) continue;
    const last = spans[spans.length - 1];
    if (last && sameTarget(last, spec) && addDaysToDateStr(last.end, 1) === day) last.end = day;
    else spans.push({ start: day, end: day, ...spec });
  }
  return spans;
}

/** How many days the history grid shows. */
export const HISTORY_PERIODS = 91;

/**
 * The whole history page in one call, so `GET /api/history` and the server-rendered page can't
 * drift apart. `primeTargetHistories` runs first so the per-goal loop below reads all of them
 * from the request cache rather than issuing an `lrange` each.
 */
export async function getGoalHistories(userId?: string): Promise<GoalHistory[]> {
  // Vacation windows in the first wave, for the same reason as getGoalStatuses.
  const [goals] = await Promise.all([getGoals(userId), getVacationWindows(userId)]);

  // The grid's 91 days per goal is a superset of what the streak walks want, so fetch it all
  // first and every streak walk below becomes a cache hit. Without this the two race - they sit
  // in the same `Promise.all` - and both miss, costing an extra read per goal. It used to come
  // out right by accident, because the streak walk happened to block on an uncached vacation
  // read for exactly long enough; batching.test.ts caught that the moment vacation got faster.
  // Per goal, because a graduated habit's window ends at its graduation rather than at today -
  // priming the today-anchored range for it would miss the keys its grid actually reads.
  await Promise.all([
    primeTargetHistories(goals, userId),
    ...goals.map((g) => readCheckins(g.id, goalHistoryLabels(g, HISTORY_PERIODS), userId)),
    // Wide enough for both the grid and the written-day re-keying below, in one read per goal.
    ...goals.map((g) =>
      readReflections(g.id, historyLabels(HISTORY_PERIODS + REFLECTION_LOOKBACK_DAYS, g.graduatedAt), userId)
    ),
  ]);

  const windows = await getVacationWindows(userId);

  return Promise.all(
    goals.map(async (goal) => {
      // A graduated habit stopped being tracked, so recomputing its streak would just show it
      // decaying toward zero. Report the run frozen at graduation instead.
      const [entries, streak, targetHistory] = await Promise.all([
        getHistory(goal, HISTORY_PERIODS, userId),
        goal.graduatedAt ? Promise.resolve(goal.graduatedRun ?? 0) : getStreak(goal, userId),
        getTargetHistory(goal.id, userId),
      ]);

      // Keyed by the day the reflection was written, not the day it's about - see
      // `getReflectionsByWrittenDay`.
      const reflections = await getReflectionsByWrittenDay(goal.id, entries.map((e) => e.period), userId);

      return {
        goal,
        paused: isPausedOn(goal.id, getTodayDate(), windows),
        entries,
        streak,
        reflections,
        targetHistory,
        vacationTargets: vacationTargetSpans(goal, targetHistory, windows),
      };
    })
  );
}

// --- Streak calculation ---
export async function getStreak(goal: Goal, userId?: string): Promise<number> {
  if (goal.frequency === "daily") {
    return span("streak.daily", () => getDailyStreak(goal, userId));
  }
  return span("streak.weekly", () => getWeeklyStreak(goal, userId));
}

/**
 * How far back a streak walk reads per round trip, as a sequence of growing blocks.
 *
 * The walk used to `await` one `get` per day inside the loop, so its cost scaled with the streak
 * it was measuring: a 100-day streak meant 100 serialized round trips, which at a realistic
 * 30ms RTT is three seconds for one habit. A block is fetched only if the previous one ran out
 * with the streak still alive, so the walk still stops as soon as the streak breaks.
 *
 * The sizes **grow** rather than being one fixed width, because `mget` is not free per key: a
 * flat 60-day block measured 45ms against 12ms for a small one, and 13 goals each pulling 60-80
 * keys cost more in payload than the round trips it saved - the first attempt at this fix was
 * a wash for exactly that reason. Growing means the common case (a streak of a few days) pays
 * one small read, while a year-long streak still finishes in five round trips instead of 365.
 *
 * Each list sums to the full walk: 365 days, 52 weeks.
 */
const STREAK_DAY_BLOCKS = [14, 28, 56, 112, 155];
const STREAK_WEEK_BLOCKS = [4, 8, 16, 24];

async function getDailyStreak(goal: Goal, userId?: string): Promise<number> {
  let streak = 0;
  const today = getTodayDate();
  const [vacationWindows, changes] = await Promise.all([
    getVacationWindows(userId),
    getTargetHistory(goal.id, userId),
  ]);

  const perWeekStandings = new Map<string, { closed: boolean; met: boolean }>();
  let start = 0;
  outer: for (const width of STREAK_DAY_BLOCKS) {
    const block = Array.from({ length: width }, (_, j) => addDaysToDateStr(today, -(start + j)));
    const counts = await readCheckins(goal.id, block, userId);

    for (let j = 0; j < block.length; j++) {
      const dateKey = block[j];
      const target = targetOn(goal, changes, dateKey, vacationWindows);
      // Nothing was being asked for - a vacation day, or a week planned off. Neutral: there's no
      // bar to clear, so it can neither extend the run nor end it.
      if (target.targetCount === 0) continue;
      // A daily habit planned as "N days this week". Judged a week at a time, because the
      // reshape below would otherwise end the run at the first such day: a day with a check-in
      // counts, an empty one is neutral while the week can still reach its number or did, and a
      // week that closed short ends the run - the same reading the weekly walk gives its own
      // current and closed weeks.
      if (perWeekPlanned(goal, changes, dateKey, vacationWindows)) {
        const weekKey = getWeekDatesForDate(dateKey)[0];
        let standing = perWeekStandings.get(weekKey);
        if (!standing) {
          standing = await perWeekStanding(goal, dateKey, target.targetCount, userId);
          perWeekStandings.set(weekKey, standing);
        }
        if (standing.closed && !standing.met) break outer;
        if ((counts.get(dateKey) ?? 0) >= 1) streak++;
        continue;
      }
      // The habit was a weekly one back here, so there's no per-day bar to hold these days to.
      // The run under the current shape started at the reshape; anything earned before it is
      // what `streakOffset` carries forward, and only for the reshape we did that for by hand.
      if (target.frequency !== "daily") break outer;
      if ((counts.get(dateKey) ?? 0) >= target.targetCount) {
        streak++;
      } else {
        // Don't break on today if not yet checked in
        if (start + j > 0) break outer;
      }
    }
    start += width;
  }
  // Add any streak days preserved from a prior frequency change
  if (streak > 0 && goal.streakOffset) {
    streak += goal.streakOffset;
  }
  return streak;
}

async function getWeeklyStreak(goal: Goal, userId?: string): Promise<number> {
  let streak = 0;
  const todayStr = getTodayDate();
  const [vacationWindows, changes] = await Promise.all([
    getVacationWindows(userId),
    getTargetHistory(goal.id, userId),
  ]);

  // Same block strategy as the daily walk: pull a block of weeks' worth of days in one read,
  // then judge each week from the cache. Ten weeks is 70 date keys - still one `mget`.
  let start = 0;
  outer: for (const width of STREAK_WEEK_BLOCKS) {
    const weeks = Array.from({ length: width }, (_, j) =>
      getWeekDatesForDate(addDaysToDateStr(todayStr, -(start + j) * 7))
    );
    // The legacy weekly keys ride along in the same read. They live under the same
    // `checkin:{goalId}:{suffix}` shape, so they batch with the dates rather than costing a
    // sequential `get` each for every week that has no daily check-ins.
    await readCheckins(goal.id, [...weeks.flat(), ...weeks.map((w) => legacyWeekKey(w[0]))], userId);

    for (let j = 0; j < weeks.length; j++) {
      const weekDates = weeks[j];
      // Reads through the cache the block above just filled, so this costs no round trip -
      // except for the legacy weekly-key fallback, which only fires for a week with no days.
      const daysCompleted = await getWeeklyDaysCompleted(goal.id, weekDates, userId);
      // The week is held to the target as it stood at the week's end - the last call the user
      // made that applies to it. A week run at 3x stays a win after the habit moves to 5x.
      const target = targetOn(goal, changes, weekDates[weekDates.length - 1], vacationWindows);
      // Any paused day makes the week neutral. Under a vacation plan a week is all-or-nothing
      // (one target for the whole week, 0 meaning off), but a window written before planning
      // existed can cover a Wednesday to a Friday, and half a week is not a week to judge.
      const paused = weekDates.some((wd) => isVacationDay(wd, vacationWindows, goal.id));
      if (!paused && target.frequency !== "weekly") break outer; // was a daily habit then
      if (!paused && daysCompleted >= target.targetCount) {
        streak++;
      } else if (paused) {
        continue;
      } else {
        if (start + j > 0) break outer;
      }
    }
    start += width;
  }
  return streak;
}

// --- Graduation ---

// How many consecutive periods at target before we offer to graduate a habit. A weekly habit's
// period is a week, a daily habit's is a day - so this is 4 weeks either way, which is long
// enough to mean something without being unreachable.
const GRADUATION_PERIODS = 4;

// How long "not yet" holds. Two weeks, not one: the user has just told us they still want to
// work on this, and re-asking every few days turns an achievement into nagging.
const GRADUATION_SNOOZE_DAYS = 14;

// The run (in the units getStreak returns - days for daily, weeks for weekly) that makes a
// habit eligible.
function graduationThreshold(goal: Goal): number {
  return goal.frequency === "daily" ? GRADUATION_PERIODS * 7 : GRADUATION_PERIODS;
}

export function isGraduated(goal: Goal): boolean {
  return !!goal.graduatedAt;
}

// Thrown when something tries to check in a habit that has graduated. Its own type so the API
// layer can answer 409 (your view of this habit is stale) rather than 500 (we broke).
export class GraduatedGoalError extends Error {
  constructor(goalId: string) {
    super(`Goal "${goalId}" has graduated and is no longer tracked`);
    this.name = "GraduatedGoalError";
  }
}

// Whether to offer graduation, given a run we've already computed. Mood logging is excluded:
// it's a journal, not a habit to master, so "you've got this one down" is meaningless for it.
function canGraduate(goal: Goal, streak: number): boolean {
  if (isGraduated(goal) || goal.type === "mood") return false;
  if (streak < graduationThreshold(goal)) return false;
  return !goal.graduationSnoozedUntil || goal.graduationSnoozedUntil <= getTodayDate();
}

// Freeze the habit's current run onto the goal and stop tracking it. The run is captured here,
// at the one moment it's still computable - after this the check-ins stop, so recomputing it
// later would only ever show it decaying.
export async function graduateGoal(goalId: string, userId?: string): Promise<void> {
  const goals = await getGoals(userId);
  const goal = goals.find((g) => g.id === goalId);
  if (!goal || isGraduated(goal)) return;

  goal.graduatedAt = getTodayDate();
  goal.graduatedRun = await getStreak(goal, userId);
  delete goal.graduationSnoozedUntil;
  await saveGoals(goals, userId);
}

// Put a graduated habit back into active tracking. The frozen run is dropped rather than
// restored as a streak: the habit hasn't been tracked since it graduated, so its real current
// streak is whatever the check-ins say, which is what getStreak will now go and work out.
export async function ungraduateGoal(goalId: string, userId?: string): Promise<void> {
  const goals = await getGoals(userId);
  const goal = goals.find((g) => g.id === goalId);
  if (!goal || !isGraduated(goal)) return;

  delete goal.graduatedAt;
  delete goal.graduatedRun;
  // Don't immediately re-offer graduation to a habit the user just took back off the shelf.
  goal.graduationSnoozedUntil = addDaysToDateStr(getTodayDate(), GRADUATION_SNOOZE_DAYS);
  await saveGoals(goals, userId);
}

export async function snoozeGraduation(goalId: string, userId?: string): Promise<void> {
  const goals = await getGoals(userId);
  const goal = goals.find((g) => g.id === goalId);
  if (!goal) return;
  goal.graduationSnoozedUntil = addDaysToDateStr(getTodayDate(), GRADUATION_SNOOZE_DAYS);
  await saveGoals(goals, userId);
}

// --- Missed period detection ---

function getYesterdayDateStr(): string {
  return addDaysToDateStr(getTodayDate(), -1);
}

/**
 * How far back the daily prompt looks for misses it hasn't asked about yet.
 *
 * Asking only about yesterday leaves two kinds of miss unasked: a day in the middle of a run,
 * and a day whose only later check-in was a history backfill, which never opens the prompt.
 *
 * Bounded rather than open-ended because a reflection written in October about a day in June
 * isn't a reflection, and because a dismissed prompt would otherwise re-ask forever. The window
 * costs one key per day per daily habit, primed with everything else in `primeDayKeys` - one
 * `mget` regardless of size, which measured flat from 13 keys to 390.
 */
export const REFLECTION_LOOKBACK_DAYS = 14;

/** The lookback window, oldest first, ending yesterday. Today is still in play, so it's out. */
function reflectionWindowDates(): string[] {
  const today = getTodayDate();
  const dates: string[] = [];
  for (let i = REFLECTION_LOOKBACK_DAYS; i >= 1; i--) dates.push(addDaysToDateStr(today, -i));
  return dates;
}

/**
 * The days in the window this habit missed and hasn't reflected on, oldest first.
 *
 * Excludes vacation days (never expected), days that already carry a reflection (asked and
 * answered - and re-asking would overwrite the answer), and days before the habit's first
 * check-in, without which a habit added yesterday would be asked to account for the fortnight
 * before it existed.
 */
async function getUnreflectedMissedDays(goal: Goal, userId?: string): Promise<string[]> {
  const [vacationWindows, firstCheckIn, changes] = await Promise.all([
    getVacationWindows(userId),
    getFirstCheckInDate(goal.id, userId),
    getTargetHistory(goal.id, userId),
  ]);
  let days = reflectionWindowDates().filter(
    (date) =>
      (!firstCheckIn || date >= firstCheckIn) && !isVacationDay(date, vacationWindows, goal.id)
  );
  // A week planned as "N days this week" has empty days by design, so they aren't misses. Only a
  // week that has closed short of its number is one to account for.
  const exempt = new Set<string>();
  for (const date of days) {
    if (!perWeekPlanned(goal, changes, date, vacationWindows)) continue;
    const standing = await perWeekStanding(
      goal,
      date,
      targetOn(goal, changes, date, vacationWindows).targetCount,
      userId
    );
    if (!(standing.closed && !standing.met)) exempt.add(date);
  }
  days = days.filter((date) => !exempt.has(date));
  if (days.length === 0) return [];

  const [counts, reflections] = await Promise.all([
    readCheckins(goal.id, days, userId),
    getReflectionsForGoal(goal.id, days, userId),
  ]);
  return days.filter((date) => (counts.get(date) ?? 0) === 0 && !reflections[date]);
}

/**
 * The one day a weekly habit's prompt is about: the most recent day of `weekDates` the habit was
 * expected on and didn't happen.
 *
 * A week's arithmetic ("last week you got 5 of 6") is a scoreboard, not a question - there's no
 * single thing that went wrong in it to answer for. A day is answerable, so the prompt names one.
 *
 * Which day counts as *expected* is the wrinkle. `nudgeDays` is the closest a weekly habit has
 * to a schedule, and where it's set it's the true answer: 🏃 HIIT is 1x/week on Wednesday, so a
 * week it missed is a Wednesday it missed, and naming Sunday instead would just be reporting
 * where the week happens to end. But it is only a *reminder* schedule - several habits leave it
 * empty, and 🎹 Piano asks for 5x/week while nudging on two days - so a habit with no unfilled
 * nudge day falls back to any unfilled day rather than insisting nothing was missed.
 *
 * Today is never a candidate: the day isn't over, so it isn't a miss yet. Neither are vacation
 * days, for the same reason they're dropped everywhere else - the user was never asked to show
 * up. That leaves a `null` date genuinely possible (a week that's already out of reach on the
 * Monday), and callers have to keep the week's counts for it.
 *
 * `answered` reports that the day this would name already carries a reflection. A week that is
 * still running stands down on that day. A new miss after the answer becomes the last missed
 * day and re-opens the question. Standing down on the named day, rather than walking back to
 * older unfilled days, is deliberate: unfilled days aren't individually misses here (a perfect
 * 3x week still has four empty days, the whole premise of the weekly rules). A closed week is
 * settled by a reflection on any of its days, which the caller checks separately, because the
 * day this would name can be a later empty day than the one that was answered.
 */
async function lastMissedWeekDay(
  goal: Goal,
  weekDates: string[],
  paused: (date: string) => boolean,
  userId?: string
): Promise<{ date: string | null; answered: boolean }> {
  const today = getTodayDate();
  const candidates = weekDates.filter((date) => date < today && !paused(date));
  if (candidates.length === 0) return { date: null, answered: false };

  // Already fetched: this week's keys by `primeDayKeys`, last week's by the `getWeeklyDaysCompleted`
  // that decided to ask in the first place. So this is a cache hit, not a second round trip.
  const counts = await readCheckins(goal.id, candidates, userId);
  const unfilled = candidates.filter((date) => (counts.get(date) ?? 0) === 0);
  if (unfilled.length === 0) return { date: null, answered: false };

  const scheduled = unfilled.filter((date) => goal.nudgeDays?.includes(dayOfWeek(date)));
  const date = (scheduled.length > 0 ? scheduled : unfilled).at(-1) ?? null;
  if (date === null) return { date: null, answered: false };

  const reflections = await getReflectionsForGoal(goal.id, [date], userId);
  return { date, answered: Boolean(reflections[date]) };
}

/**
 * The days a reflection written right now is about.
 *
 * These are storage keys, and what they buy is that a day asked and answered is never raised
 * again: `getUnreflectedMissedDays` drops any day carrying a reflection, so a daily goal's text
 * has to land on *every* miss the prompt just named or the rest come back tomorrow. A weekly
 * goal's prompt names one day, so it's filed under that day for the same reason. Where a
 * reflection is *shown* is a separate question with a different answer - the history grid keys
 * by the day it was written (`getReflectionsByWrittenDay`).
 *
 * A daily habit falls back to yesterday when nothing is outstanding, so a dismissed prompt
 * re-opened after a backfill still keeps the text. A weekly habit falls back to today only
 * when neither this week nor last week already has an answer. A second submit of a question
 * that was already answered writes nothing, and it does not land on today.
 *
 * The weekly branch re-asks `getReflectionPrompt` rather than re-deriving which week and which
 * day. The choice between last week and this one is the prompt's to make, and two copies of it
 * would drift. This is the path when the sheet did not name its days. The days a sheet did
 * name are written by `saveReflection` directly, so a stale sheet cannot land on a later day.
 */
async function reflectionDateKeys(goal: Goal, userId?: string): Promise<string[]> {
  if (goal.frequency !== "daily") {
    const prompt = await getReflectionPrompt(goal, userId);
    if (prompt && prompt.reason !== "missed-day") return [prompt.date ?? getTodayDate()];
    if (await openWeekAlreadyAnswered(goal.id, userId)) return [];
    return [getTodayDate()];
  }
  const missed = await getUnreflectedMissedDays(goal, userId);
  return missed.length > 0 ? missed : [getYesterdayDateStr()];
}

/** True when any of `dates` already carries a reflection. */
async function anyReflection(goalId: string, dates: string[], userId?: string): Promise<boolean> {
  if (dates.length === 0) return false;
  const found = await getReflectionsForGoal(goalId, dates, userId);
  return dates.some((date) => Boolean(found[date]));
}

/**
 * A weekly fallback must not invent a second reflection on today once this week or last week
 * already holds one. A reflection filed on today does not count as last week's answer for the
 * prompt itself. That check stays on last week's dates.
 */
async function openWeekAlreadyAnswered(goalId: string, userId?: string): Promise<boolean> {
  const today = getTodayDate();
  return anyReflection(
    goalId,
    [...getWeekDatesForDate(today), ...getWeekDatesForDate(addDaysToDateStr(today, -7))],
    userId
  );
}

/**
 * How many days that week was asking for, as of the week's own end.
 *
 * A reshape falls back to the current target: a `targetCount` recorded while the habit was daily
 * means times *per day*, which is not a number of days in a week and can't be compared with one.
 */
function weeklyTargetFor(
  goal: Goal,
  changes: TargetChange[],
  weekDates: string[],
  windows: VacationWindow[]
): number {
  const target = targetOn(goal, changes, weekDates[weekDates.length - 1], windows);
  return target.frequency === "weekly" ? target.targetCount : goal.targetCount;
}

/**
 * Whether this goal has a reflection waiting, and why. The tracker asks when its page opens.
 *
 * Daily goals: every day is expected, so a day with no check-in is a real miss.
 *
 * Weekly goals (e.g. 3x/week): a single skipped day is not a miss. The target is measured
 * across the whole week, so skipping Tuesday with four days still open costs nothing and
 * doesn't warrant a prompt. We only ask once the miss actually threatens the target:
 *   - `week-behind` - the days still open this week no longer outnumber the days still
 *     needed, so the target is either on a knife's edge (every remaining day must land) or
 *     already out of reach. A knife's edge of one doesn't count: that day is still ahead of
 *     them, so the week is being finished, not one in trouble. For a 1x/week habit it's every
 *     week that ends on schedule.
 *   - `week-missed` - last week closed below target, and nothing is logged yet this week.
 *     Logging anything this week stands the question down, so it is asked on the visits before
 *     that first check-in. Without it, a week that quietly ends short would never be reflected
 *     on at all, since the knife's-edge day may never arrive.
 *
 * Nothing is asked while today's target is 0, whatever happened before. The miss is not
 * filed as answered, so a daily one still inside the lookback is raised once the habit is
 * asking for something again.
 *
 * Vacation-paused days are neither available nor expected: they're dropped from the days
 * remaining, and the target is prorated down so a partly-paused week can't be "missed" for
 * days the user was never asked to show up on.
 *
 * While a week is still running, `week-behind` stands down once the day it would name already
 * carries a reflection. A new day that closes unfilled reopens the question about that day.
 * A week that has already closed (`week-missed`) stands down if any day of that week carries
 * a reflection: the close-out is the same question, and the day it would name now can be a
 * later empty day than the one that was answered. A `week-behind` prompt with no day to name
 * stands down once any day of this week carries a reflection. Today is never a candidate, so
 * without that the prompt would return on every visit. A reflection is filed under the day it
 * is about, and a day that already has an answer is left as it is.
 *
 * `required` marks the prompts with no one-tap "Not now". A period that's already gone -
 * yesterday, a closed-out week, a week whose target is now unreachable - can only be learned
 * from, so saving it takes a sentence. A knife's-edge week is still winnable, so that one
 * stays optional. Closing the sheet writes nothing either way, and a check-in does not wait
 * on it.
 */
export async function getReflectionPrompt(goal: Goal, userId?: string): Promise<ReflectionPrompt | null> {
  // A graduated habit has no expectations attached to it any more, so it can't be behind on one.
  if (isGraduated(goal)) return null;

  // Primed in one pipeline by getGoalStatuses when this runs for every goal at once; a lone
  // caller still pays a single `llen`.
  const historyKey = k(userId, `history:${goal.id}`);
  const hasHistory = (await cached(historyKey, () => kv.llen(historyKey))) > 0;
  if (!hasHistory) return null;

  const vacationWindows = await getVacationWindows(userId);
  const paused = (date: string) => isVacationDay(date, vacationWindows, goal.id);

  // A habit asking nothing right now (planned off, or paused) raises nothing, not even an
  // earlier miss.
  const changes = await getTargetHistory(goal.id, userId);
  const today = getTodayDate();
  if (targetOn(goal, changes, today, vacationWindows).targetCount === 0) return null;

  if (goal.frequency === "daily") {
    const dates = await getUnreflectedMissedDays(goal, userId);
    if (dates.length === 0) return null;
    // Yesterday is the day that has only just been lost, so it asks for a sentence. An older
    // backlog is worth raising and can be set aside: a toll the user can't clear today is how
    // a prompt turns into something people learn to dismiss.
    const required = dates[dates.length - 1] === getYesterdayDateStr();
    return { reason: "missed-day", dates, required };
  }

  const weekDates = getWeekDatesForDate(today);
  const completed = await getWeeklyDaysCompleted(goal.id, weekDates, userId);
  const target = Math.min(weeklyTargetFor(goal, changes, weekDates, vacationWindows), weekDates.filter((d) => !paused(d)).length);
  const daysLeft = weekDates.filter((d) => d >= today && !paused(d)).length;
  const needed = target - completed;
  // One day still needed, with a day still open, is a week today can still finish. Asking
  // would call that a miss. A 1x/week habit done on the week's last day lives entirely in
  // that case, so without `needed >= 2` it is told it missed its day every time it is kept
  // on schedule.
  if (needed > daysLeft || (needed === daysLeft && needed >= 2)) {
    const { date, answered } = await lastMissedWeekDay(goal, weekDates, paused, userId);
    // The miss this would name has been accounted for. The week stays behind, so without this
    // the prompt returns on every later day of it. A prompt with no day to name has nothing
    // to attach that check to, so any reflection already on this week settles it instead.
    if (answered) return null;
    if (date === null && (await anyReflection(goal.id, weekDates, userId))) return null;
    // Still winnable if every remaining day lands; only forced once it can't be.
    return { reason: "week-behind", date, completed, target, daysLeft, required: needed > daysLeft };
  }

  // Nothing logged yet this week, so last week's close is still an open question.
  if (completed === 0) {
    const lastWeekDates = getWeekDatesForDate(addDaysToDateStr(today, -7));
    const lastTarget = Math.min(
      weeklyTargetFor(goal, changes, lastWeekDates, vacationWindows),
      lastWeekDates.filter((d) => !paused(d)).length
    );
    if (lastTarget === 0) return null;
    const lastCompleted = await getWeeklyDaysCompleted(goal.id, lastWeekDates, userId);
    if (lastCompleted < lastTarget) {
      const { date, answered } = await lastMissedWeekDay(goal, lastWeekDates, paused, userId);
      // One answer settles the closed week, whichever of its days holds it. The day this
      // would name now can be a later empty day than the one that was answered.
      if (answered || (await anyReflection(goal.id, lastWeekDates, userId))) return null;
      return { reason: "week-missed", date, completed: lastCompleted, target: lastTarget, required: true };
    }
  }

  return null;
}

type StoredReflection = { text: string; savedAt: number } | null;

/**
 * The stored records for whichever of `periodKeys` has one, keyed by period.
 *
 * Goes through the request cache for the same reason `readCheckins` does: the history page asks
 * per goal and the daily prompt asks for its lookback window, and `primeDayKeys` fetches that
 * window for every habit in one `mget` before either of them runs.
 */
async function readReflections(
  goalId: string,
  periodKeys: string[],
  userId?: string
): Promise<Record<string, { text: string; savedAt: number }>> {
  const result: Record<string, { text: string; savedAt: number }> = {};
  if (periodKeys.length === 0) return result;
  const missing: string[] = [];

  await Promise.all(
    periodKeys.map(async (pk) => {
      const hit = peek<StoredReflection>(k(userId, `reflection:${goalId}:${pk}`));
      if (hit) {
        const value = await hit;
        if (value?.text) result[pk] = value;
      } else {
        missing.push(pk);
      }
    })
  );

  if (missing.length > 0) {
    const keys = missing.map((pk) => k(userId, `reflection:${goalId}:${pk}`));
    const values = (await span("reflections.mget", () => kv.mget(...keys))) as StoredReflection[];
    missing.forEach((pk, i) => {
      const value = values[i] ?? null;
      prime(keys[i], value);
      if (value?.text) result[pk] = value;
    });
  }
  return result;
}

/** Reflection text by period key, for whichever of `periodKeys` has one. */
export async function getReflectionsForGoal(
  goalId: string,
  periodKeys: string[],
  userId?: string
): Promise<Record<string, string>> {
  const stored = await readReflections(goalId, periodKeys, userId);
  const result: Record<string, string> = {};
  for (const pk of Object.keys(stored)) result[pk] = stored[pk].text;
  return result;
}

/** A `savedAt` stamp as the PST calendar day it fell on - the day a reflection was written. */
function writtenDay(savedAt: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date(savedAt));
}

/**
 * Reflection text by the day it was **written**, for whichever of `windowDates` that lands in.
 *
 * Storage keys a reflection by the day it's *about* (`reflectionDateKeys`), because that's what
 * decides whether a day has been asked and answered. The history grid shows it on the day it was
 * written instead, which is where the user remembers putting it: they sat down on Sunday and
 * wrote about Saturday's miss, so Sunday is the day with writing on it. `savedAt` is the record
 * of that, so this simply re-keys by it.
 *
 * Two consequences fall out of the re-keying. It has to read **further back than the window**,
 * since a reflection written on the window's first day is filed under a miss up to
 * `REFLECTION_LOOKBACK_DAYS` earlier - one wider `mget`, not another round trip. And one sitting
 * shows once: a daily reflection filed against a whole run of misses shares one `savedAt`, so the
 * run's days collapse onto the single day the text was actually written.
 *
 * Where two separate reflections were written on the same day (an emotional check-in has two,
 * both saved on 19 Sep 2026), the later one wins - the same rule a second save on one day
 * already followed.
 */
export async function getReflectionsByWrittenDay(
  goalId: string,
  windowDates: string[],
  userId?: string
): Promise<Record<string, string>> {
  if (windowDates.length === 0) return {};
  const lookback: string[] = [];
  for (let i = REFLECTION_LOOKBACK_DAYS; i >= 1; i--) {
    lookback.push(addDaysToDateStr(windowDates[0], -i));
  }
  const stored = await readReflections(goalId, [...lookback, ...windowDates], userId);

  const inWindow = new Set(windowDates);
  const result: Record<string, string> = {};
  const winner: Record<string, number> = {};
  for (const pk of Object.keys(stored)) {
    const { text, savedAt } = stored[pk];
    if (!savedAt) continue;
    const day = writtenDay(savedAt);
    if (!inWindow.has(day) || (winner[day] ?? -1) > savedAt) continue;
    winner[day] = savedAt;
    result[day] = text;
  }
  return result;
}

// --- Reflections ---

const REFLECTION_DATE = /^\d{4}-\d{2}-\d{2}$/;

export async function saveReflection(
  goalId: string,
  text: string,
  userId?: string,
  aboutDates?: string[]
): Promise<string[]> {
  const goals = await getGoals(userId);
  const goal = goals.find((g) => g.id === goalId);
  if (!goal) return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  // Days the open sheet named win. They are not re-derived, so a sheet whose question has
  // moved on cannot file its old text onto the new day. An empty list derives, which is how
  // a weekly sheet with no day, and a caller that did not send days, still land somewhere.
  const requested = aboutDates?.filter((date) => REFLECTION_DATE.test(date));
  const dates =
    requested && requested.length > 0
      ? Array.from(new Set(requested)).slice(0, 14)
      : await reflectionDateKeys(goal, userId);
  if (dates.length === 0) return [];
  const existing = await getReflectionsForGoal(goal.id, dates, userId);
  const open = dates.filter((date) => !existing[date]);
  if (open.length === 0) return [];
  const value = { text: trimmed, savedAt: Date.now() };
  await Promise.all(
    open.map(async (date) => {
      const key = k(userId, `reflection:${goalId}:${date}`);
      await kv.set(key, value);
      invalidate(key);
    })
  );
  return open;
}

export const SKIPPED_ON_PURPOSE = "Skipped on purpose.";

/**
 * "I skipped on purpose": the other way to answer a required reflection prompt. The days
 * are filed as answered (so nothing asks again and the grid rings them) and excused, so a
 * deliberate miss neither breaks the streak nor counts against the habit. Days that already
 * carry a reflection are left exactly as they were.
 */
export async function skipReflection(
  goalId: string,
  userId?: string,
  aboutDates?: string[]
): Promise<void> {
  const written = await saveReflection(goalId, SKIPPED_ON_PURPOSE, userId, aboutDates);
  if (written.length === 0) return;
  const key = k(userId, "settings:vacation");
  const stored = (await kv.get<VacationWindow[]>(key)) ?? [];
  for (const date of written) {
    stored.push({ startDate: date, endDate: date, goalIds: [goalId], pause: true });
  }
  await kv.set(key, stored);
  invalidate(key);
}

// --- Weekly Notes ---

export function getCurrentWeekKey(): string {
  return getWeekKey();
}

// A note is written *about* a week that has already happened - it's the write-up of that week's
// meeting - so last week is the latest one a note can be started for. Week keys sort
// lexicographically (the week number is zero-padded and the year leads), so a plain string
// comparison against this is enough to tell "too recent" from "fine".
// The picker in NotesView offers the same ceiling; this is the half that enforces it.
export function getLatestNoteWeekKey(): string {
  return getWeekKey(addDaysToDateStr(getTodayDate(), -7));
}

export function getWeekLabel(weekKey?: string): string {
  // weekKey format: "2026-W13"
  const [year, weekStr] = (weekKey || getWeekKey()).split("-W");
  const week = parseInt(weekStr, 10);

  // Calculate the Monday of that week
  const jan4 = new Date(parseInt(year), 0, 4);
  const daysToMonday = (jan4.getDay() + 6) % 7;
  const firstMonday = new Date(jan4);
  firstMonday.setDate(jan4.getDate() - daysToMonday);

  const targetMonday = new Date(firstMonday);
  targetMonday.setDate(firstMonday.getDate() + (week - 1) * 7);

  const monthLabel = targetMonday.toLocaleDateString("en-US", { month: "short" });
  const dayLabel = targetMonday.getDate();

  return `Week of ${monthLabel} ${dayLabel}`;
}

export async function getWeeklyNote(weekKey: string, userId?: string): Promise<WeeklyNote | null> {
  const note = await kv.get<WeeklyNote>(k(userId, `note:${weekKey}`));
  return note;
}

/**
 * The newest `limit` notes, plus how many exist in total so the page knows whether to offer more.
 *
 * The sort has to happen on the **keys**, before the limit is applied: `kv.keys` returns them in
 * whatever order Redis felt like, so slicing first handed back an arbitrary subset rather than
 * the newest ones. That was invisible while the only caller asked for 52 and nobody had 52 notes
 * - a notes page that asks for 3 would have shown three weeks picked at random. Week keys sort
 * lexicographically (zero-padded number, ISO year leading), so sorting the key strings is the
 * same order as sorting the notes.
 */
export async function getAllWeeklyNotes(
  limit = 52,
  userId?: string
): Promise<{ notes: WeeklyNote[]; total: number }> {
  const prefix = userId ? `${userId}:note:` : "note:";
  const all = (await kv.keys(`${prefix}*`)).sort((a, b) => b.localeCompare(a));
  const keys = all.slice(0, limit);
  if (keys.length === 0) return { notes: [], total: all.length };

  // One `mget` rather than a `get` per week - it was 24 sequential round trips for Alan.
  const notes = (await kv.mget<(WeeklyNote | null)[]>(...keys)).filter((n): n is WeeklyNote => !!n);

  return { notes: notes.sort((a, b) => b.week.localeCompare(a.week)), total: all.length };
}

export async function saveWeeklyNote(note: Omit<WeeklyNote, "updatedAt">, userId?: string): Promise<void> {
  const fullNote: WeeklyNote = {
    ...note,
    updatedAt: Date.now(),
  };
  await kv.set(k(userId, `note:${note.week}`), fullNote);
}

export async function deleteWeeklyNote(weekKey: string, userId?: string): Promise<void> {
  await kv.del(k(userId, `note:${weekKey}`));
}

// --- Mood / Emotional Check-in ---

export async function addMoodEntry(emoji: string, text: string, userId?: string): Promise<void> {
  const today = getTodayDate();
  const entry: MoodEntry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
    date: today,
    emoji,
    text,
  };
  await kv.rpush(k(userId, `mood:${today}`), JSON.stringify(entry));
  await kv.incr(k(userId, `checkin:emotional-checkin:${today}`));
  const historyRecord: CheckInRecord = {
    goalId: "emotional-checkin",
    timestamp: entry.timestamp,
    date: today,
    week: getWeekKey(today),
  };
  await kv.lpush(k(userId, `history:emotional-checkin`), JSON.stringify(historyRecord));
}

export async function getMoodEntries(date: string, userId?: string): Promise<MoodEntry[]> {
  const raw = await kv.lrange<string | MoodEntry>(k(userId, `mood:${date}`), 0, -1);
  return raw.map((e) => (typeof e === "string" ? JSON.parse(e) : e));
}

export async function deleteMoodEntry(date: string, id: string, userId?: string): Promise<void> {
  const raw = await kv.lrange<string | MoodEntry>(k(userId, `mood:${date}`), 0, -1);
  for (const item of raw) {
    const entry: MoodEntry = typeof item === "string" ? JSON.parse(item) : item;
    if (entry.id === id) {
      // lrem removes all list elements equal to this value
      await kv.lrem(k(userId, `mood:${date}`), 1, item);
      // Decrement the habit completion count for that day
      const key = k(userId, `checkin:emotional-checkin:${date}`);
      const current = (await kv.get<number>(key)) ?? 0;
      if (current > 0) await kv.decr(key);
      return;
    }
  }
}

export async function getAllMoodEntries(limit = 90, userId?: string): Promise<MoodEntry[]> {
  const prefix = userId ? `${userId}:mood:` : "mood:";
  const keys = await kv.keys(`${prefix}*`);
  if (keys.length === 0) return [];
  const sorted = keys
    .map((key) => key.replace(prefix, ""))
    .sort()
    .reverse()
    .slice(0, limit);

  // A day's moods are a list, so `mget` can't batch them - but a pipeline can. This was one
  // `lrange` per day, 54 sequential round trips and 727ms for Alan's history.
  const pipeline = kv.pipeline();
  for (const date of sorted) pipeline.lrange(k(userId, `mood:${date}`), 0, -1);
  const perDay = (await pipeline.exec()) as (string | MoodEntry)[][];

  const all = perDay
    .flat()
    .map((raw) => (typeof raw === "string" ? (JSON.parse(raw) as MoodEntry) : raw))
    .filter(Boolean);
  return all.sort((a, b) => b.timestamp - a.timestamp);
}

export interface JournalEntry {
  id: string;
  timestamp: number;
  text: string;
}

export async function addJournalEntry(text: string, userId?: string): Promise<void> {
  const entry: JournalEntry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
    text,
  };
  await kv.lpush(k(userId, "journal"), JSON.stringify(entry));
}

export async function getJournalEntries(limit = 100, userId?: string): Promise<JournalEntry[]> {
  const raw = await kv.lrange<string | JournalEntry>(k(userId, "journal"), 0, limit - 1);
  return raw.map((e) => (typeof e === "string" ? JSON.parse(e) : e));
}

export async function deleteJournalEntry(id: string, userId?: string): Promise<void> {
  const raw = await kv.lrange<string | JournalEntry>(k(userId, "journal"), 0, -1);
  for (const item of raw) {
    const entry: JournalEntry = typeof item === "string" ? JSON.parse(item) : item;
    if (entry.id === id) {
      await kv.lrem(k(userId, "journal"), 1, item);
      return;
    }
  }
}

// --- Coach chat ---

export interface CoachMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  timestamp: number;
}

export async function getCoachMessages(userId?: string, limit = 100): Promise<CoachMessage[]> {
  const raw = await kv.lrange<string | CoachMessage>(k(userId, "coach:chat"), -limit, -1);
  return raw.map((e) => (typeof e === "string" ? JSON.parse(e) : e));
}

export async function addCoachMessage(
  role: "user" | "assistant",
  text: string,
  userId?: string
): Promise<CoachMessage> {
  const message: CoachMessage = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    role,
    text,
    timestamp: Date.now(),
  };
  await kv.rpush(k(userId, "coach:chat"), JSON.stringify(message));
  return message;
}

// --- User registry ---

export interface UserRecord {
  id: string;
  label: string;
  checkinTopic?: string; // ntfy topic for habit completions
  phone?: string; // E.164 number for escalating text nudges (Sendblue) and the escalation call
  partnerPhone?: string; // E.164 number whose owner hears this user's live check-ins (see lib/checkin-notify.ts)
  // Bottom-nav tabs this user has switched off in /admin, by `TabDef.key` (see lib/tabs.ts).
  // Absent or empty means every tab shows, so a user record written before this existed reads
  // as "show everything" rather than as "hide everything".
  hiddenTabs?: string[];
}

const DEFAULT_USERS: UserRecord[] = [
  { id: "alan", label: "Alan" },
  { id: "claude", label: "Claude" },
  { id: "rochisha", label: "Rochisha" },
];

export async function getUsers(): Promise<UserRecord[]> {
  const stored = await kv.get<UserRecord[]>("users");
  if (stored && stored.length > 0) return stored;
  await kv.set("users", DEFAULT_USERS);
  return DEFAULT_USERS;
}

export async function addUser(
  id: string,
  label: string,
  checkinTopic?: string,
  phone?: string
): Promise<void> {
  const users = await getUsers();
  if (users.find((u) => u.id === id)) return;
  users.push({ id, label, checkinTopic, phone: phone ? normalizePhone(phone) : undefined });
  await kv.set("users", users);
}

export async function removeUser(id: string): Promise<void> {
  const users = await getUsers();
  await kv.set("users", users.filter((u) => u.id !== id));
}

// Numbers are typed by hand into /admin, so "+1 929 213 7480" and "(929) 213-7480" both arrive
// meaning the same phone. Sendblue and Twilio each accept those loose forms on send, which hides
// the problem until an inbound reply - Sendblue reports the sender in strict E.164, so a stored
// number that isn't already E.164 matches nothing and the snooze is silently dropped. Normalizing
// on write keeps storage canonical; findUserByPhone normalizes both sides anyway, so numbers
// stored before this still match.
export function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (!digits) return "";
  // A bare 10-digit US number is the common /admin typo; anything else is assumed to already
  // carry its country code.
  return digits.length === 10 ? `+1${digits}` : `+${digits}`;
}

export async function setUserPhone(id: string, phone: string): Promise<void> {
  const users = await getUsers();
  const user = users.find((u) => u.id === id);
  if (!user) return;
  user.phone = normalizePhone(phone) || undefined;
  await kv.set("users", users);
}

/**
 * Replaces the whole hidden-tab set for a user - the admin screen sends the full list every time,
 * so there's no add/remove to get out of step. An empty list is stored as absent, keeping "shows
 * everything" a single shape rather than two.
 */
export async function setUserHiddenTabs(id: string, hiddenTabs: string[]): Promise<void> {
  const users = await getUsers();
  const user = users.find((u) => u.id === id);
  if (!user) return;
  const known = hiddenTabs.filter((key) => HIDEABLE_TABS.some((tab) => tab.key === key));
  user.hiddenTabs = known.length > 0 ? known : undefined;
  await kv.set("users", users);
}

export async function setUserPartnerPhone(id: string, phone: string): Promise<void> {
  const users = await getUsers();
  const user = users.find((u) => u.id === id);
  if (!user) return;
  user.partnerPhone = normalizePhone(phone) || undefined;
  await kv.set("users", users);
}

// Finds the UserRecord whose phone number matches an inbound text's sender number.
export async function findUserByPhone(phone: string): Promise<UserRecord | undefined> {
  const users = await getUsers();
  const target = normalizePhone(phone);
  return users.find((u) => u.phone && normalizePhone(u.phone) === target);
}

// Resolve ntfy topic for habit-completion notifications: checks Redis UserRecord first,
// falls back to env vars for existing users whose topics were set before the admin UI.
export async function getNtfyTopic(userId: string | undefined): Promise<string | null> {
  const users = await getUsers();
  const user = users.find((u) => u.id === (userId ?? "alan"));
  if (user?.checkinTopic) return user.checkinTopic;

  const upper = (userId ?? "").toUpperCase();
  return process.env[userId ? `NTFY_${upper}_TOPIC` : "NTFY_TOPIC"] ?? process.env.NTFY_TOPIC ?? null;
}

// --- Web Push subscriptions ---
// One list per person. A browser can only hold one subscription for this origin, so saving claims
// the endpoint: it leaves every other person's list. The home screen must not re-post on each
// visit, or opening a shared browser on someone else's tracker would move the device.

const PUSH_KEY = "push:subscriptions";

function isStoredSubscription(value: unknown): value is PushSubscriptionRecord {
  return !!value && typeof value === "object" && typeof (value as PushSubscriptionRecord).endpoint === "string";
}

export async function getPushSubscriptions(userId?: string): Promise<PushSubscriptionRecord[]> {
  const key = k(userId, PUSH_KEY);
  const stored = await cached(key, () => kv.get<unknown>(key));
  if (!Array.isArray(stored)) return [];
  return stored.filter(isStoredSubscription);
}

async function writePushSubscriptions(userId: string | undefined, next: PushSubscriptionRecord[]): Promise<void> {
  const key = k(userId, PUSH_KEY);
  if (next.length === 0) await kv.del(key);
  else await kv.set(key, next);
  invalidate(key);
}

export async function removePushSubscriptions(userId: string | undefined, endpoints: string[]): Promise<void> {
  if (endpoints.length === 0) return;
  const current = await getPushSubscriptions(userId);
  if (!current.some((sub) => endpoints.includes(sub.endpoint))) return;
  await writePushSubscriptions(
    userId,
    current.filter((sub) => !endpoints.includes(sub.endpoint)),
  );
}

export async function savePushSubscription(userId: string | undefined, sub: PushSubscriptionRecord): Promise<void> {
  const users = await getUsers();
  for (const user of users) {
    const other = resolveUser(user.id);
    if (other === userId) continue;
    await removePushSubscriptions(other, [sub.endpoint]);
  }
  const current = (await getPushSubscriptions(userId)).filter((existing) => existing.endpoint !== sub.endpoint);
  current.push(sub);
  // The oldest registration falls off. That phone shows the button again and registers once more.
  await writePushSubscriptions(userId, current.slice(-MAX_PUSH_SUBSCRIPTIONS));
}
