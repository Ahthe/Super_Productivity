import type { Document } from "../../utils/atoms/multi-document";

export function dockIndices(pinned: boolean[], active: number): number[] {
  const fixed: number[] = [];
  const others: number[] = [];
  pinned.forEach((pin, i) => {
    if (pin && fixed.length < 4) fixed.push(i);
    else others.push(i);
  });
  const slots = 5 - fixed.length;
  const start = Math.max(0, others.indexOf(active) - slots + 1);
  return [...fixed, ...others.slice(start, start + slots)];
}

export function dateKey(date: Date): string {
  return [
    String(date.getFullYear()).padStart(4, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

export function dayLabel(key: string): string {
  const date = new Date(key + "T12:00:00");
  if (dateKey(date) !== key) return key;
  return date.toLocaleDateString(undefined, { dateStyle: "full" });
}

export function pageTitle(page: Document) {
  return page.dateKey
    ? dayLabel(page.dateKey)
    : page.title || page.content.trim().split("\n")[0]?.slice(0, 72) || "Untitled";
}

export const pageCommands = {
  dashboard: "Dashboard",
  calendar: "Calendar",
  goals: "Manage goals",
  unfinished: "Review unfinished",
  new: "New page",
  browse: "Browse pages",
  today: "Jump to today",
} as const;
export type PageAction = keyof typeof pageCommands;
export type OpenPage = (action: PageAction) => void;
