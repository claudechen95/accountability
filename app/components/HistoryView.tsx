"use client";

import React, { useEffect, useState, useCallback, useRef } from "react";
import type { Goal, TargetChange } from "@/lib/types";
import type { VacationTargetSpan } from "@/lib/target-history";
import type { VacationPlanVersion } from "@/lib/kv";
import { buildTargetTrend, daysBetween, monthTicks, targetLevels } from "@/lib/target-history";
import { mondayOfWeekKey, addDaysToDateStr } from "@/lib/dates";
import { timedFetch, logFirstData } from "@/lib/client-perf";

const PST = "America/Los_Angeles";

function getTodayPST(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: PST }).format(new Date());
}

interface HistoryEntry {
  period: string;
  count: number;
  done: boolean;
  vacation: boolean;
  paused?: boolean;
}

interface GoalHistory {
  goal: Goal;
  paused: boolean;
  entries: HistoryEntry[];
  streak: number;
  reflections: Record<string, string>;
  targetHistory: TargetChange[];
  vacationTargets?: VacationTargetSpan[];
}

/**
 * `initialHistory` is rendered on the server by the page wrapper, so the grids are in the HTML
 * rather than fetched after hydration. Optional - without it this fetches on mount as before,
 * which is what a client-side navigation into this view does.
 */

// --- Tooltip ---
function Tooltip({ text, children }: { text: string; children: React.ReactNode }) {
  return (
    <div className="relative group">
      {children}
      <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 hidden group-hover:block z-10 pointer-events-none">
        <div className="bg-gray-900 text-white text-[10px] rounded px-2 py-1 whitespace-pre-line max-w-[180px] text-center">
          {text}
        </div>
      </div>
    </div>
  );
}

// --- Backfill confirmation modal ---
function BackfillModal({
  period,
  goalName,
  goalEmoji,
  reflection,
  onConfirm,
  onCancel,
  saving,
  error,
}: {
  period: string;
  goalName: string;
  goalEmoji: string;
  reflection?: string;
  onConfirm: () => void;
  onCancel: () => void;
  saving: boolean;
  error?: string | null;
}) {
  useEffect(() => {
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = ""; };
  }, []);

  const dateLabel = new Date(period + "T12:00:00").toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4"
      onClick={(e) => e.target === e.currentTarget && onCancel()}
    >
      <div className="w-full max-w-sm rounded-2xl bg-white shadow-xl p-6 space-y-4">
        <div className="flex items-center gap-2">
          <span className="text-2xl">{goalEmoji}</span>
          <div>
            <h2 className="text-base font-semibold text-gray-900">{goalName}</h2>
            <p className="text-xs text-gray-400">{dateLabel}</p>
          </div>
        </div>
        {reflection && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3">
            <p className="text-xs font-medium text-amber-600 uppercase tracking-wide mb-1">Your reflection</p>
            <p className="text-sm text-gray-700 leading-snug">“{reflection}”</p>
          </div>
        )}
        <div className="space-y-1">
          <p className="text-sm text-gray-700">Mark this day as completed?</p>
          <p className="text-xs text-gray-400">Use this if you did it but forgot to log at the time.</p>
        </div>
        {error && <p className="text-xs text-red-600">{error}</p>}
        <div className="flex gap-2">
          <button
            onClick={onConfirm}
            disabled={saving}
            className="flex-1 bg-gray-900 text-white rounded-xl py-2 text-sm font-medium hover:bg-gray-700 disabled:opacity-50 transition-colors"
          >
            {saving ? "Saving…" : "Yes, backfill it"}
          </button>
          <button
            onClick={onCancel}
            className="px-4 py-2 text-sm text-gray-500 hover:text-gray-700"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

// --- Daily calendar grid (13 weeks × 7 days) ---
function DailyGrid({
  entries,
  frequency,
  reflections,
  onBackfill,
}: {
  entries: HistoryEntry[];
  frequency: "daily" | "weekly";
  reflections: Record<string, string>;
  onBackfill?: (period: string) => void;
}) {
  const today = getTodayPST();

  const firstDate = new Date((entries[0]?.period ?? today) + "T12:00:00");
  const dayOfWeek = (firstDate.getDay() + 6) % 7;
  const paddedEntries: (HistoryEntry | null)[] = [
    ...Array(dayOfWeek).fill(null),
    ...entries,
  ];
  while (paddedEntries.length % 7 !== 0) paddedEntries.push(null);

  const weeks: (HistoryEntry | null)[][] = [];
  for (let i = 0; i < paddedEntries.length; i += 7) {
    weeks.push(paddedEntries.slice(i, i + 7));
  }

  const dayLabels = ["M", "T", "W", "T", "F", "S", "Su"];

  return (
    <div>
      <div className="flex gap-1">
        <div className="flex flex-col gap-1 mr-1">
          <div className="h-3" />
          {dayLabels.map((d, i) => (
            <div key={i} className="w-4 h-3 flex items-center justify-start text-[9px] text-gray-400">
              {i % 2 === 0 ? d : ""}
            </div>
          ))}
        </div>
        {weeks.map((week, wi) => {
          // A column is labelled with the month that *starts* inside it, falling back to whatever
          // month the leftmost column opens in. Keying off the column's first day being the 1st
          // only labelled a month when its 1st happened to land on a Monday, so a 13-week grid
          // usually came out with one tick on it instead of three.
          const firstReal = week.find((e) => e !== null);
          const monthStart = week.find((e) => e?.period.endsWith("-01"));
          const labelled = monthStart ?? (wi === 0 ? firstReal : undefined);
          const monthLabel = labelled
            ? new Date(labelled.period + "T12:00:00").toLocaleDateString("en-US", { month: "short" })
            : "";

          return (
            <div key={wi} className="flex flex-col gap-1">
              <div className="h-3 flex items-end justify-center">
                {labelled && (
                  <span className="text-[9px] text-gray-400 leading-none">{monthLabel}</span>
                )}
              </div>
              {week.map((entry, di) => {
                if (!entry) {
                  return <div key={di} className="w-3 h-3 rounded-sm bg-transparent" />;
                }
                const isFuture = entry.period > today;
                const isToday = entry.period === today;
                // Keyed by the day the reflection was *written* (`getReflectionsByWrittenDay`),
                // which is usually a day the habit was done - the modal writes the text seconds
                // before the check-in it was gating. So this can't be gated on the day being missed,
                // which used to hide every reflection there is.
                const reflection = reflections[entry.period];
                // A day can be both: a check-in made on a vacation day is drawn as a green/sky
                // split rather than picking one, so neither fact is lost.
                const color = isFuture
                  ? "bg-gray-100"
                  : entry.done && entry.vacation
                  ? VACATION_DONE
                  : entry.done && entry.paused
                  ? PAUSED_DONE
                  : entry.done
                  ? "bg-green-500"
                  : entry.vacation
                  ? "bg-sky-200"
                  : entry.paused
                  ? "bg-slate-300"
                  : "bg-gray-200";
                // Fill carries the outcome and the ring carries "there's a reflection here", so
                // neither can hide the other - an amber fill on a missed day used to mean the
                // grid couldn't say "missed" and "reflected" at once.
                const ring = reflection ? " ring-1 ring-inset ring-amber-500" : "";
                const label = new Date(entry.period + "T12:00:00").toLocaleDateString("en-US", {
                  weekday: "short", month: "short", day: "numeric",
                });
                const status = isFuture
                  ? ""
                  : entry.done && entry.vacation
                  ? ` · ✓ · 🌴 vacation`
                  : entry.done && entry.paused
                  ? ` · ✓ · ⏸️ paused`
                  : frequency === "weekly"
                  ? entry.vacation
                    ? ` · 🌴 vacation`
                    : entry.paused
                    ? ` · ⏸️ paused`
                    : ""
                  : entry.done
                  ? ` · ✓`
                  : entry.vacation
                  ? ` · 🌴 vacation`
                  : entry.paused
                  ? ` · ⏸️ paused`
                  : isToday
                  ? ""
                  : ` · ✗ missed`;
                // A vacation day can be backfilled too: it isn't a miss, but a check-in made later
                // for a day the user was away is still theirs to record.
                const canBackfill = !isFuture && !isToday && !entry.done;
                const retroHint = canBackfill && onBackfill ? "\ntap to backfill" : "";
                const tooltipText = reflection
                  ? `${label}${status}\n"${reflection.length > 80 ? reflection.slice(0, 80) + "…" : reflection}"${retroHint}`
                  : `${label}${status}${retroHint}`;
                const clickable = canBackfill && !!onBackfill;
                return (
                  <Tooltip key={di} text={tooltipText}>
                    <div
                      className={`w-3 h-3 rounded-sm ${color}${ring} transition-colors ${clickable ? "cursor-pointer hover:opacity-70 active:scale-90" : "cursor-default"}`}
                      onClick={() => clickable && onBackfill!(entry.period)}
                    />
                  </Tooltip>
                );
              })}
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 mt-2 text-[10px] text-gray-400">
        <span className="flex items-center gap-1 whitespace-nowrap">
          <span className="w-3 h-3 shrink-0 rounded-sm bg-gray-200" />
          missed
        </span>
        <span className="flex items-center gap-1 whitespace-nowrap">
          <span className="w-3 h-3 shrink-0 rounded-sm bg-gray-200 ring-1 ring-inset ring-amber-500" />
          reflected
        </span>
        <span className="flex items-center gap-1 whitespace-nowrap">
          <span className="w-3 h-3 shrink-0 rounded-sm bg-sky-200" />
          vacation
        </span>
        <span className="flex items-center gap-1 whitespace-nowrap">
          <span className="w-3 h-3 shrink-0 rounded-sm bg-slate-300" />
          paused
        </span>
        <span className="flex items-center gap-1 whitespace-nowrap">
          <span className="w-3 h-3 shrink-0 rounded-sm bg-green-500" />
          done
        </span>
        <span className="flex items-center gap-1 whitespace-nowrap">
          <span className={`w-3 h-3 shrink-0 rounded-sm ${VACATION_DONE}`} />
          done on vacation
        </span>
      </div>
    </div>
  );
}

// --- Target over time ---
// A step line of what the habit has asked of the user, so a ramp-up (or a scaling back) is
// visible next to the grid of whether they actually did it. Purely a record: the grid above it
// still scores every past day against the habit's current target.
// Green and sky split on the diagonal: done *and* on vacation.
const PAUSED_DONE = "bg-[linear-gradient(135deg,#22c55e_50%,#cbd5e1_50%)]";
const VACATION_DONE = "bg-[linear-gradient(135deg,#22c55e_50%,#bae6fd_50%)]";
const CHART = { width: 300, height: 84, padLeft: 46, padRight: 6, padTop: 10, padBottom: 18 };
const UP = "#22c55e";   // green-500, same green the grid uses for a completed day
const DOWN = "#fbbf24"; // amber-400
const VACATION = "#0ea5e9"; // sky-500, the family of the grid's vacation cells

function shortDate(date: string): string {
  return new Date(date + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function TargetTrendChart({
  changes,
  endDate,
  vacation,
  current,
}: {
  changes: TargetChange[];
  endDate: string;
  vacation: VacationTargetSpan[];
  current: Pick<Goal, "frequency" | "targetCount">;
}) {
  // Which vacation span is being hovered or tapped. A native SVG <title> tooltip never shows on a
  // phone and is unreliable in Safari, so the tooltip is drawn by hand.
  const [activeVacation, setActiveVacation] = useState<number | null>(null);
  const trend = buildTargetTrend(changes, endDate, vacation, current);
  if (!trend) return null; // target never moved — a flat line is just noise

  const plotWidth = CHART.width - CHART.padLeft - CHART.padRight;
  const plotHeight = CHART.height - CHART.padTop - CHART.padBottom;
  const totalDays = Math.max(1, daysBetween(trend.domainStart, trend.domainEnd));
  const span = trend.maxPerWeek - trend.minPerWeek;

  const x = (date: string) =>
    CHART.padLeft + (daysBetween(trend.domainStart, date) / totalDays) * plotWidth;
  // A reshape that doesn't change the weekly total has nothing to slope between, so it sits on
  // the middle of the axis rather than dividing by a zero span.
  const y = (perWeek: number) =>
    span === 0
      ? CHART.padTop + plotHeight / 2
      : CHART.padTop + (1 - (perWeek - trend.minPerWeek) / span) * plotHeight;

  const points: [number, number][] = [];
  trend.segments.forEach((segment) => {
    points.push([x(segment.start), y(segment.perWeek)]);
    points.push([x(segment.end), y(segment.perWeek)]);
  });
  const path = (pts: [number, number][]) =>
    pts.map(([px, py], i) => `${i === 0 ? "M" : "L"} ${px.toFixed(1)} ${py.toFixed(1)}`).join(" ");

  // The stretch before the first recorded change has no known start date, so it runs off the
  // left edge rather than pretending the habit began there. It is drawn like any other level.

  const ticks = monthTicks(trend).filter(
    (tick, i, all) => i === 0 || x(tick.date) - x(all[i - 1].date) > 24
  );
  const latest = trend.steps[trend.steps.length - 1];
  const latestLabel = latest
    ? new Date(latest.date + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })
    : null;

  return (
    <div className="mt-5 pt-4 border-t border-gray-100">
      <p className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Target over time</p>
      <div className="relative">
      {activeVacation !== null && trend.vacation[activeVacation] && (() => {
        const v = trend.vacation[activeVacation];
        const base = trend.segments.find((seg) => v.start >= seg.start && v.start <= seg.end) ?? trend.segments[0];
        const mid = (x(v.start) + x(v.end)) / 2 / CHART.width;
        return (
          <div
            className="absolute z-10 -top-1 -translate-x-1/2 -translate-y-full rounded-lg bg-gray-900 px-2.5 py-1.5 text-[11px] leading-snug text-white shadow-lg pointer-events-none whitespace-nowrap"
            style={{ left: `${Math.min(80, Math.max(20, mid * 100))}%` }}
            role="tooltip"
          >
            <div className="font-medium">
              🌴 {shortDate(v.start)}{v.end !== v.start ? ` – ${shortDate(v.end)}` : ""}
            </div>
            <div className="text-gray-300">{v.label} (normally {base.label})</div>
          </div>
        );
      })()}
      <svg viewBox={`0 0 ${CHART.width} ${CHART.height}`} className="w-full" role="img" aria-label="Target over time">
        {targetLevels(trend).map((level) => (
          <g key={level.perWeek}>
            <line
              x1={CHART.padLeft}
              x2={CHART.width - CHART.padRight}
              y1={y(level.perWeek)}
              y2={y(level.perWeek)}
              stroke="#f3f4f6"
              strokeWidth={1}
            />
            <text
              x={CHART.padLeft - 6}
              y={y(level.perWeek) + 3}
              textAnchor="end"
              fontSize={9}
              fill="#9ca3af"
            >
              {level.label}
            </text>
          </g>
        ))}

        <path d={path(points)} fill="none" stroke="#111827" strokeWidth={1.5} strokeLinejoin="round" />

        {/* What a vacation week asked instead. Sits on the same axis as the normal line, with a
            dotted drop from it at each end so it reads as a detour from that line, not a second
            habit. A week planned off drops to the bottom level. */}
        {trend.vacation.map((v, i) => {
          const base = trend.segments.find((seg) => v.start >= seg.start && v.start <= seg.end) ?? trend.segments[0];
          const x1 = x(v.start);
          const x2 = Math.max(x(v.end), x1 + 2);
          return (
            <g key={v.start}>
              <line x1={x1} x2={x1} y1={y(base.perWeek)} y2={y(v.perWeek)} stroke={VACATION} strokeWidth={1} strokeDasharray="1.5 2" />
              <line x1={x2} x2={x2} y1={y(base.perWeek)} y2={y(v.perWeek)} stroke={VACATION} strokeWidth={1} strokeDasharray="1.5 2" />
              <line x1={x1} x2={x2} y1={y(v.perWeek)} y2={y(v.perWeek)} stroke={VACATION} strokeWidth={2.5} strokeLinecap="round" />
              {/* A tall invisible box over the span, since a 2.5px line is too thin to hover. */}
              <rect
                x={x1}
                y={Math.min(y(base.perWeek), y(v.perWeek)) - 4}
                width={Math.max(x2 - x1, 8)}
                height={Math.abs(y(base.perWeek) - y(v.perWeek)) + 8}
                fill="transparent"
                className="cursor-pointer"
                onPointerEnter={() => setActiveVacation(i)}
                onPointerLeave={() => setActiveVacation((cur) => (cur === i ? null : cur))}
                onClick={() => setActiveVacation((cur) => (cur === i ? null : i))}
              />
            </g>
          );
        })}

        {trend.steps.map((step) => (
          <circle
            key={step.date}
            cx={x(step.date)}
            cy={y(step.to.perWeek)}
            r={2.6}
            fill="#ffffff"
            stroke={step.direction === "up" ? UP : DOWN}
            strokeWidth={1.8}
          >
            <title>{`${step.from.label} → ${step.to.label} · ${step.date}`}</title>
          </circle>
        ))}
        <circle cx={x(trend.domainEnd)} cy={y(trend.segments[trend.segments.length - 1].perWeek)} r={2} fill="#111827" />

        {ticks.map((tick) => (
          <text key={tick.date} x={x(tick.date)} y={CHART.height - 5} textAnchor="middle" fontSize={9} fill="#9ca3af">
            {tick.label}
          </text>
        ))}
      </svg>
      </div>
      <p className="text-[11px] text-gray-400 mt-1 flex flex-wrap gap-x-3">
        {latest && (
          <span>
            <span className={latest.direction === "up" ? "text-green-600" : "text-amber-500"}>
              {latest.direction === "up" ? "↑" : "↓"}
            </span>{" "}
            {latest.from.label} → {latest.to.label} on {latestLabel}
          </span>
        )}
        {trend.vacation.length > 0 && (
          <span>
            <span className="inline-block w-3 h-[3px] rounded-full align-middle mr-1" style={{ background: VACATION }} />
            vacation target
          </span>
        )}
      </p>
    </div>
  );
}

function StatPill({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="text-center">
      <div className="text-xl font-bold text-gray-900">{value}</div>
      <div className="text-xs text-gray-400">{label}</div>
    </div>
  );
}

function GoalHistoryCard({
  goalHistory,
  onBackfill,
}: {
  goalHistory: GoalHistory;
  onBackfill: (goalId: string, period: string) => void;
}) {
  const { goal, entries, streak, reflections, targetHistory, vacationTargets } = goalHistory;
  const today = getTodayPST();
  const doneCount = entries.filter((e) => e.done).length;
  const graduatedOn = goal.graduatedAt
    ? new Date(goal.graduatedAt + "T12:00:00").toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : null;

  return (
    <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-sm">
      <div className="flex items-center gap-2 mb-4">
        <span className="text-2xl">{goal.emoji}</span>
        <div>
          <h2 className="text-lg font-semibold text-gray-900 flex items-center gap-1.5">
            {goal.name}
            {graduatedOn && (
              <span className="text-[10px] font-medium text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-1.5 py-0.5">
                🎓 {graduatedOn}
              </span>
            )}
          </h2>
          <p className="text-xs text-gray-400">{goal.targetCount}x {goal.frequency}</p>
        </div>
      </div>

      <div className="flex justify-around mb-5 py-3 bg-gray-50 rounded-xl">
        <StatPill label="check-ins" value={doneCount} />
        <div className="w-px bg-gray-200" />
        {/* Days for a daily habit, weeks for a weekly one. Spelled out because a bare "🔥 9" on a
            grid that shows three months reads as weeks even when it's days. A graduated habit's
            number was frozen at graduation, so "streak" would read as something still running. */}
        <StatPill
          label={
            goal.graduatedAt
              ? goal.frequency === "daily" ? "final run · days" : "final run · weeks"
              : goal.frequency === "daily" ? "day streak" : "week streak"
          }
          value={streak > 0 ? `🔥 ${streak}` : "—"}
        />
      </div>

      {graduatedOn && (
        <p className="text-[11px] text-gray-400 mb-2">
          The {entries.length} days up to graduation. Nothing is tracked after it.
        </p>
      )}

      <DailyGrid
        entries={entries}
        frequency={goal.frequency}
        reflections={reflections}
        // A graduated habit refuses check-ins server-side, so offering a backfill cell would
        // hand the user a tap that can only come back a 409.
        onBackfill={goal.graduatedAt ? undefined : (period) => onBackfill(goal.id, period)}
      />

      <TargetTrendChart
        changes={targetHistory ?? []}
        endDate={goal.graduatedAt ?? today}
        vacation={vacationTargets ?? []}
        current={goal}
      />
    </div>
  );
}

/**
 * Graduated habits, folded away below the tracked ones - the history-page counterpart of the home
 * screen's trophy shelf, so both places put them in the same box.
 *
 * Collapsed by default, where the shelf is open by default: the shelf is a row of emoji
 * medallions, while these are full cards, so left open they'd push the habits the user is
 * actually tracking off the screen as the shelf grows.
 */
function GraduatedSection({ histories }: { histories: GoalHistory[] }) {
  const [open, setOpen] = useState(false);

  return (
    <section className="pt-2">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-xs font-medium text-amber-700 hover:text-amber-800 transition-colors"
      >
        <span aria-hidden>🏆</span>
        <span>Graduated · {histories.length}</span>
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
        <div className="space-y-4 mt-3">
          {histories.map((gh) => (
            // No backfill handler: nothing on a graduated card is clickable anyway.
            <GoalHistoryCard key={gh.goal.id} goalHistory={gh} onBackfill={() => {}} />
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * Paused habits, grouped like the graduated ones. A paused habit still takes check-ins, so unlike
 * a graduated card these keep their backfill.
 */
function PausedSection({
  histories,
  onBackfill,
}: {
  histories: GoalHistory[];
  onBackfill: (goalId: string, period: string) => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <section className="pt-2">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-700 transition-colors"
      >
        <span aria-hidden>⏸️</span>
        <span>Paused · {histories.length}</span>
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
        <div className="space-y-4 mt-3">
          {histories.map((gh) => (
            <GoalHistoryCard key={gh.goal.id} goalHistory={gh} onBackfill={onBackfill} />
          ))}
        </div>
      )}
    </section>
  );
}

function fmtMonthDay(date: string): string {
  return new Date(date + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function weekRangeLabel(week: string): string {
  const monday = mondayOfWeekKey(week);
  return `${fmtMonthDay(monday)} – ${fmtMonthDay(addDaysToDateStr(monday, 6))}`;
}

function vacationGoalLabel(goal: Goal | undefined, targetCount: number, perWeek?: boolean): string {
  if (!goal) return `${targetCount}`;
  if (targetCount === 0) return `${goal.emoji} skip`;
  const unit = perWeek || goal.frequency === "weekly" ? "/wk" : "/day";
  return `${goal.emoji} ${targetCount}x${unit}`;
}

/**
 * Every plan a vacation was ever saved with, oldest edit first within each trip. `settings:vacation`
 * only ever holds the live window - a later edit replaces it outright, with nothing left to show
 * what a given week was actually asked for before that edit. This reads the append-only log
 * instead, so a reduced (not skipped) target doesn't vanish the moment the plan changes again.
 */
function VacationHistorySection({
  versions,
  goalsById,
}: {
  versions: VacationPlanVersion[];
  goalsById: Map<string, Goal>;
}) {
  const [open, setOpen] = useState(false);
  // Newest first, and only the latest save of any one time frame: the log keeps every save, but
  // an older plan for the same dates was replaced and is no longer what was asked.
  const seen = new Set<string>();
  const ordered = [...versions]
    .sort((a, b) => b.savedAt - a.savedAt)
    .filter((v) => {
      const key = `${v.startDate}:${v.endDate}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  return (
    <section className="pt-2">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-xs font-medium text-sky-700 hover:text-sky-800 transition-colors"
      >
        <span aria-hidden>🌴</span>
        <span>Vacation plans · {ordered.length}</span>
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
        <div className="space-y-3 mt-3">
          {ordered.map((v, i) => (
            <div key={i} className="rounded-xl border border-gray-200 bg-white p-3">
              <p className="text-xs font-semibold text-gray-700">
                {fmtMonthDay(v.startDate)} – {fmtMonthDay(v.endDate)}
              </p>
              <p className="text-[10px] text-gray-400 mb-2">
                saved {new Date(v.savedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
              </p>
              <div className="space-y-1">
                {v.plan.map((week) => (
                  <div key={week.week}>
                    <p className="text-[11px] text-gray-500">{weekRangeLabel(week.week)}</p>
                    <p className="text-xs text-gray-700 leading-relaxed">
                      {Object.entries(week.goals)
                        .map(([id, g]) => vacationGoalLabel(goalsById.get(id), g.targetCount, g.perWeek))
                        .join("  ")}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

interface BackfillTarget {
  goalId: string;
  goalName: string;
  goalEmoji: string;
  period: string;
  reflection?: string;
}

export function HistoryPage({
  userId,
  initialHistory,
}: {
  userId?: string;
  initialHistory?: GoalHistory[];
}) {
  const [history, setHistory] = useState<GoalHistory[]>(initialHistory ?? []);
  const [loading, setLoading] = useState(!initialHistory);
  const [error, setError] = useState<string | null>(null);
  const [backfillTarget, setBackfillTarget] = useState<BackfillTarget | null>(null);
  const [backfillSaving, setRetroSaving] = useState(false);
  const [backfillError, setBackfillError] = useState<string | null>(null);
  const [vacationHistory, setVacationHistory] = useState<VacationPlanVersion[]>([]);

  const q = userId ? `?user=${encodeURIComponent(userId)}` : "";

  // Secondary to the grids above, so a plain client fetch (rather than a server-rendered prop)
  // is enough - it's read occasionally, not on every page load.
  useEffect(() => {
    timedFetch(`/api/vacation${q}`)
      .then((r) => r.json())
      .then((d) => setVacationHistory(d.history ?? []))
      .catch(() => {});
  }, [q]);

  // Paused and graduated habits are grouped below the tracked ones rather than sitting wherever
  // storage order puts them, the same way the home screen lifts them out of the list.
  const tracked = history.filter((gh) => !gh.goal.graduatedAt && !gh.paused);
  const paused = history.filter((gh) => !gh.goal.graduatedAt && gh.paused);
  const graduated = history.filter((gh) => gh.goal.graduatedAt);

  const loadHistory = useCallback(() => {
    timedFetch(`/api/history${q}`)
      .then((r) => r.json())
      .then((data) => setHistory(data))
      .catch(() => setError("Couldn't load history."))
      .finally(() => {
        setLoading(false);
        logFirstData("history");
      });
  }, [q]);

  // Server-rendered data is current as of this request; re-fetching on mount would be a second
  // round trip for an identical answer. Backfills still reload through loadHistory.
  const serverRendered = useRef(!!initialHistory);
  useEffect(() => {
    if (serverRendered.current) {
      serverRendered.current = false;
      logFirstData("history (server-rendered)");
      return;
    }
    loadHistory();
  }, [loadHistory]);

  const handleBackfill = (goalId: string, period: string) => {
    const gh = history.find((h) => h.goal.id === goalId);
    if (!gh) return;
    setBackfillError(null);
    setBackfillTarget({
      goalId,
      period,
      goalName: gh.goal.name,
      goalEmoji: gh.goal.emoji,
      reflection: gh.reflections[period],
    });
  };

  const confirmBackfill = async () => {
    if (!backfillTarget) return;
    setRetroSaving(true);
    setBackfillError(null);
    try {
      const res = await timedFetch(`/api/checkins${q}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goalId: backfillTarget.goalId, date: backfillTarget.period }),
      });
      if (!res.ok) throw new Error("Backfill failed");
      setBackfillTarget(null);
      // No loading skeleton: it would unmount the groups and close the one being filled in.
      loadHistory();
    } catch {
      setBackfillError("Couldn't save that. Try again.");
    } finally {
      setRetroSaving(false);
    }
  };

  return (
    <main className="max-w-md mx-auto px-4 py-10">
      <div className="flex items-center gap-3 mb-8">
        <h1 className="text-2xl font-bold text-gray-900">History</h1>
      </div>

      {loading && (
        <div className="space-y-4">
          {[1, 2].map((i) => (
            <div key={i} className="rounded-2xl bg-white border border-gray-200 p-5 h-52 animate-pulse" />
          ))}
        </div>
      )}

      {error && (
        <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-sm">
          {error}
        </div>
      )}

      {!loading && !error && (
        <div className="space-y-4">
          {tracked.map((gh) => (
            <GoalHistoryCard key={gh.goal.id} goalHistory={gh} onBackfill={handleBackfill} />
          ))}
          {paused.length > 0 && <PausedSection histories={paused} onBackfill={handleBackfill} />}
          {graduated.length > 0 && <GraduatedSection histories={graduated} />}
          {vacationHistory.length > 0 && (
            <VacationHistorySection
              versions={vacationHistory}
              goalsById={new Map(history.map((gh) => [gh.goal.id, gh.goal]))}
            />
          )}
        </div>
      )}

      {backfillTarget && (
        <BackfillModal
          period={backfillTarget.period}
          goalName={backfillTarget.goalName}
          goalEmoji={backfillTarget.goalEmoji}
          reflection={backfillTarget.reflection}
          onConfirm={confirmBackfill}
          onCancel={() => setBackfillTarget(null)}
          saving={backfillSaving}
          error={backfillError}
        />
      )}
    </main>
  );
}
