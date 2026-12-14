import { daysFor, shift, asDay } from "../calendar/timeline";
import { dateKey } from "../pages/navigation";

export function heatWindow(today: string, joined: string, width: number, page: number) {
  const month = today.slice(0, 7);
  const calendar = joined.slice(0, 7) === month;
  const start = daysFor(calendar ? month + "-01" : joined, "Week")[0];
  const now = asDay(today);
  const end = calendar ? dateKey(new Date(now.getFullYear(), now.getMonth() + 1, 0)) : today;
  const weeks = 1 + Math.floor((Date.parse(end) - Date.parse(start)) / 604800000);
  const capacity = Math.max(7, Math.min(52, Math.floor((width - 30) / 15)));
  const offset = Math.min(Math.max(0, page), Math.floor((weeks - 1) / capacity)) * capacity;
  const cols = Math.min(capacity, weeks - offset);
  const first = shift(start, 7 * (weeks - offset - cols));
  const dates = Array.from({ length: cols * 7 }, (_, i) => shift(first, i)).filter((d) => d >= joined && d <= end);
  return { calendar, first, cols, dates, offset, capacity, earlier: weeks > offset + cols };
}
