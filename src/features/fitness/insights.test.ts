import { expect, it } from "vitest";
import { weeklyStats, weightNumber, inPounds, goalValue } from "./insights";
import type { Goal } from "../goals/model";
it("uses local Monday, latest daily weigh-ins, real lifts, and compatible goals", () => {
  const day = "2026-12-17";
  const stats = weeklyStats(
    {
      calorieTarget: 0,
      bodyWeightGoalLbs: null,
      workouts: ["2026-12-13", "2026-12-14", day, "2026-12-18"].map((date, i) => ({
        date,
        id: String(i),
        exercise: i ? "Squat" : "squat",
        weightLbs: [200, 110, 120, 210][i],
        sets: 2,
        reps: 4,
        createdAt: i,
      })),
      bodyWeights: ["2026-12-05", "2026-12-13", day, day].map((date, i) => ({
        date,
        id: String(i),
        weightLbs: [154, 150, 144, 148][i],
        createdAt: i,
      })),
      calories: [{ date: day, id: "c", createdAt: 1, calories: 100, proteinG: 20 }],
    },
    day,
  );
  expect(stats).toMatchObject({ mean: 149, previous: 154, volume: 1840, sets: 2, reps: 8, records: [{ weight: 200 }] });
  const goal = { method: "Quantity", name: "Protein", unit: "g" } as Goal;
  expect(goalValue(goal, stats)).toBe(20);
  expect(goalValue({ ...goal, unit: "steps" }, stats)).toBeNull();
  expect(weightNumber(inPounds(60, "kg"), "kg")).toBe(60);
});
