export interface Goal {
  id: string;
  name: string;
  emoji: string;
  frequency: "daily" | "weekly";
  targetCount: number; // how many times per period
  nudgeDays?: number[]; // 0=Sun…6=Sat; weekly goals only
  nudgeTime?: string;  // "HH:MM" PST 24hr, default "21:00"
  // Minutes between the three reminder texts. Absent means spread them from nudgeTime toward
  // 10pm, which is what every habit did before this existed. A set value is a fixed gap, so a
  // midnight habit can remind at 12:00, 12:30 and 1:00 instead of 12:00, 7:20am and 2:40pm.
  nudgeIntervalMin?: number | null;
  nudgeEnabled?: boolean; // daily goals only; opt out of the daily pending-nudge modal, default true
  nudgeNumber?: number; // stable per-user 1..N id shown/used in text nudges, e.g. "reply 2"; renumbered compactly whenever a goal is added or removed
  type?: "mood";
  order?: number;
  streakOffset?: number; // legacy streak days preserved across frequency changes

  // --- Graduation ---
  // A graduated habit is one the user has decided is automatic. The app stops tracking it:
  // no check-ins, no nudges, no reflection prompts, no streak recomputation. It moves to the
  // trophy shelf at the top of the home screen and stays there until manually un-graduated.
  graduatedAt?: string;   // YYYY-MM-DD it was graduated; presence of this is what "graduated" means
  graduatedRun?: number;  // the run it had earned, frozen at graduation: days (daily) or weeks (weekly)
  // "not yet" on a graduation suggestion. Held until this date so a habit the user wants to
  // keep working on doesn't re-ask every single day.
  graduationSnoozedUntil?: string; // YYYY-MM-DD
}

// One target a habit has had, appended whenever the target changes. The record is the target as
// of `date` - not the change - so a chart of them is a step line, and the direction of a change
// is just this entry compared with the one before it.
//
// A log of what was being asked, which is also what past periods are scored against
// (`targetAsOf`). The habit's current target is only the latest entry.
export interface TargetChange {
  date: string;                     // YYYY-MM-DD (PST) the target took effect
  at: number;                       // epoch ms, so several edits on one day still order
  frequency: "daily" | "weekly";
  targetCount: number;
  // Where the record came from. "created" is a real start date, so a chart can begin the line
  // there; "backfilled" is the target a habit already had when we first noticed it change, whose
  // true start date we never recorded, so the line before it is open-ended.
  origin: "created" | "edited" | "backfilled";
}

export interface MoodEntry {
  id: string;
  timestamp: number;
  date: string; // YYYY-MM-DD
  emoji: string;
  text: string;
}

export interface CheckInRecord {
  goalId: string;
  timestamp: number;
  date: string; // YYYY-MM-DD
  week: string; // YYYY-WXX
}

export interface WeeklyNote {
  week: string;       // "2026-W13"
  weekLabel: string;  // "Week of Mar 24"
  headline: string;
  // The meeting itself has these four sections, so the note stores them as four fields rather
  // than as one prose blob the reader has to parse. One string per bullet.
  wentWell: string[];
  didntGoWell: string[];
  actionItems: string[];
  // Retired free-form fields, optional so notes written before the sections existed still read
  // back and still render. Nothing writes them now.
  notes?: string;
  changes?: string[];
  updatedAt: number;
}

// Why we're asking. Carries the numbers behind the call so the prompt can say what actually
// went wrong instead of a generic "you missed this".
export type ReflectionReason =
  // Daily goal: every recent missed day it hasn't been asked about yet, oldest first. A run of
  // misses is one prompt covering all of them, not one prompt for the last day of the run.
  | { reason: "missed-day"; dates: string[] }
  // Weekly goals. `date` is the one day the prompt is actually about - the most recent day of
  // the week in question that was expected and didn't happen - so a weekly habit asks the same
  // concrete question a daily one does instead of handing back a week's arithmetic. It's null
  // only when no such day exists yet (a week that's fallen behind before any day has closed),
  // which is the one case that still has to fall back to the counts.
  | { reason: "week-behind"; date: string | null; completed: number; target: number; daysLeft: number }
  | { reason: "week-missed"; date: string | null; completed: number; target: number };

export type ReflectionPrompt = ReflectionReason & {
  // Whether saving takes a sentence. Required once the period is already lost. Optional while
  // the week is still winnable, which keeps the one-tap "Not now". Closing the sheet writes
  // nothing either way, and a check-in does not wait on it.
  required: boolean;
};

/**
 * Everything getPendingNudges needs to judge a habit, and nothing else. The ladder asks only
 * "how much of this period is done, and was anything logged on the day itself" - not for a
 * streak, a reflection prompt or a graduation offer, all of which cost Redis reads a cron tick
 * has no use for. Splitting it out also lets the nudge day be a date other than today, which
 * GoalStatus (always "now") can't express.
 */
export interface NudgeCandidate extends Goal {
  completedThisPeriod: number;
  /** Check-ins on the nudge day itself, which is what stops a weekly habit nudging twice. */
  todayCount: number;
}

export interface GoalStatus extends NudgeCandidate {
  isDone: boolean;
  // What this period is actually asking for. A vacation week substitutes its own
  // target; otherwise this is `targetCount`. The stored target stays on the habit
  // so editing it during a trip does not save the vacation number as the new normal.
  periodTarget: number;
  // The shape this period is scored in. The habit's own `frequency`, except that a daily habit
  // can be planned as "N days this week" for a vacation week, which makes it weekly for that week.
  periodFrequency: "daily" | "weekly";
  // True whenever `periodTarget` came from a vacation plan rather than from `targetCount` -
  // including a reduced-but-nonzero week, which otherwise looks exactly like a lowered standing
  // target with nothing to say it's temporary. Checked by the plan's own week, not by whether a
  // window is "active" by literal date, so it still holds for the tail of a trip's last week
  // after the trip's own end date has passed.
  vacationOverride: boolean;
  // The habit is under an open pause from its card: not asked about, not scored, until resumed.
  paused: boolean;
  streak: number;
  reflection: ReflectionPrompt | null;
  // The run is long enough to offer graduation and the user hasn't waved the offer off yet.
  // Always false for an already-graduated habit - there's nothing left to suggest.
  canGraduate: boolean;
}
