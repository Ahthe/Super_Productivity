// Adapted from Analog Interface's week-view/utils.ts. See docs/ANALOG-LICENSE.
import { dateKey } from "../pages/navigation";

export const REMINDER_OPTIONS = [0, 5, 10, 15, 30] as const;
export type ReminderMinutes = (typeof REMINDER_OPTIONS)[number];

export type Block = {
  id: string;
  taskId?: string;
  title: string;
  date: string;
  start: number;
  end: number;
  startAt?: number;
  endAt?: number;
  zone?: string;
  /** undefined = inherit account default; null = explicit Off; 0/5/10/15/30 = minutes before start */
  reminderMinutes?: number | null;
};
export type CalendarEntry = {
  date: string;
  categoryId?: string;
  goalId?: string;
  taskId?: string;
  blockId?: string;
  page?: string;
};
export const DAY = 1440;
export const SNAP = 15;

export function blockTime(b: Block) {
  return clock(b.start) + " – " + clock(b.end % DAY) + (b.end >= DAY ? " +1" : "");
}

// The two visible segments retain the identity of the original record.
export function segments(blocks: Block[], key: string) {
  const yesterday = shift(key, -1);
  return blocks
    .flatMap((b) => {
      if (b.date === key) return [{ ...b, end: Math.min(DAY, b.end) }];
      if (b.date === yesterday && b.end > DAY) return [{ ...b, start: 0, end: b.end - DAY }];
      return [];
    })
    .sort((a, b) => a.start - b.start);
}

export function snapStart(y: number, top: number, height: number) {
  return Math.max(0, Math.min(DAY - SNAP, Math.floor(((y - top) * DAY) / height / SNAP) * SNAP));
}

export function timeAt(y: number, top: number, height: number, offset = 0) {
  const relativeOffset = y - top - offset;
  const minutes = Math.round(((relativeOffset / height) * DAY) / SNAP) * SNAP;
  return Math.min(DAY, Math.max(0, minutes));
}

export function clock(minutes: number) {
  return String(Math.floor(minutes / 60)).padStart(2, "0") + ":" + String(minutes % 60).padStart(2, "0");
}

export const asDay = (day: string) => new Date(day + "T12:00:00");
export function shift(key: string, days: number) {
  const d = asDay(key);
  d.setDate(d.getDate() + days);
  return dateKey(d);
}
export function daysFor(key: string, view: "Day" | "Week" | "Month") {
  if (view === "Day") return [key];
  const first = view === "Month" ? key.slice(0, 7) + "-01" : key;
  const start = shift(first, -((asDay(first).getDay() + 6) % 7));
  return Array.from({ length: view === "Month" ? 42 : 7 }, (_, i) => shift(start, i));
}

export function layout(blocks: Block[]) {
  const arranged: { block: Block; column: number; count: number }[] = [];
  let groupStart = 0;
  const ends: number[] = [];
  for (const block of [...blocks].sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (ends.every((end) => end <= block.start)) {
      groupStart = arranged.length;
      ends.length = 0;
    }
    const free = ends.findIndex((end) => end <= block.start);
    const column = free < 0 ? ends.length : free;
    ends[column] = block.end;
    arranged.push({ block, column, count: ends.length });
    for (let i = groupStart; i < arranged.length; i++) arranged[i].count = ends.length;
  }
  return arranged;
}
