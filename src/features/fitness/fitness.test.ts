import { beforeEach, describe, expect, it } from "vitest";
import { getDefaultStore } from "jotai";
import {
  buildFitnessAnalytics,
  buildMewFitnessSnapshot,
  FITNESS_STORAGE_KEY,
  fitnessAtom,
  logBodyWeightEntry,
  logCalorieEntry,
  logWorkoutEntry,
  mergeFitnessData,
  removeBodyWeightEntry,
  removeWorkoutEntry,
  restoreFitnessTrashItem,
  setCalorieTarget,
} from "./model";
import { validateBackup } from "../sync/backup";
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

  it("merges concurrent cross-device fitness logs, honors deletion tombstones, and restores soft-deleted items", () => {
    const devA = mergeFitnessData(DEFAULT_FITNESS_DATA, {
      ...DEFAULT_FITNESS_DATA,
      calorieTarget: 2200,
      targetsUpdatedAt: 1000,
      workouts: [
        { id: "w-1", date: "2026-12-17", exercise: "Bench Press", weightLbs: 185, sets: 3, reps: 8, createdAt: 100 },
      ],
      bodyWeights: [{ id: "bw-1", date: "2026-12-17", weightLbs: 175.4, createdAt: 100 }],
    });

    const devB = {
      ...DEFAULT_FITNESS_DATA,
      calorieTarget: 1950,
      targetsUpdatedAt: 2000,
      workouts: [
        { id: "w-2", date: "2026-12-17", exercise: "Squat", weightLbs: 225, sets: 4, reps: 5, createdAt: 200 },
      ],
      calories: [{ id: "c-1", date: "2026-12-17", calories: 1800, proteinG: 150, createdAt: 200 }],
      deletedIds: { "bw-1": 300 },
    };

    const merged = mergeFitnessData(devA, devB);
    expect(merged.workouts.map((w) => w.id)).toEqual(["w-1", "w-2"]);
    expect(merged.calories.map((c) => c.id)).toEqual(["c-1"]);
    // bw-1 was deleted on devB at ts 300 > createdAt 100 -> stays deleted!
    expect(merged.bodyWeights).toHaveLength(0);
    expect(merged.calorieTarget).toBe(1950);

    // Local soft-delete + 1-tap restore propagates cleanly across future merges
    const logged = logBodyWeightEntry({ weightLbs: 176.2, date: "2026-12-17" });
    const wLogged = logWorkoutEntry({ exercise: "Deadlift", weightLbs: 315, sets: 3, reps: 5, date: "2026-12-17" });
    removeBodyWeightEntry(logged.entry.id);
    removeWorkoutEntry(wLogged.entry.id);
    expect(store.get(fitnessAtom).bodyWeights).toHaveLength(0);
    expect(store.get(fitnessAtom).trashed).toHaveLength(2);
    expect(store.get(fitnessAtom).deletedIds?.[logged.entry.id]).toBeTypeOf("number");

    // Restoring bumps createdAt above deletedAt so even merging against the deleted remote snapshot keeps it alive!
    const snapshotWhileDeleted = store.get(fitnessAtom);
    expect(restoreFitnessTrashItem(logged.entry.id)).toBe(true);
    expect(store.get(fitnessAtom).bodyWeights).toHaveLength(1);
    const afterReconcile = mergeFitnessData(store.get(fitnessAtom), snapshotWhileDeleted);
    expect(afterReconcile.bodyWeights.map((b) => b.id)).toEqual([logged.entry.id]);
  });

  it("validates backups both with and without Superlog fitness data", () => {
    const baseBackup = {
      format: "super-productivity",
      version: 1,
      created: "2026-12-17T10:00:00.000Z",
      zone: "UTC",
      pages: [{ id: "p1", content: "", lastModified: 1 }],
      blocks: [],
      fields: {},
    };
    expect(validateBackup(baseBackup).fitnessRecords).toBe(0);

    const withFitness = {
      ...baseBackup,
      fields: {
        [FITNESS_STORAGE_KEY]: JSON.stringify({
          ...DEFAULT_FITNESS_DATA,
          bodyWeights: [{ id: "bw-1", date: "2026-12-17", weightLbs: 174, createdAt: 100 }],
        }),
      },
    };
    expect(validateBackup(withFitness).fitnessRecords).toBe(1);
  });
});

it("converges for same-millisecond logs and targets, and preserves an explicitly cleared goal", () => {
  const make = (id: string, target: number) => ({
    ...DEFAULT_FITNESS_DATA,
    targetsUpdatedAt: 5,
    calorieTarget: target,
    bodyWeightGoalLbs: 165,
    calories: [{ id, date: "2026-12-16", createdAt: 2, calories: 200 }],
  });
  const a = make("a", 2100),
    b = make("b", 2200);
  expect(mergeFitnessData(a, b)).toEqual(mergeFitnessData(b, a));
  expect(mergeFitnessData(a, { ...b, targetsUpdatedAt: 6, bodyWeightGoalLbs: null }).bodyWeightGoalLbs).toBeNull();
});
