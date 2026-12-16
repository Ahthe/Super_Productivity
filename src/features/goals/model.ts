import { scoped } from "../../features/sync/scope";
import { atom, getDefaultStore } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { dateKey } from "../pages/navigation";
import type { Document } from "../../utils/atoms/multi-document";
import { activity } from "../dashboard/activity";
import type { CategoryColor } from "./category-colors";
import type { DurableCompletionRecord } from "./historical-activity";

export type Method = "Completion" | "Quantity" | "Duration" | "Consistency";
export type TargetPeriod = "weekly" | "monthly";
export type TargetVersion = {
  id: string;
  goalId: string;
  period: TargetPeriod;
  amount: number;
  /** Inclusive start period key: Monday `YYYY-MM-DD` for weekly, `YYYY-MM-01` for monthly. */
  from: string;
  /** Optional inclusive end period key: Monday `YYYY-MM-DD` for weekly, `YYYY-MM-01` for monthly. Undefined means recurring. */
  to?: string;
};
export type Category = { id: string; name: string; alias: string; color?: CategoryColor };
export type Goal = Category & {
  categoryId: string;
  method: Method;
  unit: string;
  weekly?: number;
  monthly?: number;
  targetHistory?: TargetVersion[];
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
export function progress(
  g: Goal,
  data: Goals,
  docs: Document[],
  period: TargetPeriod,
  today = new Date(),
  historical: DurableCompletionRecord[] = [],
) {
  const scopedData = data.goals.some((item) => item.id === g.id) ? data : { ...data, goals: [...data.goals, g] };
  return activity(scopedData, docs, dateKey(today), g.categoryId, g, period, historical).total;
}
