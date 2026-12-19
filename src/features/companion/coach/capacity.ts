import type { Document } from "../../../utils/atoms/multi-document";
import { scheduledBlocks, timeRange } from "../../calendar/schedule";
import { segments, shift, asDay, clock, type Block } from "../../calendar/timeline";
import { storage } from "../../calendar/storage";
import { dateKey } from "../../pages/navigation";
import { groupMemoriesByBucket, type MewMemoryItem } from "../memory-utils";
import { prayerProtectionIntervals, type PrayerPrefs } from "../prayer-times";

const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const hhmm = (minute: number) =>
  String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0");
const at = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
type Interval = { start: number; end: number };
// Only explicit day and 24-hour ranges in the user's routine folder reserve time.
export function routineWindows(notes: MewMemoryItem[], date: string) {
  const day = asDay(date).getDay();
  const result: Interval[] = [];
  for (const text of groupMemoriesByBucket(notes, undefined, ["routines"]).routines ?? []) {
    for (const m of text
      .toLowerCase()
      .matchAll(
        /\b(sun|mon|tue|wed|thu|fri|sat)(?:[-–](sun|mon|tue|wed|thu|fri|sat))?\s+([01]\d:[0-5]\d|2[0-3]:[0-5]\d)\s*[-–]\s*([01]\d:[0-5]\d|2[0-3]:[0-5]\d)\b/g,
      )) {
      const first = weekdays.indexOf(m[1]),
        last = weekdays.indexOf(m[2] ?? m[1]);
      if ((day - first + 7) % 7 <= (last - first + 7) % 7 && at(m[4]) > at(m[3]))
        result.push({ start: at(m[3]), end: at(m[4]) });
    }
  }
  return result;
}
export async function readManualBlocks(): Promise<Block[] | null> {
  try {
    const db = await storage();
    try {
      return await db.getAll("blocks");
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}
const range = ({ start, end }: Interval) => hhmm(start) + "-" + hhmm(end);
export function capacity(
  docs: Document[],
  manual: Block[] | null,
  notes: MewMemoryItem[],
  now = new Date(),
  prayerPrefs?: PrayerPrefs,
) {
  const pages = docs.filter((p) => !p.trashedAt);
  const blocks = scheduledBlocks(pages).concat(manual ?? []);
  const today = dateKey(now);
  const linked = new Set(blocks.map((b) => b.taskId).filter(Boolean));
  const loose = pages.flatMap((p) =>
    (p.tasks ?? []).filter((t) => !t.checked && !linked.has(t.id)).map((t) => p.scheduleDates?.[t.id] ?? p.dateKey),
  );
  function day(date: string) {
    const events = segments(blocks, date);
    const routine = routineWindows(notes, date);
    const prayers = prayerPrefs ? prayerProtectionIntervals(prayerPrefs, date) : [];
    const busy = [...events, ...routine, ...prayers].sort((a, b) => a.start - b.start);
    const gaps: Interval[] = [];
    let cursor = date === today ? now.getHours() * 60 + now.getMinutes() : 0;
    for (const b of busy) {
      if (b.start > cursor) gaps.push({ start: cursor, end: b.start });
      cursor = Math.max(cursor, b.end);
    }
    if (cursor < 1440) gaps.push({ start: cursor, end: 1440 });
    return { events, routine, prayers, gaps };
  }
  function snapshot() {
    return {
      manualCalendarAvailable: manual !== null,
      days: Array.from({ length: 8 }, (_, i) => {
        const date = shift(today, i);
        const { events, routine, prayers, gaps } = day(date);
        const open = gaps.filter((g) => g.end - g.start >= 10);
        let last = 0,
          overlaps = 0;
        for (const e of events) {
          if (e.start < last) overlaps++;
          last = Math.max(last, e.end);
        }
        const unscheduled = loose.filter((d) => d === date).length;
        return {
          date,
          ...(unscheduled > 0 ? { unscheduled } : {}),
          ...(overlaps > 0 ? { overlaps } : {}),
          ...(routine.length > 0 ? { routine: routine.map(range) } : {}),
          ...(prayers.length > 0 ? { prayers: prayers.map((p) => `${p.name} ${range(p)}`) } : {}),
          gaps: open.slice(0, 6).map(range),
          ...(open.length > 6 ? { more: true } : {}),
        };
      }),
    };
  }
  function conflict(items: { date: string | null; line: string }[], activeDate?: string) {
    const added: Block[] = [];
    for (const item of items) {
      const date = item.date ?? activeDate;
      const times = timeRange(item.line.replace(/\s+#[^\s]+$/, ""));
      if (!date || !times) continue;
      const block = { ...times, date, id: "draft" };
      for (const key of times.end > 1440 ? [date, shift(date, 1)] : [date]) {
        const part = segments([block], key)[0];
        if (!part) continue;
        const { events, routine, prayers } = day(key);
        const hit = (b: Interval) => b.start < part.end && part.start < b.end;
        const hitPrayer = prayers.find(hit);
        const reason = events.some(hit)
          ? "another block"
          : segments(added, key).some(hit)
            ? "another new task"
            : hitPrayer
              ? `${hitPrayer.name} prayer time`
              : routine.some(hit)
                ? "your usual routine"
                : null;
        if (reason)
          return (
            "On " + key + " at " + clock(part.start) + ", this overlaps " + reason + ". Want help finding another time?"
          );
      }
      added.push(block);
    }
    return null;
  }
  return { snapshot, conflict };
}
export type Availability = ReturnType<ReturnType<typeof capacity>["snapshot"]>;
