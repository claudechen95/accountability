import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import { fakeRedis } from "./redis-fake";
import { POST as vacationPOST } from "@/app/api/vacation/route";
import { getStreak, getNudgeCandidates, getGoalHistories, getGoalStatuses, getVacationHistory } from "@/lib/kv";
import { getPendingNudges } from "@/lib/nudges";
import type { Goal } from "@/lib/types";

// A vacation is planned week by week: every habit gets an explicit target for every week the
// trip touches, and 0 is the way to say "not this week". What these cover is the two halves of
// that - the API refusing a plan with a hole in it, and the scoring treating a planned week as
// the week the user actually signed up for rather than as an ordinary one.

const NOW = new Date("2026-08-26T18:00:00Z"); // Wed 26 Aug 2026, 11:00 PDT
const TODAY = "2026-08-26";
const U = "testuser";

function goal(over: Partial<Goal> = {}): Goal {
  return { id: "piano", name: "Piano", emoji: "🎹", frequency: "weekly", targetCount: 3, ...over };
}

function setGoals(...goals: Goal[]) {
  fakeRedis.seed(`${U}:goals`, goals);
}

/** Check the habit in on `days` consecutive days from `monday`. */
function seedDays(goalId: string, monday: string, days: number) {
  const [y, m, d] = monday.split("-").map(Number);
  for (let i = 0; i < days; i++) {
    const day = new Date(Date.UTC(y, m - 1, d + i));
    fakeRedis.seed(`${U}:checkin:${goalId}:${day.toISOString().slice(0, 10)}`, 1);
  }
}

function seedVacation(window: Record<string, unknown>) {
  fakeRedis.seed(`${U}:settings:vacation`, [window]);
}

async function post(body: Record<string, unknown>) {
  return vacationPOST(
    new Request(`http://localhost/api/vacation?user=${U}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterAll(() => vi.useRealTimers());
beforeEach(() => fakeRedis.reset());

describe("planning a vacation", () => {
  const WEEK1 = "2026-W36"; // Mon 31 Aug
  const WEEK2 = "2026-W37"; // Mon 7 Sep
  const span = { startDate: "2026-08-31", endDate: "2026-09-08" }; // spills into a second week

  it("refuses a plan that doesn't cover every week of the trip", async () => {
    setGoals(goal());

    const res = await post({ ...span, plan: [{ week: WEEK1, goals: { piano: { targetCount: 0 } } }] });

    expect(res.status).toBe(400);
    expect(await fakeRedis.get(`${U}:settings:vacation`)).toBeNull();
  });

  // The point of planning is that no habit gets a target by default - silence isn't a choice.
  it("refuses a week with a habit left undecided", async () => {
    setGoals(goal(), goal({ id: "gym", name: "Gym" }));

    const res = await post({
      ...span,
      plan: [
        { week: WEEK1, goals: { piano: { targetCount: 1 }, gym: { targetCount: 0 } } },
        { week: WEEK2, goals: { piano: { targetCount: 1 } } },
      ],
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Gym");
  });

  it("stores the plan and derives the paused habits from the zeros", async () => {
    setGoals(goal(), goal({ id: "gym", name: "Gym" }));

    const res = await post({
      ...span,
      plan: [
        { week: WEEK1, goals: { piano: { targetCount: 1 }, gym: { targetCount: 0 } } },
        { week: WEEK2, goals: { piano: { targetCount: 3 }, gym: { targetCount: 0 } } },
      ],
    });

    expect(res.status).toBe(200);
    const { window } = await res.json();
    expect(window.goalIds).toEqual(["gym"]);
    expect(window.plan).toHaveLength(2);
    expect(window.plan[0].goals.piano.targetCount).toBe(1);
  });

  it("keeps a nudge override for a planned week", async () => {
    setGoals(goal());

    const res = await post({
      startDate: "2026-08-31",
      endDate: "2026-09-06",
      plan: [
        {
          week: WEEK1,
          goals: { piano: { targetCount: 2, nudgeTime: "08:30", nudgeDays: [2, 4] } },
        },
      ],
    });

    const { window } = await res.json();
    expect(window.plan[0].goals.piano).toEqual({
      targetCount: 2,
      nudgeTime: "08:30",
      nudgeDays: [2, 4],
    });
  });
});

describe("scoring a planned vacation week", () => {
  // Weeks run Monday–Sunday: W35 is the current one (Aug 24), W34 Aug 17, W33 Aug 10, W32 Aug 3.
  const plannedWeek = (targetCount: number) => ({
    startDate: "2026-08-10",
    endDate: "2026-08-16",
    goalIds: targetCount === 0 ? ["piano"] : [],
    plan: [{ week: "2026-W33", goals: { piano: { targetCount } } }],
  });

  it("treats a week planned off as neutral - it neither counts nor breaks", async () => {
    const piano = goal();
    setGoals(piano);
    seedDays("piano", "2026-08-17", 3);
    seedDays("piano", "2026-08-03", 3);
    seedVacation(plannedWeek(0));

    expect(await getStreak(piano, U)).toBe(2);
  });

  it("scores a week the user chose to keep against the target they chose", async () => {
    const piano = goal();
    setGoals(piano);
    seedDays("piano", "2026-08-17", 3);
    seedDays("piano", "2026-08-10", 1); // the one session they planned for
    seedDays("piano", "2026-08-03", 3);
    seedVacation(plannedWeek(1));

    expect(await getStreak(piano, U)).toBe(3);
  });

  it("marks the current week done against the vacation target and leaves the stored target alone", async () => {
    setGoals(goal({ targetCount: 3 }));
    fakeRedis.seed(`${U}:checkin:piano:2026-08-24`, 1);
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-24",
        endDate: "2026-08-30",
        goalIds: [],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 1 } } }],
      },
    ]);

    const [done] = await getGoalStatuses(U);
    expect(done.periodTarget).toBe(1);
    expect(done.isDone).toBe(true);
    expect(done.completedThisPeriod).toBe(1);
    expect(done.targetCount).toBe(3);

    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-24",
        endDate: "2026-08-30",
        goalIds: [],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 2 } } }],
      },
    ]);
    const [short] = await getGoalStatuses(U);
    expect(short.periodTarget).toBe(2);
    expect(short.isDone).toBe(false);
    expect(short.targetCount).toBe(3);
  });

  it("does not call a paused vacation week complete", async () => {
    setGoals(goal({ targetCount: 3 }));
    fakeRedis.seed(`${U}:checkin:piano:2026-08-24`, 1);
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-24",
        endDate: "2026-08-30",
        goalIds: ["piano"],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 0 } } }],
      },
    ]);

    const [paused] = await getGoalStatuses(U);
    expect(paused.periodTarget).toBe(0);
    expect(paused.isDone).toBe(false);
    expect(paused.targetCount).toBe(3);
  });

  it("still breaks the streak on a kept week that missed its reduced target", async () => {
    const piano = goal();
    setGoals(piano);
    seedDays("piano", "2026-08-17", 3);
    seedDays("piano", "2026-08-10", 1);
    seedDays("piano", "2026-08-03", 3);
    seedVacation(plannedWeek(2)); // they planned two and did one

    expect(await getStreak(piano, U)).toBe(1);
  });

  it("paints a planned-off day as vacation rather than done", async () => {
    const protein = goal({ id: "protein", name: "Protein", frequency: "daily", targetCount: 1 });
    setGoals(protein);
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-10",
        endDate: "2026-08-16",
        goalIds: ["protein"],
        plan: [{ week: "2026-W33", goals: { protein: { targetCount: 0 } } }],
      },
    ]);

    const [{ entries }] = await getGoalHistories(U);
    const day = entries.find((e) => e.period === "2026-08-12")!;
    expect(day.vacation).toBe(true);
    expect(day.done).toBe(false);
  });

  // A window covers the dates it names. A daily habit is only held to the plan on those days;
  // the rest of the same week runs at its normal target and shows as an ordinary day.
  it("limits a daily habit's plan to the window's own dates", async () => {
    const protein = goal({ id: "protein", name: "Protein", frequency: "daily", targetCount: 1 });
    setGoals(protein);
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-24",
        endDate: "2026-08-25", // trip ends Tuesday, mid-week; today (Wed the 26th) is already past it
        goalIds: ["protein"],
        plan: [{ week: "2026-W35", goals: { protein: { targetCount: 0 } } }],
      },
    ]);

    const [{ entries }] = await getGoalHistories(U);
    expect(entries.find((e) => e.period === "2026-08-25")!.vacation).toBe(true);
    expect(entries.find((e) => e.period === TODAY)!.vacation).toBe(false);

    const [status] = await getGoalStatuses(U);
    expect(status.periodTarget).toBe(1);
    expect(status.vacationOverride).toBe(false);
  });

  // A weekly habit's target is one number for the week, so the plan defines that whole week's
  // target. Only the trip's own dates are shaded.
  it("scores a weekly habit's whole week at the plan but shades only the window's dates", async () => {
    setGoals(goal({ targetCount: 3 }));
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-25", // Tue to Wed of the week of Mon 24 Aug; the rest of the week is ordinary
        endDate: "2026-08-26",
        goalIds: ["piano"],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 0 } } }],
      },
    ]);

    const [{ entries }] = await getGoalHistories(U);
    const shaded = (d: string) => entries.find((e) => e.period === d)!.vacation;
    expect(shaded("2026-08-24")).toBe(false);
    expect(shaded("2026-08-25")).toBe(true);
    expect(shaded("2026-08-26")).toBe(true);

    const [status] = await getGoalStatuses(U);
    expect(status.periodTarget).toBe(0);
  });

  it("draws a kept habit's trip days as vacation without excusing them", async () => {
    setGoals(goal({ targetCount: 3 }));
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-24",
        endDate: "2026-08-26",
        goalIds: [],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 1 } } }],
      },
    ]);
    const [{ entries }] = await getGoalHistories(U);
    const day = entries.find((e) => e.period === "2026-08-25")!;
    expect(day.vacation).toBe(true);
    expect(day.done).toBe(false);
  });

  it("marks a check-in made on a vacation day as both vacation and done", async () => {
    setGoals(goal({ targetCount: 3 }));
    fakeRedis.seed(`${U}:checkin:piano:2026-08-25`, 1); // inside the window
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-25",
        endDate: "2026-08-26",
        goalIds: ["piano"],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 0 } } }],
      },
    ]);
    const [{ entries }] = await getGoalHistories(U);
    const day = entries.find((e) => e.period === "2026-08-25")!;
    expect(day.vacation).toBe(true);
    expect(day.done).toBe(true);
    expect(entries.find((e) => e.period === "2026-08-26")!.done).toBe(false);
  });

  it("shows a weekly check-in made outside the window as done, even in a week planned at 0", async () => {
    setGoals(goal({ targetCount: 3 }));
    fakeRedis.seed(`${U}:checkin:piano:2026-08-24`, 1); // Monday, before the trip
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-25",
        endDate: "2026-08-26",
        goalIds: ["piano"],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 0 } } }],
      },
    ]);

    const [{ entries }] = await getGoalHistories(U);
    const monday = entries.find((e) => e.period === "2026-08-24")!;
    expect(monday.done).toBe(true);
    expect(monday.vacation).toBe(false);
  });

  // The UI's only sign that a week's number isn't the habit's normal one. Must stay true for a
  // reduced-but-nonzero week, not just a paused one, and for the tail of a trip's last week once
  // its own endDate has passed - both cases that otherwise look identical to a real target.
  it("flags a vacation-governed period even when it's kept at a nonzero target", async () => {
    setGoals(goal({ targetCount: 3 }));
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-24",
        endDate: "2026-08-25", // ends Tuesday; today (Wed the 26th) is already past it
        goalIds: [],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 1 } } }],
      },
    ]);

    const [status] = await getGoalStatuses(U);
    expect(status.periodTarget).toBe(1);
    expect(status.vacationOverride).toBe(true);
  });

  it("does not flag an ordinary week with no vacation plan", async () => {
    setGoals(goal({ targetCount: 3 }));

    const [status] = await getGoalStatuses(U);
    expect(status.periodTarget).toBe(3);
    expect(status.vacationOverride).toBe(false);
  });
});

describe("nudges during a planned vacation week", () => {
  const DOW_WED = 3;
  const LATE = 23 * 60;

  it("drops a habit planned off that week", async () => {
    setGoals(goal({ nudgeDays: [DOW_WED] }));
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-24",
        endDate: "2026-08-30",
        goalIds: ["piano"],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 0 } } }],
      },
    ]);

    expect(await getNudgeCandidates(TODAY, U)).toEqual([]);
  });

  it("silences a kept habit for the week without excusing it", async () => {
    setGoals(goal({ nudgeDays: [DOW_WED] }));
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-24",
        endDate: "2026-08-30",
        goalIds: [],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 1, nudgeEnabled: false } } }],
      },
    ]);

    const candidates = await getNudgeCandidates(TODAY, U);
    expect(candidates).toHaveLength(1); // still tracked, still scored
    expect(getPendingNudges(candidates, DOW_WED, LATE)).toEqual([]); // just not asking
  });

  it("moves a kept habit's reminder to the week's own time", async () => {
    setGoals(goal({ nudgeDays: [DOW_WED], nudgeTime: "21:00" }));
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-24",
        endDate: "2026-08-30",
        goalIds: [],
        plan: [{ week: "2026-W35", goals: { piano: { targetCount: 1, nudgeTime: "08:30" } } }],
      },
    ]);

    const candidates = await getNudgeCandidates(TODAY, U);
    expect(candidates[0].nudgeTime).toBe("08:30");
    // 9am would be far too early for the habit's own 21:00, and is right for this week's 08:30.
    expect(getPendingNudges(candidates, DOW_WED, 9 * 60)).toHaveLength(1);
  });

  it("still pauses a habit listed by a window written before planning existed", async () => {
    setGoals(goal({ nudgeDays: [DOW_WED] }));
    seedVacation({ startDate: "2026-08-24", endDate: "2026-08-30", goalIds: ["piano"] });

    expect(await getNudgeCandidates(TODAY, U)).toEqual([]);
  });
});

describe("vacation plan history", () => {
  const WEEK1 = "2026-W36"; // Mon 31 Aug
  const span = { startDate: "2026-08-31", endDate: "2026-09-06" };

  // `settings:vacation` only ever holds the live window - the planner never prefills a habit's
  // existing choice, so re-opening it to fix one thing means re-deciding everything, and a resave
  // replaces the plan outright. Without a log, a reduced (not skipped) target chosen the first
  // time is unrecoverable the moment the plan is saved again.
  it("keeps the first save's reduced target even after a resave overwrites it with a skip", async () => {
    setGoals(goal());

    await post({ ...span, plan: [{ week: WEEK1, goals: { piano: { targetCount: 1 } } }] });
    await post({ ...span, plan: [{ week: WEEK1, goals: { piano: { targetCount: 0 } } }] });

    const [live] = (await fakeRedis.get<{ plan: { goals: Record<string, { targetCount: number }> }[] }[]>(
      `${U}:settings:vacation`
    ))!;
    expect(live.plan[0].goals.piano.targetCount).toBe(0); // the live window only knows the latest save

    const versions = await getVacationHistory(U);
    expect(versions).toHaveLength(2);
    expect(versions[0].plan[0].goals.piano.targetCount).toBe(1); // but the log still has it
    expect(versions[1].plan[0].goals.piano.targetCount).toBe(0);
  });
});

// A daily habit can be planned as "N days this week" for one week of a trip. That is the one place
// a plan changes a habit's shape, so the day walk, the card, the ladder and the reflection prompt
// each have to follow the week's shape rather than the habit's own. Weeks run Monday-Sunday: W35 is
// the current one (Aug 24, today is Wed 26th), W34 is Aug 17, W33 Aug 10.
describe("a daily habit planned as days this week", () => {
  const tb = (over: Partial<Goal> = {}): Goal =>
    goal({ id: "tb", name: "Time block", frequency: "daily", targetCount: 1, nudgeDays: [0, 1, 2, 3, 4, 5, 6], ...over });

  const perWeek = (week: string, startDate: string, endDate: string, targetCount = 4) =>
    seedVacation({
      startDate,
      endDate,
      goalIds: [],
      plan: [{ week, goals: { tb: { targetCount, perWeek: true } } }],
    });

  const day = (date: string) => fakeRedis.seed(`${U}:checkin:tb:${date}`, 1);

  describe("the day streak", () => {
    it("keeps the run through the open week and counts the days done in it", async () => {
      const g = tb();
      setGoals(g);
      seedDays("tb", "2026-08-10", 14); // Aug 10-23, an unbroken run into the plan's week
      day("2026-08-24");
      day("2026-08-25"); // Wed is still open, Thu-Sun are ahead of it
      perWeek("2026-W35", "2026-08-24", "2026-08-30");

      expect(await getStreak(g, U)).toBe(16);
    });

    it("treats the empty days of a closed week that reached its number as neutral", async () => {
      const g = tb();
      setGoals(g);
      seedDays("tb", "2026-08-10", 7);
      for (const d of ["2026-08-17", "2026-08-18", "2026-08-20", "2026-08-21"]) day(d); // 4 of 7
      seedDays("tb", "2026-08-24", 3);
      perWeek("2026-W34", "2026-08-17", "2026-08-23");

      // 3 (this week) + 4 done days in W34 + 7 in W33. Without the branch the walk stopped dead
      // at the first W34 day, because the week resolves as weekly.
      expect(await getStreak(g, U)).toBe(14);
    });

    it("ends the run at a closed week that fell short of its number", async () => {
      const g = tb();
      setGoals(g);
      seedDays("tb", "2026-08-10", 7);
      day("2026-08-17");
      day("2026-08-18"); // 2 of 4
      seedDays("tb", "2026-08-24", 3);
      perWeek("2026-W34", "2026-08-17", "2026-08-23");

      expect(await getStreak(g, U)).toBe(3);
    });
  });

  describe("the home card", () => {
    it("reports the week's shape and counts days done, leaving the habit itself daily", async () => {
      setGoals(tb());
      seedDays("tb", "2026-08-24", 3); // Mon-Wed
      perWeek("2026-W35", "2026-08-24", "2026-08-30");

      const [s] = await getGoalStatuses(U);
      expect(s).toMatchObject({
        frequency: "daily",
        targetCount: 1,
        periodFrequency: "weekly",
        periodTarget: 4,
        completedThisPeriod: 3,
        isDone: false,
        vacationOverride: true,
      });

      seedDays("tb", "2026-08-24", 4);
      expect((await getGoalStatuses(U))[0].isDone).toBe(true);
    });

    it("leaves a daily habit with no per-week plan reading daily", async () => {
      setGoals(tb({ targetCount: 2 }));
      const [s] = await getGoalStatuses(U);
      expect(s).toMatchObject({ periodFrequency: "daily", periodTarget: 2 });
    });
  });

  describe("the grid", () => {
    it("fills a day on one check-in, not the habit's per-day target", async () => {
      setGoals(tb({ targetCount: 3 }));
      day("2026-08-25");
      perWeek("2026-W35", "2026-08-24", "2026-08-30");

      const [h] = await getGoalHistories(U);
      expect(h.entries.find((e) => e.period === "2026-08-25")).toMatchObject({ count: 1, done: true });
      // The week before is untouched: still held to 3 a day.
      expect(h.entries.find((e) => e.period === "2026-08-18")).toMatchObject({ done: false });
    });
  });

  describe("nudges", () => {
    it("nudges it as a weekly habit until the week's number is reached", async () => {
      setGoals(tb());
      seedDays("tb", "2026-08-24", 2);
      perWeek("2026-W35", "2026-08-24", "2026-08-30");

      const [c] = await getNudgeCandidates(TODAY, U);
      expect(c).toMatchObject({ frequency: "weekly", targetCount: 4, completedThisPeriod: 2, todayCount: 0 });
      expect(getPendingNudges([c], 3, 23 * 60)).toHaveLength(1);

      seedDays("tb", "2026-08-24", 4);
      const [done] = await getNudgeCandidates(TODAY, U);
      expect(getPendingNudges([done], 3, 23 * 60)).toEqual([]);
    });

    it("stops nudging on a day the habit already has a check-in", async () => {
      setGoals(tb());
      seedDays("tb", "2026-08-24", 3); // includes today (Wed)
      perWeek("2026-W35", "2026-08-24", "2026-08-30");

      const [c] = await getNudgeCandidates(TODAY, U);
      expect(getPendingNudges([c], 3, 23 * 60)).toEqual([]);
    });
  });

  describe("the reflection prompt", () => {
    const seedRun = () => {
      seedDays("tb", "2026-08-10", 7);
      fakeRedis.seedListEntry(`${U}:history:tb`, { goalId: "tb", timestamp: 1, date: "2026-08-10", week: "seed" });
    };

    it("doesn't ask about an empty day of a week still running", async () => {
      setGoals(tb());
      seedRun();
      seedDays("tb", "2026-08-17", 7);
      day("2026-08-24"); // Tue 25th left empty
      expect((await getGoalStatuses(U))[0].reflection).toMatchObject({ reason: "missed-day", dates: ["2026-08-25"] });

      perWeek("2026-W35", "2026-08-24", "2026-08-30");
      expect((await getGoalStatuses(U))[0].reflection).toBeNull();
    });

    it("does ask once the week has closed short of its number", async () => {
      setGoals(tb());
      seedRun();
      day("2026-08-17");
      day("2026-08-18");
      seedDays("tb", "2026-08-24", 3);
      perWeek("2026-W34", "2026-08-17", "2026-08-23");

      expect((await getGoalStatuses(U))[0].reflection).toMatchObject({
        reason: "missed-day",
        dates: expect.arrayContaining(["2026-08-20"]),
      });
    });
  });

  describe("the plan API", () => {
    const week = { startDate: "2026-08-31", endDate: "2026-09-06" };
    const plan = (planned: Record<string, unknown>) => [{ week: "2026-W36", goals: { tb: planned } }];

    it("stores the marker for a daily habit", async () => {
      setGoals(tb());
      const res = await post({ ...week, plan: plan({ targetCount: 4, perWeek: true }) });
      expect(res.status).toBe(200);
      expect((await res.json()).window.plan[0].goals.tb).toEqual({ targetCount: 4, perWeek: true });
    });

    it("refuses more days than a week has", async () => {
      setGoals(tb());
      const res = await post({ ...week, plan: plan({ targetCount: 8, perWeek: true }) });
      expect(res.status).toBe(400);
    });

    it("drops the marker on a weekly habit, whose count is already per week", async () => {
      setGoals(goal({ id: "tb" }));
      const res = await post({ ...week, plan: plan({ targetCount: 2, perWeek: true }) });
      expect((await res.json()).window.plan[0].goals.tb).toEqual({ targetCount: 2 });
    });

    it("keeps a plain count per day when the marker is absent", async () => {
      setGoals(tb());
      const res = await post({ ...week, plan: plan({ targetCount: 4 }) });
      expect((await res.json()).window.plan[0].goals.tb).toEqual({ targetCount: 4 });
    });
  });
});

describe("vacation targets in the history payload", () => {
  it("reports what a planned week asked, and omits a week kept at the standing target", async () => {
    setGoals(goal({ id: "gym", frequency: "weekly", targetCount: 3 }), goal({ id: "piano", targetCount: 3 }));
    seedVacation({
      startDate: "2026-08-24",
      endDate: "2026-09-06",
      goalIds: ["gym"],
      plan: [
        { week: "2026-W35", goals: { gym: { targetCount: 1 }, piano: { targetCount: 3 } } },
        { week: "2026-W36", goals: { gym: { targetCount: 0 }, piano: { targetCount: 3 } } },
      ],
    });
    const histories = await getGoalHistories(U);
    const gym = histories.find((h) => h.goal.id === "gym")!;
    const piano = histories.find((h) => h.goal.id === "piano")!;
    expect(gym.vacationTargets).toEqual([
      { start: "2026-08-24", end: "2026-08-30", frequency: "weekly", targetCount: 1 },
      { start: "2026-08-31", end: "2026-09-06", frequency: "weekly", targetCount: 0 },
    ]);
    expect(piano.vacationTargets).toEqual([]);
  });

  it("shows a daily habit planned as N days this week as a weekly target", async () => {
    setGoals(goal({ id: "salad", frequency: "daily", targetCount: 1 }));
    seedVacation({
      startDate: "2026-08-24",
      endDate: "2026-08-30",
      goalIds: [],
      plan: [{ week: "2026-W35", goals: { salad: { targetCount: 4, perWeek: true } } }],
    });
    const [h] = await getGoalHistories(U);
    expect(h.vacationTargets).toEqual([
      { start: "2026-08-24", end: "2026-08-30", frequency: "weekly", targetCount: 4 },
    ]);
  });
});

describe("pauses on the target chart", () => {
  it("draws neither a skipped day nor a paused habit on the vacation line", async () => {
    setGoals(goal({ id: "piano" }), goal({ id: "gym" }));
    fakeRedis.seed(`${U}:settings:vacation`, [
      { startDate: "2026-08-23", endDate: "2026-08-23", goalIds: ["piano"], pause: true },
      { startDate: "2026-08-10", endDate: "9999-12-31", goalIds: ["gym"], pause: true },
    ]);
    const histories = await getGoalHistories(U);
    expect(histories.map((h) => h.vacationTargets)).toEqual([[], []]);
  });
});

describe("two trips in the same week", () => {
  it("reports that week once on the target chart", async () => {
    setGoals(goal({ id: "piano" }));
    const trip = (startDate: string, endDate: string) => ({
      startDate,
      endDate,
      goalIds: ["piano"],
      plan: [{ week: "2026-W34", goals: { piano: { targetCount: 0 } } }],
    });
    fakeRedis.seed(`${U}:settings:vacation`, [trip("2026-08-17", "2026-08-18"), trip("2026-08-20", "2026-08-21")]);
    const [piano] = await getGoalHistories(U);
    expect(piano.vacationTargets).toEqual([
      { start: "2026-08-17", end: "2026-08-23", frequency: "weekly", targetCount: 0 },
    ]);
  });
});
