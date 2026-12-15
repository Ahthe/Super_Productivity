import { scoped } from "../../features/sync/scope";
import type { Document } from "../../utils/atoms/multi-document";
import type { DurableCompletionRecord } from "../goals/historical-activity";
import type { Goal, Goals } from "../goals/model";

import { asDay, shift, daysFor } from "../calendar/timeline";
import { runs } from "./runs";

export type Period = "weekly" | "monthly";
export type Detail = { title: string; amount: number; entryId?: string; taskId?: string };
export type Day = { date: string; value: number; details: Detail[] };
export const fmt = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 4 });
export const round = (n: number) => Number(n.toFixed(4));
function start(key: string, period: Period) {
  if (period === "monthly") return `${key.slice(0, 7)}-01`;
  return shift(key, -((asDay(key).getDay() + 6) % 7));
}
export function activity(
  data: Goals,
  docs: Document[],
  today: string,
  categoryId: string,
  goal: Goal | undefined,
  period: Period,
  historical: DurableCompletionRecord[] = [],
) {
  const joined = typeof localStorage === "undefined" ? null : localStorage.getItem(scoped("sp:guest:started"));
  let earliest = joined && /^\d{4}-\d{2}-\d{2}$/.test(joined) && joined < today ? joined : today;
  const dates = new Set<string>();
  const amounts = new Map<string, Day>();
  const goals = new Map(data.goals.map((g) => [g.id, g]));
  const track = (
    date: string,
    category: string | undefined,
    metric: string | undefined,
    title: string,
    amount: number,
    entryId?: string,
    taskId?: string,
  ) => {
    if (date < earliest && amount > 0) earliest = date;
    if (date > today || amount <= 0 || (categoryId && category !== categoryId)) return;
    dates.add(date);
    if (goal && goal.id !== metric) return;
    if (goal && !entryId && (goal.method === "Duration" || goal.method === "Quantity")) return;
    const day = amounts.get(date) ?? { date, value: 0, details: [] as Detail[] };
    const value = goal && ["Quantity", "Duration"].includes(goal.method) ? amount : 1;
    day.value = goal?.method === "Consistency" ? 1 : round(day.value + value);
    day.details.push({ title, amount: value, entryId, taskId });
    amounts.set(date, day);
  };
  // Deduplicate task completions strictly by stable task ID across live, trashed, and
  // privacy-safe historical records preserved after permanent page deletion.
  const seenTaskIds = new Set<string>();
  for (const doc of docs) {
    for (const [id, task] of Object.entries(doc.completed ?? {})) {
      if (seenTaskIds.has(id)) continue;
      seenTaskIds.add(id);
      track(task.date, task.categoryId, task.goalId, task.title, 1, undefined, id);
    }
  }
  for (const rec of historical) {
    if (seenTaskIds.has(rec.id)) continue;
    seenTaskIds.add(rec.id);
    const linkedGoal = rec.goalId ? goals.get(rec.goalId) : undefined;
    track(rec.date, rec.categoryId, rec.goalId, linkedGoal ? linkedGoal.name : "Completed task", 1, undefined, rec.id);
  }
  for (const entry of data.entries) {
    const g = goals.get(entry.goalId);
    if (g)
      track(
        entry.date,
        g.categoryId,
        g.id,
        goal ? g.name : `${g.name} · ${fmt(entry.amount)} ${g.unit}`,
        entry.amount,
        entry.id,
      );
  }
  const day = (date: string): Day => amounts.get(date) ?? { date, value: 0, details: [] };
  const week = daysFor(today, "Week").map(day);
  const daily = runs([...dates], today, "day");
  const totals = new Map<string, number>();
  for (const row of amounts.values()) {
    const key = start(row.date, period);
    totals.set(key, round((totals.get(key) ?? 0) + row.value));
  }
  const current = start(today, period);
  const target = goal?.[period] ?? 7;
  const total = goal ? (totals.get(current) ?? 0) : week.filter((d) => d.value > 0).length;
  const remaining = round(Math.max(0, target - total));
  const now = asDay(today);
  const daysLeft =
    period === "weekly"
      ? 7 - ((now.getDay() + 6) % 7)
      : new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate() + 1;
  const achieved = [...totals].filter(([, n]) => n >= target).map(([key]) => key);
  const goalRun = runs(achieved, today, period === "weekly" ? "week" : "month");
  const unit = goal?.unit ?? "activities";
  const format = (amount: number) =>
    fmt(amount) + " " + (amount === 1 ? (unit === "activities" ? "activity" : unit.replace(/s$/, "")) : unit);
  return {
    today,
    week,
    day,
    daily,
    goalRun,
    goal,
    unit,
    format,
    target,
    total,
    remaining,
    period,
    daysLeft,
    activeToday: dates.has(today),
    pace: Math.ceil(remaining / daysLeft),
    earliest,
  };
}
export type Activity = ReturnType<typeof activity>;
