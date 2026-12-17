import { atom, getDefaultStore } from "jotai";
import { dateKey } from "../pages/navigation";
import { scoped } from "../sync/scope";
import {
  type BodyWeightLog,
  type CalorieLog,
  DEFAULT_FITNESS_DATA,
  type FitnessAnalytics,
  type FitnessData,
  type FitnessTrashItem,
  type LiftProgressionSummary,
  SUPERLOG_PALETTE,
  type SuperlogDayBucket,
  type SuperlogSegment,
  type WorkoutLog,
} from "./types";

export const FITNESS_STORAGE_KEY = "sp:fitness:v1";
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TRASH_ITEMS = 30;
const MAX_TOMBSTONES = 500;

function storageKey(scopeId?: string): string {
  return scoped(FITNESS_STORAGE_KEY, scopeId);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n * 10) / 10));
}

function sanitizeExerciseName(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, " ").slice(0, 64);
  if (!cleaned) return "Workout";
  return cleaned
    .split(" ")
    .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

function normalizeDate(raw?: string | null, fallback = dateKey(new Date())): string {
  if (typeof raw === "string" && ISO_DATE_RE.test(raw.trim())) return raw.trim();
  return fallback;
}

function normalizeWorkout(w: WorkoutLog): WorkoutLog {
  return {
    id: w.id,
    date: normalizeDate(w.date),
    exercise: sanitizeExerciseName(String(w.exercise ?? "Workout")),
    weightLbs: clampNumber(w.weightLbs, 0, 2000, 0),
    sets: Math.round(clampNumber(w.sets, 1, 50, 1)),
    reps: Math.round(clampNumber(w.reps, 1, 500, 1)),
    ...(typeof w.notes === "string" && w.notes.trim() ? { notes: w.notes.trim().slice(0, 120) } : {}),
    createdAt: typeof w.createdAt === "number" && Number.isFinite(w.createdAt) ? w.createdAt : Date.now(),
  };
}

function normalizeCalorie(c: CalorieLog): CalorieLog {
  return {
    id: c.id,
    date: normalizeDate(c.date),
    calories: Math.round(clampNumber(c.calories, 1, 15000, 1)),
    ...(typeof c.proteinG === "number" && Number.isFinite(c.proteinG) && c.proteinG > 0
      ? { proteinG: Math.round(clampNumber(c.proteinG, 1, 600, 0)) }
      : {}),
    ...(typeof c.label === "string" && c.label.trim() ? { label: c.label.trim().slice(0, 80) } : {}),
    createdAt: typeof c.createdAt === "number" && Number.isFinite(c.createdAt) ? c.createdAt : Date.now(),
  };
}

function normalizeBodyWeight(b: BodyWeightLog): BodyWeightLog {
  return {
    id: b.id,
    date: normalizeDate(b.date),
    weightLbs: clampNumber(b.weightLbs, 40, 800, 150),
    createdAt: typeof b.createdAt === "number" && Number.isFinite(b.createdAt) ? b.createdAt : Date.now(),
  };
}

function pruneTombstones(raw?: Record<string, number>): Record<string, number> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const entries = Object.entries(raw)
    .filter(([id, ts]) => typeof id === "string" && id.length > 0 && typeof ts === "number" && Number.isFinite(ts))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_TOMBSTONES);
  if (!entries.length) return undefined;
  return Object.fromEntries(entries);
}

export function normalizeFitnessData(raw: unknown): FitnessData {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_FITNESS_DATA };
  const obj = raw as Partial<FitnessData>;
  const workouts: WorkoutLog[] = Array.isArray(obj.workouts)
    ? obj.workouts
        .filter((w): w is WorkoutLog => Boolean(w && typeof w === "object" && typeof w.id === "string"))
        .map(normalizeWorkout)
        .slice(-500)
    : [];

  const calories: CalorieLog[] = Array.isArray(obj.calories)
    ? obj.calories
        .filter((c): c is CalorieLog => Boolean(c && typeof c === "object" && typeof c.id === "string"))
        .map(normalizeCalorie)
        .slice(-500)
    : [];

  const bodyWeights: BodyWeightLog[] = Array.isArray(obj.bodyWeights)
    ? obj.bodyWeights
        .filter((b): b is BodyWeightLog => Boolean(b && typeof b === "object" && typeof b.id === "string"))
        .map(normalizeBodyWeight)
        .slice(-365)
    : [];

  const deletedIds = pruneTombstones(obj.deletedIds);

  const trashed: FitnessTrashItem[] = Array.isArray(obj.trashed)
    ? obj.trashed
        .filter((t): t is FitnessTrashItem =>
          Boolean(
            t &&
              typeof t === "object" &&
              (t.kind === "workout" || t.kind === "calories" || t.kind === "bodyweight") &&
              t.item &&
              typeof t.item === "object" &&
              typeof t.item.id === "string",
          ),
        )
        .map((t): FitnessTrashItem => {
          const deletedAt = typeof t.deletedAt === "number" && Number.isFinite(t.deletedAt) ? t.deletedAt : Date.now();
          if (t.kind === "workout") return { kind: "workout", deletedAt, item: normalizeWorkout(t.item) };
          if (t.kind === "calories") return { kind: "calories", deletedAt, item: normalizeCalorie(t.item) };
          return { kind: "bodyweight", deletedAt, item: normalizeBodyWeight(t.item) };
        })
        .sort((a, b) => b.deletedAt - a.deletedAt || a.item.id.localeCompare(b.item.id))
        .slice(0, MAX_TRASH_ITEMS)
    : [];

  const targetsUpdatedAt =
    typeof obj.targetsUpdatedAt === "number" && Number.isFinite(obj.targetsUpdatedAt)
      ? obj.targetsUpdatedAt
      : undefined;

  return {
    calorieTarget: Math.round(clampNumber(obj.calorieTarget, 800, 8000, DEFAULT_FITNESS_DATA.calorieTarget)),
    bodyWeightGoalLbs:
      typeof obj.bodyWeightGoalLbs === "number" && Number.isFinite(obj.bodyWeightGoalLbs)
        ? clampNumber(obj.bodyWeightGoalLbs, 40, 800, 165)
        : null,
    ...(targetsUpdatedAt !== undefined ? { targetsUpdatedAt } : {}),
    workouts,
    calories,
    bodyWeights,
    ...(deletedIds ? { deletedIds } : {}),
    ...(trashed.length ? { trashed } : {}),
  };
}

export function countFitnessRecords(data: FitnessData): number {
  return data.workouts.length + data.calories.length + data.bodyWeights.length;
}

export function hasFitnessRecords(data: FitnessData): boolean {
  return (
    countFitnessRecords(data) > 0 ||
    (data.trashed?.length ?? 0) > 0 ||
    data.calorieTarget !== DEFAULT_FITNESS_DATA.calorieTarget ||
    data.bodyWeightGoalLbs !== null
  );
}

/**
 * Conflict-free CRDT merge for cross-device Superlog Fitness synchronization.
 * - Unions workouts, calories, and body weights by permanent ID.
 * - Respects tombstones (`deletedIds`) so deletions on one device never resurrect on another,
 *   while allowing explicit restores (which advance `createdAt > deletedAt`) to propagate cleanly.
 * - Preserves soft-deleted recovery trash across devices.
 * - Picks the newer calorie / body-weight target by `targetsUpdatedAt`.
 */
export function mergeFitnessData(localRaw: FitnessData, remoteRaw: FitnessData): FitnessData {
  const local = normalizeFitnessData(localRaw);
  const remote = normalizeFitnessData(remoteRaw);

  const mergedDeleted: Record<string, number> = { ...(remote.deletedIds ?? {}) };
  for (const [id, ts] of Object.entries(local.deletedIds ?? {})) {
    mergedDeleted[id] = Math.max(mergedDeleted[id] ?? 0, ts);
  }

  const mergeById = <T extends { id: string; createdAt: number }>(a: T[], b: T[]): T[] => {
    const byId = new Map<string, T>();
    for (const item of [...b, ...a]) {
      const existing = byId.get(item.id);
      if (!existing || item.createdAt >= existing.createdAt) {
        byId.set(item.id, item);
      }
    }
    const live: T[] = [];
    for (const item of byId.values()) {
      const deletedAt = mergedDeleted[item.id];
      if (deletedAt !== undefined && deletedAt >= item.createdAt) continue;
      live.push(item);
    }
    return live.sort((x, y) => x.createdAt - y.createdAt || x.id.localeCompare(y.id));
  };

  const workouts = mergeById(local.workouts, remote.workouts).slice(-500);
  const calories = mergeById(local.calories, remote.calories).slice(-500);
  const bodyWeights = mergeById(local.bodyWeights, remote.bodyWeights).slice(-365);

  const liveIds = new Set<string>([
    ...workouts.map((w) => w.id),
    ...calories.map((c) => c.id),
    ...bodyWeights.map((b) => b.id),
  ]);

  const trashById = new Map<string, FitnessTrashItem>();
  for (const t of [...(remote.trashed ?? []), ...(local.trashed ?? [])]) {
    if (liveIds.has(t.item.id)) continue;
    const existing = trashById.get(t.item.id);
    if (!existing || t.deletedAt >= existing.deletedAt) {
      trashById.set(t.item.id, t);
    }
  }
  const trashed = [...trashById.values()]
    .sort((a, b) => b.deletedAt - a.deletedAt || a.item.id.localeCompare(b.item.id))
    .slice(0, MAX_TRASH_ITEMS);

  const localTs = local.targetsUpdatedAt ?? 0;
  const remoteTs = remote.targetsUpdatedAt ?? 0;
  // Equal timestamps must converge regardless of which device initiated sync.
  const rank = (d: FitnessData) =>
    [Number(d.calorieTarget !== DEFAULT_FITNESS_DATA.calorieTarget), d.calorieTarget, d.bodyWeightGoalLbs ?? 0].join(
      "|",
    );
  const winner = localTs > remoteTs || (localTs === remoteTs && rank(local) > rank(remote)) ? local : remote;
  const { calorieTarget, bodyWeightGoalLbs } = winner;
  const targetsUpdatedAt = Math.max(localTs, remoteTs) || undefined;
  const deletedIds = pruneTombstones(mergedDeleted);

  return {
    calorieTarget,
    bodyWeightGoalLbs,
    ...(targetsUpdatedAt !== undefined ? { targetsUpdatedAt } : {}),
    workouts,
    calories,
    bodyWeights,
    ...(deletedIds ? { deletedIds } : {}),
    ...(trashed.length ? { trashed } : {}),
  };
}

export function readFitnessData(scopeId?: string): FitnessData {
  if (typeof localStorage === "undefined") return { ...DEFAULT_FITNESS_DATA };
  try {
    const raw = localStorage.getItem(storageKey(scopeId));
    if (!raw) return { ...DEFAULT_FITNESS_DATA };
    return normalizeFitnessData(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_FITNESS_DATA };
  }
}

export function writeFitnessData(data: FitnessData, scopeId?: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(storageKey(scopeId), JSON.stringify(data));
  } catch {
    // Ignore storage quota errors
  }
}

const baseFitnessAtom = atom<FitnessData>(readFitnessData());

export const fitnessAtom = atom(
  (get) => get(baseFitnessAtom),
  (_get, set, next: FitnessData | ((prev: FitnessData) => FitnessData)) => {
    const prev = _get(baseFitnessAtom);
    const resolved = normalizeFitnessData(typeof next === "function" ? next(prev) : next);
    set(baseFitnessAtom, resolved);
    writeFitnessData(resolved);
  },
);

const store = getDefaultStore();

export function logWorkoutEntry(input: {
  exercise: string;
  weightLbs: number;
  sets?: number;
  reps?: number;
  date?: string | null;
  notes?: string;
}): { entry: WorkoutLog; undo: () => boolean } {
  const entry: WorkoutLog = {
    id: crypto.randomUUID(),
    date: normalizeDate(input.date),
    exercise: sanitizeExerciseName(input.exercise),
    weightLbs: clampNumber(input.weightLbs, 0, 2000, 0),
    sets: Math.round(clampNumber(input.sets ?? 3, 1, 50, 3)),
    reps: Math.round(clampNumber(input.reps ?? 8, 1, 500, 8)),
    ...(input.notes?.trim() ? { notes: input.notes.trim().slice(0, 120) } : {}),
    createdAt: Date.now(),
  };
  store.set(fitnessAtom, (prev) => ({
    ...prev,
    workouts: [...prev.workouts, entry],
  }));
  return {
    entry,
    undo: () => removeWorkoutEntry(entry.id),
  };
}

export function removeWorkoutEntry(id: string): boolean {
  const prev = store.get(fitnessAtom);
  const found = prev.workouts.find((w) => w.id === id);
  if (!found) return false;
  const deletedAt = Math.max(Date.now(), found.createdAt + 1);
  store.set(fitnessAtom, {
    ...prev,
    workouts: prev.workouts.filter((w) => w.id !== id),
    deletedIds: { ...(prev.deletedIds ?? {}), [id]: deletedAt },
    trashed: [
      { kind: "workout" as const, deletedAt, item: found },
      ...(prev.trashed ?? []).filter((t) => t.item.id !== id),
    ].slice(0, MAX_TRASH_ITEMS),
  });
  return true;
}

export function logCalorieEntry(input: { calories: number; proteinG?: number; label?: string; date?: string | null }): {
  entry: CalorieLog;
  undo: () => boolean;
} {
  const entry: CalorieLog = {
    id: crypto.randomUUID(),
    date: normalizeDate(input.date),
    calories: Math.round(clampNumber(input.calories, 1, 15000, 100)),
    ...(typeof input.proteinG === "number" && Number.isFinite(input.proteinG) && input.proteinG > 0
      ? { proteinG: Math.round(clampNumber(input.proteinG, 1, 600, 0)) }
      : {}),
    ...(input.label?.trim() ? { label: input.label.trim().slice(0, 80) } : {}),
    createdAt: Date.now(),
  };
  store.set(fitnessAtom, (prev) => ({
    ...prev,
    calories: [...prev.calories, entry],
  }));
  return {
    entry,
    undo: () => removeCalorieEntry(entry.id),
  };
}

export function removeCalorieEntry(id: string): boolean {
  const prev = store.get(fitnessAtom);
  const found = prev.calories.find((c) => c.id === id);
  if (!found) return false;
  const deletedAt = Math.max(Date.now(), found.createdAt + 1);
  store.set(fitnessAtom, {
    ...prev,
    calories: prev.calories.filter((c) => c.id !== id),
    deletedIds: { ...(prev.deletedIds ?? {}), [id]: deletedAt },
    trashed: [
      { kind: "calories" as const, deletedAt, item: found },
      ...(prev.trashed ?? []).filter((t) => t.item.id !== id),
    ].slice(0, MAX_TRASH_ITEMS),
  });
  return true;
}

export function logBodyWeightEntry(input: { weightLbs: number; date?: string | null }): {
  entry: BodyWeightLog;
  undo: () => boolean;
} {
  const entry: BodyWeightLog = {
    id: crypto.randomUUID(),
    date: normalizeDate(input.date),
    weightLbs: clampNumber(input.weightLbs, 40, 800, 165),
    createdAt: Date.now(),
  };
  store.set(fitnessAtom, (prev) => ({
    ...prev,
    bodyWeights: [...prev.bodyWeights, entry],
  }));
  return {
    entry,
    undo: () => removeBodyWeightEntry(entry.id),
  };
}

export function removeBodyWeightEntry(id: string): boolean {
  const prev = store.get(fitnessAtom);
  const found = prev.bodyWeights.find((b) => b.id === id);
  if (!found) return false;
  const deletedAt = Math.max(Date.now(), found.createdAt + 1);
  store.set(fitnessAtom, {
    ...prev,
    bodyWeights: prev.bodyWeights.filter((b) => b.id !== id),
    deletedIds: { ...(prev.deletedIds ?? {}), [id]: deletedAt },
    trashed: [
      { kind: "bodyweight" as const, deletedAt, item: found },
      ...(prev.trashed ?? []).filter((t) => t.item.id !== id),
    ].slice(0, MAX_TRASH_ITEMS),
  });
  return true;
}

/**
 * Restores a soft-deleted workout, calorie log, or body weight record.
 * Advances `createdAt` past `deletedAt` so the restoration wins cleanly across synced devices.
 */
export function restoreFitnessTrashItem(id: string): boolean {
  const prev = store.get(fitnessAtom);
  const trashEntry = (prev.trashed ?? []).find((t) => t.item.id === id);
  if (!trashEntry) return false;
  const restoredAt = Math.max(Date.now(), trashEntry.deletedAt + 1, (prev.deletedIds?.[id] ?? 0) + 1);
  const nextDeleted = { ...(prev.deletedIds ?? {}) };
  delete nextDeleted[id];
  const nextTrashed = (prev.trashed ?? []).filter((t) => t.item.id !== id);

  if (trashEntry.kind === "workout") {
    store.set(fitnessAtom, {
      ...prev,
      workouts: [...prev.workouts.filter((w) => w.id !== id), { ...trashEntry.item, createdAt: restoredAt }],
      deletedIds: nextDeleted,
      trashed: nextTrashed,
    });
    return true;
  }
  if (trashEntry.kind === "calories") {
    store.set(fitnessAtom, {
      ...prev,
      calories: [...prev.calories.filter((c) => c.id !== id), { ...trashEntry.item, createdAt: restoredAt }],
      deletedIds: nextDeleted,
      trashed: nextTrashed,
    });
    return true;
  }
  store.set(fitnessAtom, {
    ...prev,
    bodyWeights: [...prev.bodyWeights.filter((b) => b.id !== id), { ...trashEntry.item, createdAt: restoredAt }],
    deletedIds: nextDeleted,
    trashed: nextTrashed,
  });
  return true;
}

export function setCalorieTarget(target: number): void {
  store.set(fitnessAtom, (prev) => ({
    ...prev,
    calorieTarget: Math.round(clampNumber(target, 800, 8000, prev.calorieTarget)),
    targetsUpdatedAt: Date.now(),
  }));
}

export function shiftIsoDate(iso: string, deltaDays: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, (m || 1) - 1, (d || 1) + deltaDays);
  return dateKey(dt);
}

function formatShortDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function buildFitnessAnalytics(
  data: FitnessData,
  today = dateKey(new Date()),
  days = 18,
  mode: "combined" | "lifts" | "calories" = "combined",
): FitnessAnalytics {
  const safeDays = Math.max(7, Math.min(30, days));
  const dates: string[] = [];
  for (let i = safeDays - 1; i >= 0; i--) {
    dates.push(shiftIsoDate(today, -i));
  }

  const freq = new Map<string, number>();
  for (const w of data.workouts) {
    const key = w.exercise.toLowerCase();
    freq.set(key, (freq.get(key) ?? 0) + 1);
  }
  const rankedExercises = Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k]) => k);

  const colorForExercise = (name: string): string => {
    const idx = rankedExercises.indexOf(name.toLowerCase());
    if (idx >= 0 && idx < 5) return SUPERLOG_PALETTE[idx];
    return SUPERLOG_PALETTE[4];
  };

  const byExercise = new Map<string, WorkoutLog[]>();
  for (const w of data.workouts) {
    const key = w.exercise.toLowerCase();
    const list = byExercise.get(key) ?? [];
    list.push(w);
    byExercise.set(key, list);
  }

  const lifts: LiftProgressionSummary[] = Array.from(byExercise.values())
    .map((entries) => {
      const sorted = [...entries].sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
      const first = sorted[0];
      const latest = sorted[sorted.length - 1];
      let bestLbs = 0;
      for (const e of sorted) if (e.weightLbs > bestLbs) bestLbs = e.weightLbs;
      return {
        exercise: latest.exercise,
        color: colorForExercise(latest.exercise),
        latestLbs: latest.weightLbs,
        bestLbs,
        firstLbs: first.weightLbs,
        deltaLbs: Math.round((latest.weightLbs - first.weightLbs) * 10) / 10,
        sessions: sorted.length,
        lastDate: latest.date,
      };
    })
    .sort((a, b) => b.lastDate.localeCompare(a.lastDate) || b.bestLbs - a.bestLbs);

  const buckets: SuperlogDayBucket[] = dates.map((day) => {
    const dayWorkouts = data.workouts.filter((w) => w.date === day);
    const dayCalories = data.calories.filter((c) => c.date === day);
    const dayBodyWeights = data.bodyWeights.filter((b) => b.date === day).sort((a, b) => b.createdAt - a.createdAt);

    const totalCalories = dayCalories.reduce((sum, c) => sum + c.calories, 0);
    const totalVolumeLbs = dayWorkouts.reduce((sum, w) => sum + Math.round(w.weightLbs * w.sets * w.reps), 0);

    let topLift: WorkoutLog | null = null;
    for (const w of dayWorkouts) {
      if (!topLift || w.weightLbs > topLift.weightLbs) topLift = w;
    }

    const liftMap = new Map<string, { label: string; weightLbs: number; volume: number; setsReps: string }>();
    for (const w of dayWorkouts) {
      const key = w.exercise.toLowerCase();
      const existing = liftMap.get(key);
      const vol = Math.round(w.weightLbs * w.sets * w.reps);
      if (!existing) {
        liftMap.set(key, {
          label: w.exercise,
          weightLbs: w.weightLbs,
          volume: vol,
          setsReps: `${w.sets}×${w.reps}`,
        });
      } else {
        existing.weightLbs = Math.max(existing.weightLbs, w.weightLbs);
        existing.volume += vol;
      }
    }

    const segments: SuperlogSegment[] = [];
    if (mode === "combined" || mode === "lifts") {
      for (const [key, info] of liftMap.entries()) {
        const normalized = Math.max(25, info.weightLbs);
        segments.push({
          key: `lift:${key}`,
          label: info.label,
          color: colorForExercise(info.label),
          value: normalized,
          displayValue: `${info.weightLbs} lbs (${info.setsReps})`,
          kind: "lift",
        });
      }
    }

    if (mode === "calories") {
      dayCalories.forEach((entry, idx) => {
        segments.push({
          key: `cal:${entry.id}`,
          label: entry.label || `Meal ${idx + 1}`,
          color: SUPERLOG_PALETTE[idx % SUPERLOG_PALETTE.length],
          value: entry.calories,
          displayValue: `${entry.calories.toLocaleString()} kcal`,
          kind: "calories",
        });
      });
    } else if (mode === "combined" && totalCalories > 0) {
      const scaledCal = Math.max(40, Math.round((totalCalories / Math.max(1000, data.calorieTarget)) * 160));
      segments.push({
        key: "calories",
        label: "Calories",
        color: SUPERLOG_PALETTE[5],
        value: scaledCal,
        displayValue: `${totalCalories.toLocaleString()} kcal`,
        kind: "calories",
      });
    }

    const stackTotal = segments.reduce((sum, s) => sum + s.value, 0);

    return {
      date: day,
      shortLabel: formatShortDate(day),
      totalCalories,
      totalVolumeLbs,
      topLiftLbs: topLift ? topLift.weightLbs : null,
      topLiftExercise: topLift ? topLift.exercise : null,
      bodyWeightLbs: dayBodyWeights[0]?.weightLbs ?? null,
      workouts: dayWorkouts,
      calorieEntries: dayCalories,
      segments,
      stackTotal,
    };
  });

  const last7Dates = new Set<string>();
  for (let i = 0; i < 7; i++) last7Dates.add(shiftIsoDate(today, -i));

  const todayCalories = data.calories.filter((c) => c.date === today).reduce((sum, c) => sum + c.calories, 0);

  const calByDay7 = new Map<string, number>();
  for (const c of data.calories) {
    if (last7Dates.has(c.date)) {
      calByDay7.set(c.date, (calByDay7.get(c.date) ?? 0) + c.calories);
    }
  }
  const loggedCalDays = Array.from(calByDay7.values());
  const avg7dCalories = loggedCalDays.length
    ? Math.round(loggedCalDays.reduce((a, b) => a + b, 0) / loggedCalDays.length)
    : 0;

  const weekWorkouts = data.workouts.filter((w) => last7Dates.has(w.date));
  const workoutsThisWeek = new Set(weekWorkouts.map((w) => w.date)).size;
  const totalVolumeThisWeekLbs = weekWorkouts.reduce((sum, w) => sum + Math.round(w.weightLbs * w.sets * w.reps), 0);

  const sortedBw = [...data.bodyWeights].sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
  const latestBodyWeightLbs = sortedBw.length ? sortedBw[sortedBw.length - 1].weightLbs : null;
  const bodyWeightDeltaLbs =
    sortedBw.length >= 2
      ? Math.round((sortedBw[sortedBw.length - 1].weightLbs - sortedBw[0].weightLbs) * 10) / 10
      : null;

  const legend: Array<{ key: string; label: string; color: string }> = [];
  if (mode !== "calories") {
    for (const lift of lifts.slice(0, 5)) {
      legend.push({ key: `lift:${lift.exercise.toLowerCase()}`, label: lift.exercise, color: lift.color });
    }
  }
  if (mode !== "lifts") {
    legend.push({ key: "calories", label: "Calories", color: SUPERLOG_PALETTE[5] });
  }

  return {
    today,
    todayCalories,
    calorieTarget: data.calorieTarget,
    avg7dCalories,
    workoutsThisWeek,
    totalVolumeThisWeekLbs,
    latestBodyWeightLbs,
    bodyWeightDeltaLbs,
    lifts,
    buckets,
    legend,
  };
}

export function buildMewFitnessSnapshot(data: FitnessData, today = dateKey(new Date())) {
  const analytics = buildFitnessAnalytics(data, today, 14, "combined");
  const hasAny = data.workouts.length > 0 || data.calories.length > 0 || data.bodyWeights.length > 0;
  if (!hasAny) return undefined;

  return {
    todayCalories: analytics.todayCalories,
    calorieTarget: analytics.calorieTarget,
    avg7dCalories: analytics.avg7dCalories,
    workoutsThisWeek: analytics.workoutsThisWeek,
    latestBodyWeightLbs: analytics.latestBodyWeightLbs,
    bodyWeightDeltaLbs: analytics.bodyWeightDeltaLbs,
    topLifts: analytics.lifts.slice(0, 6).map((l) => ({
      exercise: l.exercise,
      latestLbs: l.latestLbs,
      bestLbs: l.bestLbs,
      deltaLbs: l.deltaLbs,
      sessions: l.sessions,
      lastDate: l.lastDate,
    })),
  };
}
