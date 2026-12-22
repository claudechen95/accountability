/**
 * The history grid's "mark this day as completed". The tap must turn the cell green, which for a
 * habit asking several a day means more than one check-in - one tap that leaves the cell gray
 * reads as the feature not working.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import { POST } from "@/app/api/checkins/route";
import { getGoalHistories } from "@/lib/kv";
import { runWithCache } from "@/lib/request-cache";
import type { Goal } from "@/lib/types";
import { fakeRedis } from "./redis-fake";

const U = "backfilluser";
const DAY = "2026-08-20";

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-08-26T18:00:00Z"));
});
afterAll(() => vi.useRealTimers());
beforeEach(() => fakeRedis.reset());

const goal = (over: Partial<Goal>): Goal => ({
  id: "g",
  name: "G",
  emoji: "x",
  frequency: "daily",
  targetCount: 1,
  nudgeNumber: 1,
  ...over,
});

async function tap(goalId = "g", date = DAY) {
  return POST(
    new Request(`http://x/api/checkins?user=${U}`, {
      method: "POST",
      body: JSON.stringify({ goalId, date }),
    })
  );
}

async function cell(date = DAY) {
  const [h] = await runWithCache(() => getGoalHistories(U));
  return h.entries.find((e) => e.period === date)!;
}

describe("history backfill", () => {
  it("fills a daily habit with a target above 1 up to its target in one tap", async () => {
    fakeRedis.seed(`${U}:goals`, [goal({ targetCount: 6 })]);
    expect((await tap()).status).toBe(200);
    expect(await cell()).toMatchObject({ count: 6, done: true });
  });

  it("is a no-op on a day already at target, so a repeated tap can't overshoot", async () => {
    fakeRedis.seed(`${U}:goals`, [goal({ targetCount: 3 })]);
    await tap();
    await tap();
    expect(await cell()).toMatchObject({ count: 3, done: true });
  });

  it("logs a weekly habit once for the day", async () => {
    fakeRedis.seed(`${U}:goals`, [goal({ frequency: "weekly", targetCount: 3 })]);
    await tap();
    expect(await cell()).toMatchObject({ count: 1, done: true });
  });

  it("records one check-in on a vacation day, which then reads as vacation and done", async () => {
    fakeRedis.seed(`${U}:goals`, [goal({ targetCount: 3 })]);
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-18",
        endDate: "2026-08-22",
        goalIds: ["g"],
        plan: [{ week: "2026-W34", goals: { g: { targetCount: 0 } } }],
      },
    ]);
    expect(await cell()).toMatchObject({ count: 0, done: false, vacation: true });
    expect((await tap()).status).toBe(200);
    expect(await cell()).toMatchObject({ count: 1, done: true, vacation: true });
    await tap();
    expect(await cell()).toMatchObject({ count: 1 });
  });

  it("draws a single-habit pause as paused, not as a trip, and still excuses the day", async () => {
    fakeRedis.seed(`${U}:goals`, [goal({ targetCount: 3 })]);
    fakeRedis.seed(`${U}:settings:vacation`, [
      { startDate: DAY, endDate: DAY, goalIds: ["g"], pause: true },
    ]);
    expect(await cell()).toMatchObject({ count: 0, done: false, vacation: false, paused: true });
  });

  it("draws a day skipped on purpose as a plain miss, not as a pause", async () => {
    fakeRedis.seed(`${U}:goals`, [goal({ targetCount: 3 })]);
    fakeRedis.seed(`${U}:settings:vacation`, [
      { startDate: DAY, endDate: DAY, goalIds: ["g"], pause: true },
    ]);
    fakeRedis.seed(`${U}:reflection:g:${DAY}`, { text: "Skipped on purpose.", savedAt: 1 });
    expect(await cell()).toMatchObject({ done: false, vacation: false, paused: false });
  });

  it("scores the day against the target it had, not today's", async () => {
    fakeRedis.seed(`${U}:goals`, [goal({ targetCount: 6 })]);
    // Seeded newest-first, the order the fake's lists hold; production `rpush`es oldest-first.
    fakeRedis.seedListEntry(`${U}:target-history:g`, {
      date: "2026-08-25", at: 2, frequency: "daily", targetCount: 6, origin: "edited",
    });
    fakeRedis.seedListEntry(`${U}:target-history:g`, {
      date: "2026-08-01", at: 1, frequency: "daily", targetCount: 2, origin: "created",
    });
    await tap();
    expect(await cell()).toMatchObject({ count: 2, done: true });
  });

  it("adds one check-in to a day in a week planned as days this week", async () => {
    fakeRedis.seed(`${U}:goals`, [goal({ targetCount: 1 })]);
    fakeRedis.seed(`${U}:settings:vacation`, [
      {
        startDate: "2026-08-17",
        endDate: "2026-08-23",
        goalIds: [],
        plan: [{ week: "2026-W34", goals: { g: { targetCount: 4, perWeek: true } } }],
      },
    ]);
    await tap();
    await tap();
    expect(await cell("2026-08-20")).toMatchObject({ count: 1, done: true });
  });

  it("still refuses a graduated habit", async () => {
    fakeRedis.seed(`${U}:goals`, [goal({ graduatedAt: "2026-08-10", graduatedRun: 30 })]);
    expect((await tap("g", "2026-08-05")).status).toBe(409);
  });
});
