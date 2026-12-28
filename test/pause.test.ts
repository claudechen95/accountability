import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import { fakeRedis } from "./redis-fake";
import { PATCH } from "@/app/api/goals/route";
import { getNudgeCandidates, getGoalStatuses, getActiveVacation, getStreak, getGoalHistories } from "@/lib/kv";
import { getPendingNudges } from "@/lib/nudges";
import type { Goal } from "@/lib/types";

// Pausing one habit from its card: open-ended, excused like a vacation day, and kept apart from
// the trip planner's own banners.

const NOW = new Date("2026-08-26T18:00:00Z"); // Wed 26 Aug 2026, 11:00 PDT
const U = "testuser";
const gym: Goal = { id: "gym", name: "Gym", emoji: "🏋️", frequency: "daily", targetCount: 1 };

function patch(body: Record<string, unknown>) {
  return PATCH(
    new Request(`http://localhost/api/goals?user=${U}`, {
      method: "PATCH",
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
beforeEach(() => {
  fakeRedis.reset();
  fakeRedis.seed(`${U}:goals`, [gym, { ...gym, id: "read", name: "Read" }]);
});

describe("pausing a habit", () => {
  it("marks only that habit paused and stops it nudging", async () => {
    expect((await patch({ goalId: "gym", pause: "pause" })).status).toBe(200);
    const statuses = await getGoalStatuses(U);
    expect(statuses.find((g) => g.id === "gym")).toMatchObject({ paused: true, isDone: false, periodTarget: 0 });
    expect(statuses.find((g) => g.id === "read")).toMatchObject({ paused: false, periodTarget: 1 });

    const candidates = await getNudgeCandidates("2026-08-26", U);
    const pending = getPendingNudges(candidates, 3, 22 * 60).map((n) => n.id); // Wed, 22:00
    expect(pending).toContain("read");
    expect(pending).not.toContain("gym");
  });

  it("flags the habit in the history payload until it is resumed", async () => {
    const flags = async () => (await getGoalHistories(U)).filter((h) => h.paused).map((h) => h.goal.id);
    await patch({ goalId: "gym", pause: "pause" });
    expect(await flags()).toEqual(["gym"]);
    await patch({ goalId: "gym", pause: "resume" });
    expect(await flags()).toEqual([]);
  });

  it("is not a vacation trip", async () => {
    await patch({ goalId: "gym", pause: "pause" });
    expect(await getActiveVacation(U)).toBeNull();
  });

  it("leaves the streak alone for the paused days", async () => {
    for (const d of ["2026-08-22", "2026-08-23", "2026-08-24", "2026-08-25"]) {
      fakeRedis.seed(`${U}:checkin:gym:${d}`, 1);
    }
    const before = await getStreak(gym, U);
    await patch({ goalId: "gym", pause: "pause" });
    expect(await getStreak(gym, U)).toBe(before);
  });

  it("resumes, and a pause undone the same day leaves nothing behind", async () => {
    await patch({ goalId: "gym", pause: "pause" });
    await patch({ goalId: "gym", pause: "resume" });
    const statuses = await getGoalStatuses(U);
    expect(statuses.find((g) => g.id === "gym")).toMatchObject({ paused: false, periodTarget: 1 });
    expect(await fakeRedis.get(`${U}:settings:vacation`)).toEqual([]);
  });

  it("pausing twice stores one pause", async () => {
    await patch({ goalId: "gym", pause: "pause" });
    await patch({ goalId: "gym", pause: "pause" });
    expect(((await fakeRedis.get(`${U}:settings:vacation`)) as unknown[]).length).toBe(1);
  });

  it("rejects an unknown action", async () => {
    expect((await patch({ goalId: "gym", pause: "nope" })).status).toBe(400);
  });
});
