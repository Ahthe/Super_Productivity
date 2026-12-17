import { beforeEach, describe, expect, it } from "vitest";
import { getDefaultStore } from "jotai";
import {
  buildFitnessAnalytics,
  buildMewFitnessSnapshot,
  fitnessAtom,
  logBodyWeightEntry,
  logCalorieEntry,
  logWorkoutEntry,
  setCalorieTarget,
} from "./model";
import { DEFAULT_FITNESS_DATA, SUPERLOG_PALETTE } from "./types";

function installMemoryStorage(): void {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
}

describe("Gym Weight & Calorie Tracker model & Superlog analytics", () => {
  const store = getDefaultStore();

  beforeEach(() => {
    installMemoryStorage();
    store.set(fitnessAtom, { ...DEFAULT_FITNESS_DATA });
  });

  it("logs workouts, calories, and body weight with 1-tap undo", () => {
    const w = logWorkoutEntry({
      exercise: "bench press",
      weightLbs: 185,
      sets: 3,
      reps: 8,
      date: "2026-12-17",
    });
    expect(w.entry.exercise).toBe("Bench Press");
    expect(w.entry.weightLbs).toBe(185);
    expect(store.get(fitnessAtom).workouts).toHaveLength(1);

    const c = logCalorieEntry({
      calories: 1800,
      label: "Daily meals",
      date: "2026-12-17",
    });
    expect(c.entry.calories).toBe(1800);
    expect(store.get(fitnessAtom).calories).toHaveLength(1);

    const bw = logBodyWeightEntry({ weightLbs: 176.5, date: "2026-12-17" });
    expect(bw.entry.weightLbs).toBe(176.5);
    expect(store.get(fitnessAtom).bodyWeights).toHaveLength(1);

    // Undo each cleanly
    expect(w.undo()).toBe(true);
    expect(c.undo()).toBe(true);
    expect(bw.undo()).toBe(true);
    expect(store.get(fitnessAtom).workouts).toHaveLength(0);
    expect(store.get(fitnessAtom).calories).toHaveLength(0);
    expect(store.get(fitnessAtom).bodyWeights).toHaveLength(0);
  });

  it("computes weight progression deltas, calorie averages, and Superlog stacked buckets", () => {
    setCalorieTarget(2100);
    logWorkoutEntry({ exercise: "Bench Press", weightLbs: 165, sets: 3, reps: 8, date: "2026-12-10" });
    logWorkoutEntry({ exercise: "Bench Press", weightLbs: 185, sets: 3, reps: 8, date: "2026-12-17" });
    logWorkoutEntry({ exercise: "Squat", weightLbs: 225, sets: 4, reps: 5, date: "2026-12-17" });
    logCalorieEntry({ calories: 1800, label: "Lunch & Dinner", date: "2026-12-17" });
    logCalorieEntry({ calories: 2000, label: "All day", date: "2026-12-16" });
    logBodyWeightEntry({ weightLbs: 178, date: "2026-12-10" });
    logBodyWeightEntry({ weightLbs: 176, date: "2026-12-17" });

    const data = store.get(fitnessAtom);
    const analytics = buildFitnessAnalytics(data, "2026-12-17", 14, "combined");

    expect(analytics.todayCalories).toBe(1800);
    expect(analytics.calorieTarget).toBe(2100);
    expect(analytics.avg7dCalories).toBe(1900);
    expect(analytics.workoutsThisWeek).toBe(1);
    expect(analytics.latestBodyWeightLbs).toBe(176);
    expect(analytics.bodyWeightDeltaLbs).toBe(-2);

    const bench = analytics.lifts.find((l) => l.exercise === "Bench Press");
    expect(bench).toBeDefined();
    expect(bench?.latestLbs).toBe(185);
    expect(bench?.deltaLbs).toBe(20);
    expect(bench?.color).toBe(SUPERLOG_PALETTE[0]);

    const todayBucket = analytics.buckets[analytics.buckets.length - 1];
    expect(todayBucket.date).toBe("2026-12-17");
    expect(todayBucket.totalCalories).toBe(1800);
    expect(todayBucket.topLiftLbs).toBe(225);
    // 2 lift bands + 1 gold calorie band stacked in the single Superlog column
    expect(todayBucket.segments).toHaveLength(3);
    expect(todayBucket.segments[2].color).toBe(SUPERLOG_PALETTE[5]);

    const snapshot = buildMewFitnessSnapshot(data, "2026-12-17");
    expect(snapshot?.todayCalories).toBe(1800);
    expect(snapshot?.topLifts[0]?.exercise).toBe("Squat");
    const benchSnap = snapshot?.topLifts.find((l) => l.exercise === "Bench Press");
    expect(benchSnap?.deltaLbs).toBe(20);
  });
});
