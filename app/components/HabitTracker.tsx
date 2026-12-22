"use client";

import type { ReactNode } from "react";
import { useEffect, useState, useCallback, useRef } from "react";
import {
  DndContext,
  closestCenter,
  PointerSensor,
  TouchSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
  arrayMove,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import versionData from "@/version.json";
import type { Goal, GoalStatus, ReflectionPrompt } from "@/lib/types";
import type { VacationWindow } from "@/lib/kv";
import { habitCallStart, nudgeSlots, MINUTES_PER_DAY } from "@/lib/nudges";
import { EmotionWheel, MoodModal } from "@/app/components/MoodModal";
import { VacationPlanner } from "@/app/components/VacationPlanner";
import { PushReminders } from "@/app/components/PushReminders";
import { timedFetch, logFirstData } from "@/lib/client-perf";
import {
  loginReflectionToShow,
  reflectionSheetDates,
  sameReflectionPrompt,
  isSkipPhrase,
  SKIP_PHRASE,
} from "@/lib/login-reflection";

const PST = "America/Los_Angeles";

function getTodayPST(): Date {
  const pstStr = new Date().toLocaleString("en-US", { timeZone: PST });
  return new Date(pstStr);
}

function getTodayDateStr(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: PST }).format(new Date());
}

/**
 * The habits a vacation plan keeps running, i.e. planned above zero in some week it covers.
 * They're the half of a planned trip the "N paused" count says nothing about.
 */
function keptOnVacation(window: VacationWindow, goals: GoalStatus[]): GoalStatus[] {
  if (!window.plan) return [];
  return goals.filter((g) =>
    window.plan!.some((week) => (week.goals[g.id]?.targetCount ?? 0) > 0)
  );
}

function isHandled(g: GoalStatus): boolean {
  return g.isDone || (g.periodFrequency === "weekly" && g.periodTarget > 1 && g.todayCount >= 1);
}

// A habit's run, in whichever unit its frequency is scored in - days for daily, weeks for
// weekly. `streak` carries the live run while a habit is tracked and the frozen one after it
// graduates, so both cases read the same field.
function runLabel(g: GoalStatus): string {
  return `${g.streak}${g.frequency === "daily" ? "d" : "w"}`;
}

function runText(g: GoalStatus): string {
  const unit = g.frequency === "daily" ? "day" : "week";
  return `${g.streak} ${unit}${g.streak === 1 ? "" : "s"} straight`;
}

function formatPeriod(frequency: "daily" | "weekly"): string {
  const today = getTodayPST();
  if (frequency === "daily") {
    return today.toLocaleDateString("en-US", {
      weekday: "long",
      month: "long",
      day: "numeric",
    });
  }
  const weekStart = new Date(today);
  weekStart.setDate(today.getDate() - (today.getDay() + 6) % 7); // Monday
  return `Week of ${weekStart.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
}

function StreakBadge({ streak }: { streak: number }) {
  if (streak === 0) return null;
  return (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-orange-600 bg-orange-50 border border-orange-200 rounded-full px-2 py-0.5">
      🔥 {streak} {streak === 1 ? "streak" : "in a row"}
    </span>
  );
}

function HabitForm({
  initial,
  onSave,
  onCancel,
  loading,
}: {
  initial?: Goal;
  onSave: (goal: Goal) => void;
  onCancel: () => void;
  loading: boolean;
}) {
  const [name, setName] = useState(initial?.name ?? "");
  const [emoji, setEmoji] = useState(initial?.emoji ?? "");
  const [frequency, setFrequency] = useState<"daily" | "weekly">(initial?.frequency ?? "daily");
  const [targetCount, setTargetCount] = useState(initial?.targetCount ?? 1);
  const [nudgeDays, setNudgeDays] = useState<number[]>(initial?.nudgeDays ?? []);
  const [nudgeTime, setNudgeTime] = useState(initial?.nudgeTime ?? "21:00");
  const [nudgeEnabled, setNudgeEnabled] = useState(initial?.nudgeEnabled ?? true);
  const [intervalText, setIntervalText] = useState(
    initial?.nudgeIntervalMin != null ? String(initial.nudgeIntervalMin) : ""
  );

  const toggleNudgeDay = (day: number) =>
    setNudgeDays((prev) => prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]);

  const nudgeActive = frequency === "daily" ? nudgeEnabled : nudgeDays.length > 0;
  const requestedGap = intervalText.trim() === "" ? undefined : Number(intervalText);
  const gapIsSet = requestedGap != null && Number.isFinite(requestedGap);
  const previewSlots = nudgeSlots(nudgeTime, gapIsSet ? requestedGap : undefined);
  const previewCall = habitCallStart(nudgeTime, gapIsSet ? requestedGap : undefined);
  const spreadSlots = nudgeSlots(nudgeTime);
  const actualGap = previewSlots[1] - previewSlots[0];

  // Same clock as the time field, which the browser draws in the user's own hour cycle.
  // 24-hour "00:00" next to a picker that says "12:00 AM" reads as two different times.
  const clockLabel = (min: number) => {
    const wrapped = ((min % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
    const formatted = new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(2000, 0, 1, Math.floor(wrapped / 60), wrapped % 60));
    return min >= MINUTES_PER_DAY ? `${formatted} next day` : formatted;
  };
  const listTimes = (slots: number[]) => slots.map(clockLabel).join(", ");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    onSave({
      id: initial?.id ?? crypto.randomUUID(),
      name: name.trim(),
      emoji: emoji.trim() || "✓",
      frequency,
      targetCount,
      nudgeDays: frequency === "weekly" ? nudgeDays : undefined,
      nudgeEnabled: frequency === "daily" ? nudgeEnabled : undefined,
      nudgeTime: nudgeActive ? nudgeTime : undefined,
      // null clears a gap that was saved before, which is what puts the habit back on the
      // spread-until-10pm schedule. Omitting the field would leave the old gap in place.
      // Store the gap the preview actually uses. A typed 5 is kept at the 20-minute floor and a
      // gap that would run past the overnight window is pulled back, so the field and the texts
      // stay the same number after a reload.
      nudgeIntervalMin: nudgeActive && gapIsSet ? actualGap : null,
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="rounded-2xl border border-gray-200 bg-white shadow-sm p-5 space-y-4"
    >
      <div className="flex gap-3">
        <input
          type="text"
          placeholder="😀"
          value={emoji}
          onChange={(e) => setEmoji(e.target.value)}
          className="w-14 text-2xl text-center border border-gray-200 rounded-xl p-2 focus:outline-none focus:ring-2 focus:ring-gray-300"
          maxLength={4}
        />
        <input
          type="text"
          placeholder="Habit name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="flex-1 border border-gray-200 rounded-xl px-3 py-2 text-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-300"
          autoFocus
          required
        />
      </div>

      <div className="flex items-center gap-3">
        <div className="flex rounded-xl border border-gray-200 overflow-hidden text-sm">
          <button
            type="button"
            onClick={() => setFrequency("daily")}
            className={`px-3 py-1.5 transition-colors ${
              frequency === "daily" ? "bg-gray-900 text-white" : "text-gray-500 hover:bg-gray-50"
            }`}
          >
            Daily
          </button>
          <button
            type="button"
            onClick={() => setFrequency("weekly")}
            className={`px-3 py-1.5 transition-colors ${
              frequency === "weekly" ? "bg-gray-900 text-white" : "text-gray-500 hover:bg-gray-50"
            }`}
          >
            Weekly
          </button>
        </div>

        <div className="flex items-center gap-2 ml-auto">
          <button
            type="button"
            onClick={() => setTargetCount(Math.max(1, targetCount - 1))}
            className="w-7 h-7 rounded-full border border-gray-200 text-gray-500 hover:bg-gray-50 flex items-center justify-center text-lg leading-none"
          >
            −
          </button>
          <span className="text-sm text-gray-700 w-20 text-center">
            {targetCount}× / {frequency === "daily" ? "day" : "week"}
          </span>
          <button
            type="button"
            onClick={() => setTargetCount(targetCount + 1)}
            className="w-7 h-7 rounded-full border border-gray-200 text-gray-500 hover:bg-gray-50 flex items-center justify-center text-lg leading-none"
          >
            +
          </button>
        </div>
      </div>

      {frequency === "daily" && (
        <label className="flex items-center gap-2 text-sm text-gray-700 cursor-pointer">
          <input
            type="checkbox"
            checked={nudgeEnabled}
            onChange={(e) => setNudgeEnabled(e.target.checked)}
            className="w-4 h-4 rounded border-gray-300 text-gray-900 focus:ring-gray-300"
          />
          Nudge me daily
        </label>
      )}

      {frequency === "weekly" && (
        <div>
          <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">Nudge me on</p>
          <div className="flex gap-1.5">
            {["S","M","T","W","T","F","S"].map((label, day) => (
              <button
                key={day}
                type="button"
                onClick={() => toggleNudgeDay(day)}
                className={`w-8 h-8 rounded-full text-xs font-medium transition-colors ${
                  nudgeDays.includes(day)
                    ? "bg-gray-900 text-white"
                    : "bg-gray-100 text-gray-500 hover:bg-gray-200"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {nudgeActive && (
        <div>
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-gray-500 uppercase tracking-wide">First reminder (PST)</p>
            <input
              type="time"
              value={nudgeTime}
              onChange={(e) => setNudgeTime(e.target.value)}
              // Uncapped. It used to stop at 21:00, because past that there was no span left to
              // divide into three reminders before the 10pm call - a late habit collapsed to a
              // single text. The schedule now falls back to 20-minute spacing and runs the
              // ladder on into the small hours instead, so any hour is a real choice.
              className="border border-gray-200 rounded-xl px-3 py-1.5 text-sm text-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-300"
            />
          </div>
          <div className="flex items-center justify-between gap-3 mt-3">
            <label htmlFor="nudge-gap" className="text-xs font-medium text-gray-500 uppercase tracking-wide">
              Between texts
            </label>
            <div className="flex items-center gap-2">
              <input
                id="nudge-gap"
                type="number"
                inputMode="numeric"
                step={1}
                value={intervalText}
                placeholder="spread"
                onChange={(e) => setIntervalText(e.target.value)}
                className="w-20 border border-gray-200 rounded-xl px-3 py-1.5 text-sm text-gray-700 focus:outline-none focus:ring-2 focus:ring-gray-300"
              />
              <span className="text-xs text-gray-400">min</span>
            </div>
          </div>
          <p className="text-xs text-gray-400 mt-1.5">
            Texts at {listTimes(previewSlots)}, then a call at {clockLabel(previewCall)}.
            {gapIsSet
              ? actualGap !== Math.round(requestedGap)
                ? ` That's ${actualGap} min, the closest gap that still fits. Clear it for ${listTimes(spreadSlots)} instead.`
                : ` Clear it for ${listTimes(spreadSlots)} instead.`
              : " Leave this blank to keep that spacing."}
          </p>
        </div>
      )}

      <div className="flex gap-2 pt-1">
        <button
          type="submit"
          disabled={loading || !name.trim()}
          className="flex-1 bg-gray-900 text-white rounded-xl py-2 text-sm font-medium hover:bg-gray-700 disabled:opacity-50 transition-colors"
        >
          {initial ? "Save changes" : "Add habit"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 text-sm text-gray-500 hover:text-gray-700 transition-colors"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

// Graduated habits, as a shelf of medallions above the active list. Collapsible because the
// shelf only ever grows: left open forever it would eventually push the habits still being
// worked on below the fold, which is exactly backwards for a tracker's home screen.
function TrophyShelf({
  goals,
  onUngraduate,
  loading,
}: {
  goals: GoalStatus[];
  onUngraduate: (id: string) => void;
  loading: boolean;
}) {
  const [open, setOpen] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = goals.find((g) => g.id === selectedId) ?? null;

  return (
    <section className="mb-6">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-xs font-medium text-amber-700 hover:text-amber-800 transition-colors"
      >
        <span aria-hidden>🏆</span>
        <span>Graduated · {goals.length}</span>
        <svg
          className={`w-3 h-3 transition-transform duration-200 ${open ? "" : "-rotate-90"}`}
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          aria-hidden
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 4.5L6 7.5L9 4.5" />
        </svg>
      </button>

      {open && (
        <div className="mt-2.5">
          <div className="flex gap-2 overflow-x-auto pb-1">
            {goals.map((g) => {
              const isSelected = g.id === selectedId;
              return (
                <button
                  key={g.id}
                  onClick={() => setSelectedId(isSelected ? null : g.id)}
                  aria-pressed={isSelected}
                  className={`flex-shrink-0 w-[4.25rem] rounded-xl border px-2 py-2 flex flex-col items-center gap-0.5 transition-colors ${
                    isSelected
                      ? "border-amber-400 bg-amber-100"
                      : "border-amber-200 bg-amber-50 hover:bg-amber-100"
                  }`}
                >
                  <span className="text-2xl leading-none">{g.emoji}</span>
                  <span className="text-[10px] font-medium text-amber-700 tabular-nums">{runLabel(g)}</span>
                </button>
              );
            })}
          </div>

          {selected && (
            <div className="mt-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5">
              <p className="text-sm font-medium text-gray-900 break-words">
                <span className="mr-1.5">{selected.emoji}</span>
                {selected.name}
              </p>
              <p className="text-xs text-gray-500 mt-0.5">
                {runText(selected)}
                {selected.graduatedAt && (
                  <>
                    {" · graduated "}
                    {new Date(selected.graduatedAt + "T12:00:00").toLocaleDateString("en-US", {
                      month: "short",
                      day: "numeric",
                    })}
                  </>
                )}
              </p>
              <button
                onClick={() => onUngraduate(selected.id)}
                disabled={loading}
                className="mt-2 text-xs text-gray-400 hover:text-gray-600 underline disabled:opacity-50"
              >
                start tracking again
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** How many missed days the prompt names before it falls back to counting them. */
const MAX_NAMED_MISSED_DAYS = 4;

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

// What the prompt actually says, which depends on why we're asking. Every version of it points
// at a specific day, daily and weekly alike: "last week you got 5 of 6" is a scoreboard, and a
// week isn't a thing anyone can account for, whereas "Sunday you missed this" is a question with
// an answer. The week's arithmetic is only reached for when there's no day to name yet.
function reflectionPromptText(prompt: ReflectionPrompt): ReactNode {
  const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;
  const weekdayOf = (date: string) =>
    new Date(date + "T12:00:00").toLocaleDateString("en-US", { weekday: "long" });

  if (prompt.reason === "missed-day") {
    // One day reads better as a weekday ("Sunday you missed this") than as a date; a run of them
    // needs dates to be legible at all. Only the most recent few are named - a fortnight's
    // backlog listed in full is a wall of dates nobody reads - with the count carrying the rest.
    if (prompt.dates.length === 1) {
      return (
        <>
          <span className="font-medium">{weekdayOf(prompt.dates[0])}</span> you missed this. What got in the way?
        </>
      );
    }
    const shown = prompt.dates.slice(-MAX_NAMED_MISSED_DAYS);
    const named = joinList(
      shown.map((d) => new Date(d + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" }))
    );
    const rest = prompt.dates.length - shown.length;
    return (
      <>
        You missed this on {rest > 0 ? `${days(prompt.dates.length)}, most recently ` : null}
        <span className="font-medium">{named}</span>. What got in the way?
      </>
    );
  }

  if (prompt.reason === "week-missed") {
    // No day to name means the whole of last week was paused or the habit is brand new, neither
    // of which reaches here - but the count is still the honest thing to say if it ever does.
    return prompt.date ? (
      <>
        <span className="font-medium">{weekdayOf(prompt.date)}</span> you missed this. What got in the way?
      </>
    ) : (
      <>
        Last week you got <span className="font-medium">{prompt.completed} of {prompt.target}</span>.
        What got in the way?
      </>
    );
  }

  const behind = prompt.target - prompt.completed > prompt.daysLeft;
  // A week can be out of slack before any of its days have closed - a 7x/week habit is behind on
  // Monday morning - and then there's genuinely no missed day yet, only arithmetic.
  if (!prompt.date) {
    return behind ? (
      <>
        You’re at <span className="font-medium">{prompt.completed} of {prompt.target}</span> this week
        with only {days(prompt.daysLeft)} left - this one’s out of reach now. What got in the way?
      </>
    ) : (
      <>
        You’re at <span className="font-medium">{prompt.completed} of {prompt.target}</span> this week
        with {days(prompt.daysLeft)} left - every remaining day has to count. What’s getting in the way?
      </>
    );
  }

  return behind ? (
    <>
      <span className="font-medium">{weekdayOf(prompt.date)}</span> you missed this, and this week’s
      out of reach now. What got in the way?
    </>
  ) : (
    <>
      <span className="font-medium">{weekdayOf(prompt.date)}</span> you missed this, and every
      remaining day this week has to count now. What’s getting in the way?
    </>
  );
}

// Enough to be a thought rather than a keystroke, low enough that one honest sentence clears it.
const MIN_REFLECTION_CHARS = 15;

function ReflectionModal({
  goal,
  prompt,
  saving,
  onSubmit,
  onSkip,
  onDismiss,
}: {
  goal: GoalStatus;
  prompt: ReflectionPrompt;
  saving: boolean;
  onSubmit: (text: string) => void;
  onSkip: () => void;
  onDismiss: () => void;
}) {
  const [text, setText] = useState("");
  // Skipping excuses the days, so it takes typing the sentence out rather than one tap.
  const [confirmingSkip, setConfirmingSkip] = useState(false);
  const [skipText, setSkipText] = useState("");
  useEffect(() => {
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = ""; };
  }, []);

  // A required prompt can't be closed: it is answered with a sentence, or with "I skipped
  // on purpose" for a miss that was deliberate. It never checks a habit in. An optional prompt
  // closes freely with "Not now".
  const short = text.trim().length < MIN_REFLECTION_CHARS;
  const blocked = prompt.required && short;
  // One reflection answers the whole run, so say so - otherwise the grid filling in several
  // amber rings from one box of text looks like it went somewhere it shouldn't have.
  const coveredDays = prompt.reason === "missed-day" ? prompt.dates.length : 1;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4"
      onClick={(e) => e.target === e.currentTarget && !prompt.required && onDismiss()}
    >
      <div className="w-full max-w-sm rounded-2xl bg-white shadow-xl p-6 space-y-4">
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-2">
            <span className="text-2xl">{goal.emoji}</span>
            <h2 className="text-base font-semibold text-gray-900">{goal.name}</h2>
          </div>
          {!prompt.required && (
            <button
              onClick={onDismiss}
              aria-label="Close"
              className="text-gray-400 hover:text-gray-600 transition-colors text-lg leading-none"
            >
              ✕
            </button>
          )}
        </div>

        <p className="text-sm text-gray-700">{reflectionPromptText(prompt)}</p>

        {confirmingSkip ? (
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (isSkipPhrase(skipText) && !saving) onSkip();
            }}
          >
            <label htmlFor="skip-confirm" className="text-xs text-gray-500">
              Type <span className="font-medium text-gray-900">{SKIP_PHRASE}</span> to confirm.
            </label>
            <input
              id="skip-confirm"
              value={skipText}
              onChange={(e) => setSkipText(e.target.value)}
              autoComplete="off"
              enterKeyHint="done"
              className="w-full border border-gray-200 rounded-xl px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-300"
              autoFocus
            />
            {coveredDays > 1 && (
              <p className="text-xs text-gray-400">
                {coveredDays === 2 ? "This covers both days." : `This covers all ${coveredDays} days.`}
              </p>
            )}

            <button
              type="submit"
              disabled={!isSkipPhrase(skipText) || saving}
              className="w-full bg-gray-900 text-white rounded-xl py-2 text-sm font-medium hover:bg-gray-700 disabled:bg-gray-200 disabled:text-gray-400 disabled:cursor-not-allowed transition-colors"
            >
              Confirm skip
            </button>
            <button
              type="button"
              onClick={() => setConfirmingSkip(false)}
              className="text-xs text-gray-500 hover:text-gray-700 underline transition-colors"
            >
              Back
            </button>
          </form>
        ) : (
          <>
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={
                prompt.required
                  ? "A sentence is plenty - what actually happened?"
                  : "Optional - just thinking out loud is enough"
              }
              rows={3}
              className="w-full border border-gray-200 rounded-xl px-3 py-2 text-sm text-gray-900 placeholder-gray-400 resize-none focus:outline-none focus:ring-2 focus:ring-gray-300"
              autoFocus
            />

            {coveredDays > 1 && (
              <p className="text-xs text-gray-400 -mt-2">
                {coveredDays === 2 ? "This covers both days." : `This covers all ${coveredDays} days.`}
              </p>
            )}

            <div className="flex flex-col gap-2">
              <button
                onClick={() => onSubmit(text)}
                disabled={blocked || !text.trim() || saving}
                className="w-full bg-gray-900 text-white rounded-xl py-2 text-sm font-medium hover:bg-gray-700 disabled:bg-gray-200 disabled:text-gray-400 disabled:cursor-not-allowed transition-colors"
              >
                Save
              </button>
              {prompt.required ? (
                <>
                  {blocked && (
                    <p className="text-xs text-gray-400 text-center">
                      A sentence is enough to save this.
                    </p>
                  )}
                  <button
                    onClick={() => setConfirmingSkip(true)}
                    disabled={saving}
                    className="text-xs text-gray-500 hover:text-gray-700 underline transition-colors disabled:opacity-50"
                  >
                    I skipped on purpose
                  </button>
                </>
              ) : (
                <button
                  onClick={onDismiss}
                  className="text-xs text-gray-400 hover:text-gray-600 underline transition-colors"
                >
                  Not now
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}


// Habits under an open pause, collapsed by default: they are not being asked about, so they
// stay out of the way until someone wants to resume one.
function PausedSection({
  goals,
  onResume,
  loading,
}: {
  goals: GoalStatus[];
  onResume: (id: string) => void;
  loading: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section className="mt-6">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-xs font-medium text-sky-700 hover:text-sky-800 transition-colors"
      >
        <span aria-hidden>⏸</span>
        <span>Paused · {goals.length}</span>
        <svg
          className={`w-3 h-3 transition-transform duration-200 ${open ? "" : "-rotate-90"}`}
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          aria-hidden
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 4.5L6 7.5L9 4.5" />
        </svg>
      </button>
      {open && (
        <ul className="mt-2.5 space-y-2">
          {goals.map((g) => (
            <li
              key={g.id}
              className="flex items-center gap-3 rounded-2xl border border-sky-100 bg-sky-50/50 px-4 py-3"
            >
              <span className="text-xl flex-shrink-0">{g.emoji}</span>
              <span className="flex-1 min-w-0 truncate text-sm font-medium text-gray-700">{g.name}</span>
              <button
                onClick={() => onResume(g.id)}
                disabled={loading}
                className="text-xs font-medium text-sky-700 hover:text-sky-900 underline disabled:opacity-50"
              >
                resume
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function GoalCard({
  goal,
  onCheckIn,
  onUndo,
  onEdit,
  onDelete,
  onGraduate,
  onSnoozeGraduation,
  onPause,
  loading,
  dragHandleProps,
}: {
  goal: GoalStatus;
  onCheckIn: (id: string) => void;
  onUndo: (id: string) => void;
  onEdit: (id: string) => void;
  onDelete: (id: string) => void;
  onGraduate: (id: string) => void;
  onSnoozeGraduation: (id: string) => void;
  onPause: (id: string) => void;
  loading: boolean;
  dragHandleProps?: React.HTMLAttributes<HTMLButtonElement> & { ref?: React.Ref<HTMLButtonElement> };
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [nameExpanded, setNameExpanded] = useState(false);
  const [gradInfoOpen, setGradInfoOpen] = useState(false);
  const doneCard = goal.isDone;
  const doneCircle = isHandled(goal);
  const label = goal.periodFrequency === "daily" ? "today" : "this week";
  // A paused vacation week stores 0. Fall back to the standing target so the card still
  // describes the habit; the badge below is what says this week isn't asking for the normal
  // number. `vacationOverride` is checked against the plan's own week, not against whether a
  // window is "active" by literal date, so it still shows on the tail of a trip's last week
  // after the trip's own end date has passed.
  const asked = goal.periodTarget > 0 ? goal.periodTarget : goal.targetCount;
  const onVacationPlan = goal.vacationOverride;

  return (
    <div
      className={`rounded-2xl border p-5 transition-all duration-300 ${
        doneCard
          ? "bg-green-50 border-green-200"
          : "bg-white border-gray-200 shadow-sm"
      }`}
    >
      <div className="flex items-start gap-2">
        {dragHandleProps && (
          <button
            {...dragHandleProps}
            className="mt-2 cursor-grab active:cursor-grabbing touch-none text-gray-300 hover:text-gray-400 flex-shrink-0 focus:outline-none"
            tabIndex={-1}
            aria-label="Drag to reorder"
          >
            <svg viewBox="0 0 10 16" width="10" height="16" fill="currentColor">
              <circle cx="2" cy="2.5" r="1.5" /><circle cx="8" cy="2.5" r="1.5" />
              <circle cx="2" cy="8" r="1.5" /><circle cx="8" cy="8" r="1.5" />
              <circle cx="2" cy="13.5" r="1.5" /><circle cx="8" cy="13.5" r="1.5" />
            </svg>
          </button>
        )}
        <div className="flex flex-1 min-w-0 items-start justify-between gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1 min-w-0 cursor-pointer" onClick={() => setNameExpanded(e => !e)}>
            <span className="text-2xl flex-shrink-0">{goal.emoji}</span>
            <h2 className={`text-lg font-semibold text-gray-900 ${nameExpanded ? "break-words" : "truncate"}`}>
              {goal.name}
            </h2>
          </div>
          <p className="text-sm text-gray-500 mb-3">
            {asked}x {goal.periodFrequency} &middot; {formatPeriod(goal.periodFrequency)}
          </p>
          <div className="flex items-center gap-1.5 flex-wrap">
            <StreakBadge streak={goal.streak} />
            {onVacationPlan && (
              <span className="inline-flex items-center gap-1 text-xs font-medium text-sky-600 bg-sky-50 border border-sky-200 rounded-full px-2 py-0.5">
                {/* `asked` is the display fallback for a paused week (falls back to the standing
                    target so the subtitle still reads), so it's never 0 - checking it here would
                    report every paused habit as a kept one. `periodTarget` is the raw number. */}
                🌴 {goal.periodTarget === 0 ? "paused" : `vacation target: ${asked}x`}
              </span>
            )}
          </div>
        </div>

        <div className="flex-shrink-0">
          {doneCircle ? (
            <div className="flex flex-col items-end gap-2">
              <div className="w-12 h-12 rounded-full bg-green-500 flex items-center justify-center shadow-md">
                <svg className="w-6 h-6 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              </div>
              <div className="flex items-center gap-2">
                {goal.type === "mood" ? (
                  <button
                    onClick={() => onCheckIn(goal.id)}
                    disabled={loading}
                    className="text-xs text-indigo-500 hover:text-indigo-700 underline"
                  >
                    log another
                  </button>
                ) : (
                  <>
                    {goal.periodFrequency === "daily" && asked > 1 && (
                      <button
                        onClick={() => onCheckIn(goal.id)}
                        disabled={loading}
                        className="text-xs text-green-600 hover:text-green-800 underline"
                      >
                        +extra
                      </button>
                    )}
                    <button
                      onClick={() => onUndo(goal.id)}
                      disabled={loading}
                      className="text-xs text-gray-400 hover:text-gray-600 underline"
                    >
                      undo
                    </button>
                  </>
                )}
              </div>
            </div>
          ) : (
            <button
              onClick={() => onCheckIn(goal.id)}
              disabled={loading}
              className="w-12 h-12 rounded-full border-2 border-dashed border-gray-300 hover:border-green-400 hover:bg-green-50 transition-all duration-200 flex items-center justify-center group disabled:opacity-50"
            >
              <svg
                className="w-5 h-5 text-gray-300 group-hover:text-green-500 transition-colors"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2.5}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              </svg>
            </button>
          )}
        </div>
        </div>
      </div>

      {asked > 1 && (
        <div className="mt-3">
          <div className="flex gap-1">
            {Array.from({ length: asked }).map((_, i) => (
              <div
                key={i}
                className={`h-1.5 flex-1 rounded-full transition-colors ${
                  i < goal.completedThisPeriod ? "bg-green-500" : "bg-gray-200"
                }`}
              />
            ))}
          </div>
          <p className="text-xs text-gray-400 mt-1">
            {goal.completedThisPeriod}/{asked} {label}
          </p>
        </div>
      )}

      {/* The offer sits inline with edit/delete rather than in a banner of its own. It's a
          suggestion about a habit that's going *well*, so it shouldn't shout - and it appears on
          every eligible card at once, which a full-width callout turns into a wall of amber. The
          reasoning behind it moves behind the ⓘ, on demand. */}
      <div className="flex items-center gap-3 mt-3 pt-2 border-t border-gray-100">
        {goal.canGraduate && !confirmDelete && (
          <div className="flex items-center gap-1 mr-auto">
            <button
              onClick={() => onGraduate(goal.id)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 hover:text-amber-900 disabled:opacity-50"
            >
              <span aria-hidden>🎓</span>
              <span className="underline">graduate</span>
            </button>
            <button
              onClick={() => setGradInfoOpen((v) => !v)}
              aria-label="What does graduating do?"
              aria-expanded={gradInfoOpen}
              className={`w-4 h-4 rounded-full border text-[10px] leading-none flex items-center justify-center transition-colors ${
                gradInfoOpen
                  ? "border-amber-400 bg-amber-100 text-amber-800"
                  : "border-amber-300 text-amber-600 hover:bg-amber-50"
              }`}
            >
              ?
            </button>
          </div>
        )}
        <div className={`flex gap-3 ${goal.canGraduate && !confirmDelete ? "" : "ml-auto"}`}>
        {confirmDelete ? (
          <>
            <span className="text-xs text-gray-500">Delete this habit?</span>
            <button
              onClick={() => onDelete(goal.id)}
              className="text-xs text-red-500 hover:text-red-700 font-medium underline"
            >
              yes, delete
            </button>
            <button
              onClick={() => setConfirmDelete(false)}
              className="text-xs text-gray-400 hover:text-gray-600 underline"
            >
              cancel
            </button>
          </>
        ) : (
          <>
            {goal.type !== "mood" && (
              <button
                onClick={() => onPause(goal.id)}
                disabled={loading}
                className="text-xs text-gray-400 hover:text-gray-600 underline disabled:opacity-50"
              >
                pause
              </button>
            )}
            <button
              onClick={() => onEdit(goal.id)}
              className="text-xs text-gray-400 hover:text-gray-600 underline"
            >
              edit
            </button>
            <button
              onClick={() => setConfirmDelete(true)}
              className="text-xs text-gray-400 hover:text-red-500 underline"
            >
              delete
            </button>
          </>
        )}
        </div>
      </div>

      {goal.canGraduate && gradInfoOpen && !confirmDelete && (
        <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
          <p className="text-[11px] leading-relaxed text-amber-900">
            <span className="font-medium">{runText(goal)}</span> - long enough that this looks
            automatic. Graduating moves it to your trophy shelf and stops tracking it: no
            check-ins, no nudges, no reflection prompts. You can start tracking it again any time.
          </p>
          <button
            onClick={() => onSnoozeGraduation(goal.id)}
            disabled={loading}
            className="mt-1.5 text-[11px] text-gray-400 hover:text-gray-600 underline disabled:opacity-50"
          >
            not yet - don&rsquo;t ask again for two weeks
          </button>
        </div>
      )}
    </div>
  );
}

function SortableGoalCard(props: React.ComponentProps<typeof GoalCard>) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.goal.id,
  });
  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.5 : 1,
        zIndex: isDragging ? 10 : undefined,
        position: "relative",
      }}
    >
      <GoalCard {...props} dragHandleProps={{ ...attributes, ...listeners }} />
    </div>
  );
}

/**
 * `initialGoals`/`initialVacation` are rendered on the server by `app/[user]/page.tsx`, so the
 * habit list is in the HTML rather than fetched after hydration. That mattered: the document,
 * the JS chunks and hydration took 350ms before the first `/api/goals` request was even issued,
 * and the user stared at a skeleton for the whole of it.
 *
 * They're optional. Without them this still works exactly as before - fetch on mount, skeleton
 * until it lands - which is what the other views do and what a client-side navigation does.
 */
export function HomePage({
  userId,
  initialGoals,
  initialVacation,
}: {
  userId?: string;
  initialGoals?: GoalStatus[];
  initialVacation?: { active: VacationWindow | null; upcoming: VacationWindow | null };
}) {
  const [goals, setGoals] = useState<GoalStatus[]>(initialGoals ?? []);
  const [loading, setLoading] = useState(false);
  const [initialLoad, setInitialLoad] = useState(!initialGoals);
  const [error, setError] = useState<string | null>(null);
  const [addingNew, setAddingNew] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [reflectionTarget, setReflectionTarget] = useState<GoalStatus | null>(() =>
    initialGoals
      ? loginReflectionToShow(initialGoals, { settled: false, advance: false })
      : null
  );
  const [savingReflection, setSavingReflection] = useState(false);
  // One prompt when the page opens. Closing it settles the visit. Saving
  // advances to the next habit that still has one.
  const promptSettled = useRef(false);
  const promptAdvance = useRef(false);
  const reflectionsAnswered = useRef(new Set<string>());
  const [moodModalOpen, setMoodModalOpen] = useState(false);
  const [hideDone, setHideDone] = useState(false);
  const [vacation, setVacation] = useState<VacationWindow | null>(initialVacation?.active ?? null);
  const [upcomingVacation, setUpcomingVacation] = useState<VacationWindow | null>(
    initialVacation?.upcoming ?? null
  );
  const [vacationFormOpen, setVacationFormOpen] = useState(false);

  const q = userId ? `?user=${encodeURIComponent(userId)}` : "";

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );

  const fetchGoals = useCallback(async () => {
    try {
      const res = await timedFetch(`/api/goals${q}`);
      if (!res.ok) throw new Error("Failed to load");
      const data = await res.json();
      setGoals(data);
    } catch {
      setError("Couldn't load goals. Is the server running?");
    } finally {
      setInitialLoad(false);
      logFirstData("home");
    }
  }, [q]);

  const fetchVacation = useCallback(async () => {
    try {
      const res = await timedFetch(`/api/vacation${q}`);
      if (!res.ok) return;
      const data = await res.json();
      setVacation(data.active);
      setUpcomingVacation(data.upcoming);
    } catch {
      // non-critical — leave prior state
    }
  }, [q]);

  // Server-rendered data is already current as of this request, so re-fetching it on mount
  // would be a second round trip for an identical answer. Later refreshes (midnight, check-ins)
  // go through fetchGoals as normal.
  const serverRendered = useRef(!!initialGoals);
  useEffect(() => {
    if (serverRendered.current) {
      serverRendered.current = false;
      logFirstData("home (server-rendered)");
      return;
    }
    fetchGoals();
    fetchVacation();
  }, [fetchGoals, fetchVacation]);

  // The sheet opens from the list the page already has. A later refresh
  // (check-in, midnight) must not raise it again. Saving is the exception:
  // that visit is working through the habits that are waiting.
  useEffect(() => {
    if (initialLoad) return;
    // Already on screen, including the one rendered with the page. A refresh
    // that no longer has this question closes it without writing, so a sheet
    // left open on another screen does not get answered twice. The next habit
    // waits for the next visit rather than appearing under the person.
    if (reflectionTarget) {
      const current = goals.find((g) => g.id === reflectionTarget.id);
      if (!sameReflectionPrompt(current?.reflection, reflectionTarget.reflection)) {
        promptAdvance.current = false;
        promptSettled.current = true;
        setReflectionTarget(null);
        return;
      }
      promptSettled.current = true;
      return;
    }
    const next = loginReflectionToShow(
      goals,
      { settled: promptSettled.current, advance: promptAdvance.current },
      reflectionsAnswered.current
    );
    promptSettled.current = true;
    promptAdvance.current = false;
    if (next) setReflectionTarget(next);
  }, [goals, initialLoad, reflectionTarget]);

  // Refresh at midnight PST
  useEffect(() => {
    function msUntilMidnightPST(): number {
      const now = new Date();
      const pstNow = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
      const msSinceMidnight =
        pstNow.getHours() * 3600000 +
        pstNow.getMinutes() * 60000 +
        pstNow.getSeconds() * 1000 +
        pstNow.getMilliseconds();
      return 86400000 - msSinceMidnight;
    }

    let timeout: ReturnType<typeof setTimeout>;
    function scheduleRefresh() {
      timeout = setTimeout(() => {
        fetchGoals();
        fetchVacation();
        scheduleRefresh();
      }, msUntilMidnightPST());
    }
    scheduleRefresh();
    return () => clearTimeout(timeout);
  }, [fetchGoals, fetchVacation]);

  // A phone that was backgrounded while the sheet was open learns, on return,
  // that another screen already answered. The listener does not fire on load.
  useEffect(() => {
    function onVisible() {
      if (document.visibilityState === "visible") fetchGoals();
    }
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [fetchGoals]);

  const doCheckIn = async (goalId: string) => {
    setLoading(true);
    try {
      const res = await timedFetch(`/api/checkins${q}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goalId }),
      });
      if (!res.ok) throw new Error("Check-in failed");
      await fetchGoals();
    } catch {
      setError("Check-in failed. Try again.");
    } finally {
      setLoading(false);
    }
  };

  const handleCheckIn = (goalId: string) => {
    const goal = goals.find((g) => g.id === goalId);
    if (goal?.type === "mood") {
      setMoodModalOpen(true);
      return;
    }
    doCheckIn(goalId);
  };

  const handleMoodSubmit = async (emoji: string, text: string) => {
    setMoodModalOpen(false);
    setLoading(true);
    try {
      await timedFetch(`/api/mood${q}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emoji, text }),
      });
      await fetchGoals();
    } catch {
      setError("Failed to log check-in. Try again.");
    } finally {
      setLoading(false);
    }
  };

  const handleReflectionSubmit = async (text: string, skipped = false) => {
    if (!reflectionTarget || savingReflection) return;
    const trimmed = text.trim();
    if (!skipped && !trimmed) return;
    const goalId = reflectionTarget.id;
    setSavingReflection(true);
    try {
      const res = await timedFetch(`/api/reflections${q}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          goalId,
          ...(skipped ? { skipped: true } : { text: trimmed }),
          dates: reflectionTarget.reflection
            ? reflectionSheetDates(reflectionTarget.reflection)
            : [],
        }),
      });
      if (!res.ok) throw new Error("Save failed");
      reflectionsAnswered.current.add(goalId);
      promptAdvance.current = true;
      setReflectionTarget(null);
      await fetchGoals();
    } catch {
      setError("Couldn't save that reflection. Try again.");
    } finally {
      setSavingReflection(false);
    }
  };

  const handleReflectionDismiss = () => {
    promptAdvance.current = false;
    promptSettled.current = true;
    setReflectionTarget(null);
  };

  const handleUndo = async (goalId: string) => {
    setLoading(true);
    try {
      const res = await timedFetch(`/api/checkins${q}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goalId }),
      });
      if (!res.ok) throw new Error("Undo failed");
      await fetchGoals();
    } catch {
      setError("Undo failed. Try again.");
    } finally {
      setLoading(false);
    }
  };

  const handleSaveHabit = async (goal: Goal) => {
    setLoading(true);
    try {
      const res = await timedFetch(`/api/goals${q}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(goal),
      });
      if (!res.ok) throw new Error("Save failed");
      setAddingNew(false);
      setEditingId(null);
      await fetchGoals();
    } catch {
      setError("Couldn't save habit. Try again.");
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteHabit = async (goalId: string) => {
    setLoading(true);
    try {
      const res = await timedFetch(`/api/goals${q}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: goalId }),
      });
      if (!res.ok) throw new Error("Delete failed");
      await fetchGoals();
    } catch {
      setError("Couldn't delete habit. Try again.");
    } finally {
      setLoading(false);
    }
  };

  const toggleVacationForm = () => setVacationFormOpen((v) => !v);

  const handleEndVacation = async () => {
    setLoading(true);
    try {
      const res = await timedFetch(`/api/vacation${q}`, { method: "DELETE" });
      if (!res.ok) throw new Error("Failed to end vacation");
      setVacation(null);
      setUpcomingVacation(null);
      await fetchGoals(); // streak numbers may shift back under normal rules
    } catch {
      setError("Couldn't end vacation. Try again.");
    } finally {
      setLoading(false);
    }
  };

  // Graduated habits live on the trophy shelf, not in the tracked list, so every bit of the
  // active UI below (ordering, drag-reorder, hide-completed, the all-done celebration) works
  // off `sortedGoals` and never sees them.
  const graduatedGoals = goals.filter((g) => g.graduatedAt);
  // Paused habits are set aside in their own section for the same reason: nothing about them is
  // being asked right now, so they shouldn't take space in the list of what is.
  const pausedGoals = goals.filter((g) => !g.graduatedAt && g.paused);
  const sortedGoals = goals
    .filter((g) => !g.graduatedAt && !g.paused)
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999));

  const handleDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const oldIndex = sortedGoals.findIndex((g) => g.id === active.id);
    const newIndex = sortedGoals.findIndex((g) => g.id === over.id);
    const reordered = arrayMove(sortedGoals, oldIndex, newIndex);

    setGoals(reordered.map((g, i) => ({ ...g, order: i })));

    try {
      await timedFetch(`/api/goals${q}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderedIds: reordered.map((g) => g.id) }),
      });
    } catch {
      setError("Couldn't save order. Try again.");
      fetchGoals();
    }
  };

  const allDone = sortedGoals.length > 0 && sortedGoals.every((g) => g.isDone);

  const postGraduation = async (goalId: string, graduation: "graduate" | "ungraduate" | "snooze") => {
    setLoading(true);
    try {
      const res = await timedFetch(`/api/goals${q}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goalId, graduation }),
      });
      if (!res.ok) throw new Error("Graduation update failed");
      await fetchGoals();
    } catch {
      setError("Couldn't update that habit. Try again.");
    } finally {
      setLoading(false);
    }
  };

  const postPause = async (goalId: string, pause: "pause" | "resume") => {
    setLoading(true);
    try {
      const res = await timedFetch(`/api/goals${q}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goalId, pause }),
      });
      if (!res.ok) throw new Error("Pause update failed");
      await fetchGoals();
    } catch {
      setError("Couldn't update that habit. Try again.");
    } finally {
      setLoading(false);
    }
  };

  const updatedLabel = new Date(versionData.updatedAt + "T12:00:00").toLocaleDateString("en-US", {
    month: "short", day: "numeric",
  });

  return (
    <main className="max-w-md mx-auto px-4 py-10">
      {/* Header */}
      <div className="flex items-start justify-between mb-8">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">Hey {userId ? userId.charAt(0).toUpperCase() + userId.slice(1) : "Alan"} 👋</h1>
          <p className="text-gray-500 mt-1">
            {getTodayPST().toLocaleDateString("en-US", {
              weekday: "long",
              month: "long",
              day: "numeric",
            })}
          </p>
        </div>
        <div className="text-right mt-1">
          <p className="text-xs font-semibold text-gray-400">v{versionData.version}</p>
          <p className="text-[11px] text-gray-300">updated {updatedLabel}</p>
          {!vacation && !upcomingVacation && (
            <button
              onClick={toggleVacationForm}
              className="text-[11px] text-gray-400 hover:text-gray-600 underline mt-1"
            >
              🌴 vacation mode
            </button>
          )}
        </div>
      </div>

      <PushReminders userId={userId} />

      {/* Vacation planner */}
      {vacationFormOpen && !vacation && !upcomingVacation && (
        <VacationPlanner
          goals={sortedGoals}
          userId={userId}
          today={getTodayDateStr()}
          onSaved={(data) => {
            const { active, upcoming } = data as { active: VacationWindow | null; upcoming: VacationWindow | null };
            setVacation(active);
            setUpcomingVacation(upcoming);
            setVacationFormOpen(false);
            fetchGoals(); // a planned week can change what's expected today
          }}
          onCancel={() => setVacationFormOpen(false)}
        />
      )}

      {/* Vacation active banner */}
      {vacation && (
        <div className="mb-6 rounded-2xl bg-sky-50 border border-sky-200 p-4 flex items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-sky-900">
              🌴 {vacation.goalIds.length} habit{vacation.goalIds.length === 1 ? "" : "s"} paused until{" "}
              {new Date(vacation.endDate + "T12:00:00").toLocaleDateString("en-US", {
                month: "short",
                day: "numeric",
              })}
            </p>
            <p className="text-xs text-sky-600 mt-0.5">
              {goals.filter((g) => vacation.goalIds.includes(g.id)).map((g) => g.emoji).join(" ") || "Nudges paused. Streaks are safe."}
            </p>
            {/* The habits the plan keeps running, which the "paused" count above doesn't cover -
                they're still scored, just against the smaller number chosen for the week. */}
            {keptOnVacation(vacation, goals).length > 0 && (
              <p className="text-xs text-sky-500 mt-0.5">
                {keptOnVacation(vacation, goals).map((g) => g.emoji).join(" ")} still running
              </p>
            )}
          </div>
          <button
            onClick={handleEndVacation}
            className="text-xs text-sky-600 hover:text-sky-800 underline flex-shrink-0"
          >
            end early
          </button>
        </div>
      )}

      {/* Vacation scheduled (not started yet) banner */}
      {!vacation && upcomingVacation && (
        <div className="mb-6 rounded-2xl bg-sky-50 border border-sky-200 p-4 flex items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-sky-900">
              🌴 {upcomingVacation.goalIds.length} habit{upcomingVacation.goalIds.length === 1 ? "" : "s"} scheduled for vacation{" "}
              {new Date(upcomingVacation.startDate + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })}
              {" – "}
              {new Date(upcomingVacation.endDate + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })}
            </p>
            <p className="text-xs text-sky-600 mt-0.5">
              {goals.filter((g) => upcomingVacation.goalIds.includes(g.id)).map((g) => g.emoji).join(" ")}
            </p>
            {keptOnVacation(upcomingVacation, goals).length > 0 && (
              <p className="text-xs text-sky-500 mt-0.5">
                {keptOnVacation(upcomingVacation, goals).map((g) => g.emoji).join(" ")} still running
              </p>
            )}
          </div>
          <button
            onClick={handleEndVacation}
            className="text-xs text-sky-600 hover:text-sky-800 underline flex-shrink-0"
          >
            cancel
          </button>
        </div>
      )}

      {/* All done banner */}
      {allDone && (
        <div className="mb-6 rounded-2xl bg-green-500 text-white p-4 text-center shadow-md">
          <p className="text-xl font-bold">All done for today! 🎉</p>
          <p className="text-green-100 text-sm mt-0.5">Keep it up.</p>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="mb-4 p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
          {error}
          <button onClick={() => setError(null)} className="ml-2 underline">dismiss</button>
        </div>
      )}

      {/* Trophy shelf */}
      {!initialLoad && graduatedGoals.length > 0 && (
        <TrophyShelf
          goals={graduatedGoals}
          onUngraduate={(id) => postGraduation(id, "ungraduate")}
          loading={loading}
        />
      )}

      {/* Goals */}
      {!initialLoad && sortedGoals.some(isHandled) && (
        <div className="flex justify-end mb-3">
          <button
            onClick={() => setHideDone((v) => !v)}
            className="text-xs text-gray-400 hover:text-gray-600 underline"
          >
            {hideDone ? "show completed" : "hide completed"}
          </button>
        </div>
      )}
      {initialLoad ? (
        <div className="space-y-4">
          {[1, 2].map((i) => (
            <div key={i} className="rounded-2xl bg-white border border-gray-200 p-5 h-28 animate-pulse" />
          ))}
        </div>
      ) : (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
          <SortableContext items={sortedGoals.map((g) => g.id)} strategy={verticalListSortingStrategy}>
            <div className="space-y-4">
              {sortedGoals.filter((g) => !hideDone || !isHandled(g)).map((goal) =>
                editingId === goal.id ? (
                  <HabitForm
                    key={goal.id}
                    initial={goal}
                    onSave={handleSaveHabit}
                    onCancel={() => setEditingId(null)}
                    loading={loading}
                  />
                ) : (
                  <SortableGoalCard
                    key={goal.id}
                    goal={goal}
                    onCheckIn={handleCheckIn}
                    onUndo={handleUndo}
                    onEdit={setEditingId}
                    onDelete={handleDeleteHabit}
                    onGraduate={(id) => postGraduation(id, "graduate")}
                    onSnoozeGraduation={(id) => postGraduation(id, "snooze")}
                    onPause={(id) => postPause(id, "pause")}
                    loading={loading}
                  />
                )
              )}

          {addingNew ? (
            <HabitForm
              onSave={handleSaveHabit}
              onCancel={() => setAddingNew(false)}
              loading={loading}
            />
          ) : (
            <button
              onClick={() => setAddingNew(true)}
              className="w-full rounded-2xl border-2 border-dashed border-gray-200 p-4 text-sm text-gray-400 hover:border-gray-300 hover:text-gray-600 transition-colors"
            >
              + Add habit
            </button>
          )}
            </div>
          </SortableContext>
        </DndContext>
      )}

      {!initialLoad && pausedGoals.length > 0 && (
        <PausedSection
          goals={pausedGoals}
          onResume={(id) => postPause(id, "resume")}
          loading={loading}
        />
      )}

      {/* Reflection modal */}
      {reflectionTarget?.reflection && (
        <ReflectionModal
          key={reflectionTarget.id}
          goal={reflectionTarget}
          prompt={reflectionTarget.reflection}
          saving={savingReflection}
          onSubmit={handleReflectionSubmit}
          onSkip={() => handleReflectionSubmit("", true)}
          onDismiss={handleReflectionDismiss}
        />
      )}

      {/* Mood modal */}
      {moodModalOpen && (
        <MoodModal
          onSubmit={handleMoodSubmit}
          onClose={() => setMoodModalOpen(false)}
        />
      )}

    </main>
  );
}
