import type { FitnessData } from "./types";
import { shiftIsoDate } from "./model";
import type { Goal } from "../goals/model";

export type WeightUnit = "kg" | "lbs";
export const inPounds = (value: number, unit: WeightUnit) => (unit === "kg" ? value / 0.45359237 : value);
export const weightNumber = (pounds: number, unit: WeightUnit) =>
  Math.round((unit === "kg" ? pounds * 0.45359237 : pounds) * 10) / 10;
export const weightText = (pounds: number, unit: WeightUnit) =>
  weightNumber(pounds, unit).toLocaleString() + " " + unit;
export function weeklyStats(data: FitnessData, day: string) {
  const from = shiftIsoDate(day, -6);
  const previous = shiftIsoDate(day, -13);
  const weights = new Map<string, { createdAt: number; weightLbs: number }>();
  for (const entry of data.bodyWeights) {
    if (entry.date > day || entry.date < previous) continue;
    if ((weights.get(entry.date)?.createdAt ?? -1) <= entry.createdAt) weights.set(entry.date, entry);
  }
  const mean = (recent: boolean) => {
    const items = [...weights].filter(([date]) => date >= from === recent);
    return items.length ? items.reduce((sum, [, item]) => sum + item.weightLbs, 0) / items.length : null;
  };
  const today = data.workouts.filter((w) => w.date === day);
  const meals = data.calories.filter((c) => c.date === day);
  const start = new Date(day + "T12:00:00").getDay();
  const monday = shiftIsoDate(day, -((start + 6) % 7));
  const volume = data.workouts
    .filter((w) => w.date >= monday && w.date <= day)
    .reduce((a, w) => a + w.weightLbs * w.reps * w.sets, 0);
  const best = new Map<string, { name: string; weight: number; date: string }>();
  for (const w of data.workouts) {
    const key = w.exercise.toLowerCase();
    if (w.date <= day && w.weightLbs > (best.get(key)?.weight ?? 0))
      best.set(key, { name: w.exercise, weight: w.weightLbs, date: w.date });
  }
  return {
    volume,
    mean: mean(true),
    previous: mean(false),
    records: [...best.values()].sort((a, b) => a.name.localeCompare(b.name)),
    protein: Math.round(meals.reduce((a, c) => a + (c.proteinG ?? 0), 0) * 10) / 10,
    calories: meals.reduce((a, c) => a + c.calories, 0),
    sets: today.reduce((a, w) => a + w.sets, 0),
    reps: today.reduce((a, w) => a + w.sets * w.reps, 0),
    load: today.reduce((a, w) => a + w.weightLbs * w.reps * w.sets, 0),
    session: today.length ? 1 : 0,
  };
}

export function goalValue(goal: Goal, stats: ReturnType<typeof weeklyStats>) {
  if (goal.archived) return null;
  const key = goal.unit.toLowerCase().trim();
  if (goal.method === "Quantity") {
    if (/^sets?$/.test(key)) return stats.sets;
    if (/^reps?$/.test(key)) return stats.reps;
    if (/^(kcal|calories)$/.test(key)) return stats.calories;
    if (/protein/i.test(goal.name + " " + key) && /^(g|grams?|g protein|grams? of protein)$/.test(key))
      return stats.protein;
    if (/volume/i.test(goal.name) && /^(lbs?|kg)$/.test(key))
      return weightNumber(stats.load, key === "kg" ? "kg" : "lbs");
  }
  if (
    (goal.method === "Quantity" || goal.method === "Consistency" || goal.method === "Completion") &&
    (/^(workouts?|training days?)$/.test(key) ||
      (/workout|strength training|lift weights|gym session/i.test(goal.name) &&
        /^(days?|sessions?|times?|completions?|count|)$/.test(key)))
  )
    return stats.session;
  return null;
}
