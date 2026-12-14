import { type Block, DAY, clock } from "./timeline";

// Probe both sides of a transition. A wall minute can correspond to zero, one or two instants.
export function wallTimes(date: string, minutes: number) {
  const wall = Date.parse(date + "T00:00Z") + minutes * 60000;
  if (!Number.isFinite(wall) || new Date(date + "T00:00Z").toISOString().slice(0, 10) !== date) return [];
  const approx = wall + new Date(wall).getTimezoneOffset() * 60000;
  const offsets = new Set([-24, -3, 0, 3, 24].map((hour) => new Date(approx + hour * 3600000).getTimezoneOffset()));
  return Array.from(offsets)
    .map((offset) => wall + offset * 60000)
    .filter((at) => at - new Date(at).getTimezoneOffset() * 60000 === wall)
    .sort((a, b) => a - b);
}
export function resolveTimes(block: Block) {
  const starts = wallTimes(block.date, block.start),
    ends = wallTimes(block.date, block.end);
  const startAt = starts.length === 1 ? starts[0] : starts.find((at) => at === block.startAt);
  const endAt = ends.length === 1 ? ends[0] : ends.find((at) => at === block.endAt);
  return {
    starts,
    ends,
    startAt,
    endAt,
    valid:
      startAt !== undefined &&
      endAt !== undefined &&
      endAt > startAt &&
      block.end > block.start &&
      block.end - block.start <= DAY,
  };
}
export function nextValid(date: string, time: number) {
  let next = time;
  while (next < time + DAY && !wallTimes(date, next).length) next++;
  return clock(next % DAY);
}
export function stamped(b: Block) {
  const { startAt, endAt } = resolveTimes(b);
  return { ...b, startAt, endAt, zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}
