import { describe, expect, test } from "vitest";
import { progress, type Goal, type Goals } from "./model";
import {
  applyTargetChange,
  hasOverlappingTargets,
  nextPeriod,
  periodEnd,
  periodStart,
  prevPeriod,
  targetFor,
  targetVersionFor,
  upcomingTargetFor,
} from "./targets";

const baseGoal: Goal = {
  id: "walking",
  name: "Walking",
  alias: "walking",
  categoryId: "gym",
  method: "Quantity",
  unit: "steps",
};

function makeIdCounter() {
  let i = 0;
  return () => `v-${++i}`;
}

describe("calendar period boundaries", () => {
  test("cross-year week stays a single Monday–Sunday period", () => {
    expect(periodStart("2026-12-28", "weekly")).toBe("2026-12-28");
    expect(periodStart("2026-12-31", "weekly")).toBe("2026-12-28");
    expect(periodStart("2027-01-01", "weekly")).toBe("2026-12-28");
    expect(periodStart("2027-01-03", "weekly")).toBe("2026-12-28");
    expect(periodEnd("2027-01-01", "weekly")).toBe("2027-01-03");
    expect(nextPeriod("2026-12-31", "weekly")).toBe("2027-01-04");
    expect(prevPeriod("2027-01-04", "weekly")).toBe("2026-12-28");
  });

  test("monthly boundaries handle December–January rollover and leap February", () => {
    expect(periodStart("2026-12-14", "monthly")).toBe("2026-12-01");
    expect(periodEnd("2026-12-14", "monthly")).toBe("2026-12-31");
    expect(nextPeriod("2026-12-14", "monthly")).toBe("2027-01-01");
    expect(prevPeriod("2027-01-15", "monthly")).toBe("2026-12-01");

    expect(periodStart("2024-02-29", "monthly")).toBe("2024-02-01");
    expect(periodEnd("2024-02-15", "monthly")).toBe("2024-02-29");
    expect(nextPeriod("2024-02-29", "monthly")).toBe("2024-03-01");
    expect(prevPeriod("2024-03-01", "monthly")).toBe("2024-02-01");
  });
});

describe("targetFor and versioned target history", () => {
  test("legacy goals without targetHistory fall back to weekly and monthly fields", () => {
    const legacy: Goal = { ...baseGoal, weekly: 5000, monthly: 35000 };
    expect(targetFor(legacy, "weekly", "2026-12-14")).toBe(5000);
    expect(targetFor(legacy, "monthly", "2026-12-14")).toBe(35000);
    expect(targetFor(legacy, "monthly", "2026-01-01")).toBe(35000);

    const noTargets: Goal = { ...baseGoal };
    expect(targetFor(noTargets, "weekly", "2026-12-14")).toBeUndefined();
    expect(targetFor(noTargets, "monthly", "2026-12-14")).toBeUndefined();
  });

  test("recurring target starts at known period and does not invent targets before start", () => {
    const makeId = makeIdCounter();
    const goal = applyTargetChange(baseGoal, {
      period: "monthly",
      amount: 35000,
      effective: "current",
      today: "2026-12-14",
      makeId,
    });

    expect(goal.monthly).toBe(35000);
    expect(targetFor(goal, "monthly", "2026-11-30")).toBeUndefined();
    expect(targetFor(goal, "monthly", "2026-12-14")).toBe(35000);
    expect(targetFor(goal, "monthly", "2027-01-15")).toBe(35000);
    expect(hasOverlappingTargets(goal.targetHistory ?? [])).toBe(false);
  });

  test("next-period edit keeps current period intact and activates on rollover", () => {
    const makeId = makeIdCounter();
    let goal = applyTargetChange(baseGoal, {
      period: "monthly",
      amount: 35000,
      effective: "current",
      today: "2026-12-14",
      makeId,
    });
    goal = applyTargetChange(goal, {
      period: "monthly",
      amount: 42000,
      effective: "next",
      today: "2026-12-20",
      makeId,
    });

    expect(targetFor(goal, "monthly", "2026-12-20")).toBe(35000);
    expect(targetFor(goal, "monthly", "2027-01-01")).toBe(42000);
    expect(upcomingTargetFor(goal, "monthly", "2026-12-20")?.amount).toBe(42000);
    expect(hasOverlappingTargets(goal.targetHistory ?? [])).toBe(false);

    // Re-editing next month before rollover replaces the pending version cleanly
    goal = applyTargetChange(goal, {
      period: "monthly",
      amount: 45000,
      effective: "next",
      today: "2026-12-25",
      makeId,
    });
    expect(goal.targetHistory).toHaveLength(2);
    expect(targetFor(goal, "monthly", "2026-12-25")).toBe(35000);
    expect(targetFor(goal, "monthly", "2027-01-10")).toBe(45000);
    expect(hasOverlappingTargets(goal.targetHistory ?? [])).toBe(false);
  });

  test("apply to current period updates active period while keeping closed periods unchanged", () => {
    const makeId = makeIdCounter();
    let goal = applyTargetChange(baseGoal, {
      period: "monthly",
      amount: 35000,
      effective: "current",
      today: "2026-12-14",
      makeId,
    });
    // In January, apply a new target to the current period (January)
    goal = applyTargetChange(goal, {
      period: "monthly",
      amount: 50000,
      effective: "current",
      today: "2027-01-10",
      makeId,
    });

    expect(targetFor(goal, "monthly", "2026-12-14")).toBe(35000);
    expect(targetFor(goal, "monthly", "2027-01-10")).toBe(50000);
    expect(targetFor(goal, "monthly", "2027-02-10")).toBe(50000);
    expect(hasOverlappingTargets(goal.targetHistory ?? [])).toBe(false);
  });

  test("next-period edit on legacy goal preserves current period without inventing older history", () => {
    const makeId = makeIdCounter();
    const legacy: Goal = { ...baseGoal, monthly: 35000 };
    const updated = applyTargetChange(legacy, {
      period: "monthly",
      amount: 40000,
      effective: "next",
      today: "2026-12-14",
      makeId,
    });

    expect(targetFor(updated, "monthly", "2026-11-15")).toBeUndefined();
    expect(targetFor(updated, "monthly", "2026-12-14")).toBe(35000);
    expect(targetFor(updated, "monthly", "2027-01-01")).toBe(40000);
    expect(hasOverlappingTargets(updated.targetHistory ?? [])).toBe(false);
  });

  test("one-time target expires after its period and allows setting another target later", () => {
    const makeId = makeIdCounter();
    let goal = applyTargetChange(baseGoal, {
      period: "monthly",
      amount: 35000,
      oneTime: true,
      effective: "current",
      today: "2026-12-14",
      makeId,
    });

    expect(goal.monthly).toBeUndefined();
    expect(targetFor(goal, "monthly", "2026-12-14")).toBe(35000);
    expect(targetFor(goal, "monthly", "2027-01-15")).toBeUndefined();
    expect(targetVersionFor(goal, "monthly", "2026-12-14")?.to).toBe("2026-12-01");

    // In February, start a new recurring target while keeping December's history and January's gap
    goal = applyTargetChange(goal, {
      period: "monthly",
      amount: 30000,
      oneTime: false,
      effective: "current",
      today: "2027-02-05",
      makeId,
    });

    expect(goal.monthly).toBe(30000);
    expect(targetFor(goal, "monthly", "2026-12-14")).toBe(35000);
    expect(targetFor(goal, "monthly", "2027-01-15")).toBeUndefined();
    expect(targetFor(goal, "monthly", "2027-02-05")).toBe(30000);
    expect(targetFor(goal, "monthly", "2027-03-05")).toBe(30000);
    expect(hasOverlappingTargets(goal.targetHistory ?? [])).toBe(false);
  });

  test("weekly and monthly cadences remain independent on one goal", () => {
    const makeId = makeIdCounter();
    let goal = applyTargetChange(baseGoal, {
      period: "weekly",
      amount: 5000,
      effective: "current",
      today: "2026-12-14",
      makeId,
    });
    goal = applyTargetChange(goal, {
      period: "monthly",
      amount: 35000,
      effective: "current",
      today: "2026-12-14",
      makeId,
    });
    // Stop weekly for next week without touching monthly
    goal = applyTargetChange(goal, {
      period: "weekly",
      amount: undefined,
      effective: "next",
      today: "2026-12-14",
      makeId,
    });

    expect(targetFor(goal, "weekly", "2026-12-14")).toBe(5000);
    expect(targetFor(goal, "weekly", "2026-12-21")).toBeUndefined();
    expect(targetFor(goal, "monthly", "2026-12-21")).toBe(35000);
    expect(targetFor(goal, "monthly", "2027-01-05")).toBe(35000);
    expect(hasOverlappingTargets(goal.targetHistory ?? [])).toBe(false);
  });

  test("hasOverlappingTargets flags overlapping or inverted version ranges", () => {
    expect(
      hasOverlappingTargets([
        { id: "1", goalId: "g", period: "monthly", amount: 10, from: "2026-12-01" },
        { id: "2", goalId: "g", period: "monthly", amount: 20, from: "2027-01-01" },
      ]),
    ).toBe(true);
    expect(
      hasOverlappingTargets([
        { id: "1", goalId: "g", period: "monthly", amount: 10, from: "2026-12-01", to: "2026-11-01" },
      ]),
    ).toBe(true);
    expect(
      hasOverlappingTargets([
        { id: "1", goalId: "g", period: "monthly", amount: 10, from: "2026-12-01", to: "2026-12-01" },
        { id: "2", goalId: "g", period: "monthly", amount: 20, from: "2027-01-01" },
      ]),
    ).toBe(false);
  });
});

describe("progress with shared activity() and historical records", () => {
  test("includes durable historical completions and deduplicates by task ID", () => {
    const strength: Goal = {
      id: "strength",
      name: "Strength",
      alias: "strength",
      categoryId: "gym",
      method: "Completion",
      unit: "sessions",
      weekly: 3,
    };
    const data: Goals = {
      categories: [{ id: "gym", name: "Gym", alias: "gym" }],
      goals: [strength],
      entries: [],
    };
    const docs = [
      {
        id: "page-1",
        content: "",
        lastModified: 1,
        completed: {
          "t-1": { date: "2026-12-14", categoryId: "gym", goalId: "strength", title: "Squats" },
        },
      },
    ];
    const historical = [
      { id: "t-1", date: "2026-12-14", categoryId: "gym", goalId: "strength" },
      { id: "t-2", date: "2026-12-15", categoryId: "gym", goalId: "strength" },
    ];
    const now = new Date(2026, 11, 16);
    expect(progress(strength, data, docs, "weekly", now, historical)).toBe(2);
    expect(progress(strength, data, [], "weekly", now, historical)).toBe(2);
  });
});
