import { scoped } from "../../features/sync/scope";
import { atom, getDefaultStore } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { dateKey } from "../pages/navigation";
import type { Document } from "../../utils/atoms/multi-document";

export type Method = "Completion" | "Quantity" | "Duration" | "Consistency";
export type Category = { id: string; name: string; alias: string };
export type Goal = Category & {
  categoryId: string;
  method: Method;
  unit: string;
  weekly?: number;
  monthly?: number;
  archived?: boolean;
};
export type Entry = { id: string; goalId: string; date: string; amount: number; taskId?: string };
export type Goals = { categories: Category[]; goals: Goal[]; entries: Entry[] };
export const goalsAtom = atomWithStorage<Goals>(
  scoped("sp:guest:goals"),
  { categories: [], goals: [], entries: [] },
  undefined,
  { getOnInit: true },
);
export const promptAtom = atom<{ goalId: string; taskId?: string; amount?: number } | null>(null);
export function tags(data = getDefaultStore().get(goalsAtom)) {
  return [
    ...data.categories.map((c) => ({ alias: c.alias, categoryId: c.id, goalId: undefined })),
    ...data.goals.map((g) => ({ alias: g.alias, categoryId: g.categoryId, goalId: g.id })),
  ];
}
export function suggest(title: string, unit: string) {
  const number = title.match(/\b(\d[\d,]*(?:\.\d+)?)\s*([\p{L}]+)/u);
  if (!number) return;
  const value = Number(number[1].replaceAll(",", ""));
  const u = number[2].toLowerCase().replace(/s$/, "");
  if (unit === "minutes" && ["hr", "hour"].includes(u)) return value * 60;
  if (unit === "minutes" && ["min", "minute"].includes(u)) return value;
  if (u === unit.toLowerCase().replace(/s$/, "")) return value;
}
export function progress(g: Goal, data: Goals, docs: Document[], period: "weekly" | "monthly", today = new Date()) {
  const start = new Date(today);
  start.setDate(period === "monthly" ? 1 : start.getDate() - ((start.getDay() + 6) % 7));
  const key = dateKey(start),
    end = dateKey(today);
  const events = data.entries.filter((e) => e.goalId === g.id && e.date >= key && e.date <= end);
  if (g.method === "Quantity" || g.method === "Duration") return +events.reduce((n, e) => n + e.amount, 0).toFixed(4);
  const dates = events.map((e) => e.date);
  for (const doc of docs)
    for (const done of Object.values(doc.completed ?? {})) {
      if (done.goalId === g.id && done.date >= key && done.date <= end) dates.push(done.date);
    }
  return g.method === "Consistency" ? new Set(dates).size : dates.length;
}
