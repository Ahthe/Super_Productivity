import { daysFor, shift, asDay } from "../calendar/timeline";
import { dateKey } from "../pages/navigation";

export type ActivityView = "calendar" | "heatmap";

export function heatWindow(today: string, joined: string, width: number, page: number, view?: ActivityView) {
  const sameMonth = joined.slice(0, 7) === today.slice(0, 7);
  const calendar = view ? view === "calendar" : sameMonth;
  const now = asDay(today);
  if (calendar) {
    const oldest = asDay(joined);
    const months = (now.getFullYear() - oldest.getFullYear()) * 12 + now.getMonth() - oldest.getMonth();
    const offset = Math.max(0, Math.min(page, months));
    const start = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    const first = daysFor(dateKey(start), "Week")[0];
    const days = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
    const dates = Array.from({ length: days }, (_, i) => shift(dateKey(start), i)).filter((d) => d >= joined);
    return { calendar, first, cols: 7, dates, offset, capacity: 1, earlier: offset < months };
  }

  // Match Ardeo's 16px cells and 4px gutters. Leave pre-workspace weeks neutral.
  const capacity = Math.max(8, Math.min(40, Math.floor((width - 34 + 4) / 20)));
  const monday = daysFor(today, "Week")[0];
  const weeks = 1 + (Date.parse(monday) - Date.parse(daysFor(joined, "Week")[0])) / 604800000;
  const offset = Math.min(Math.max(0, page), Math.floor((weeks - 1) / capacity)) * capacity;
  const first = shift(monday, -7 * (offset + capacity - 1));
  const dates = Array.from({ length: capacity * 7 }, (_, i) => shift(first, i)).filter((d) => d <= today);
  return { calendar, first, cols: capacity, dates, offset, capacity, earlier: weeks > offset + capacity };
}
