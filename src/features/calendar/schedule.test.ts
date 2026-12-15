import { test, expect } from "vitest";
import { timeRange, scheduledBlocks, scheduleSuffix } from "./schedule";
import { heatWindow } from "../dashboard/window";

test("ranges and durations use local minutes", () => {
  expect(timeRange("Gym @6am - @7:00 am")).toEqual({ title: "Gym", start: 360, end: 420 });
  expect(timeRange("Study @9am 90m")?.end).toBe(630);
  expect(timeRange("Walk @12am 1h")?.end).toBe(60);
  expect(timeRange("Walk @11:45am – 12:30pm")?.end).toBe(750);
  expect(timeRange("Read @11pm 2h")?.end).toBe(1500);
  expect(timeRange("Read @11pm - @1am")?.end).toBe(1500);
  for (const text of ["@13am 1h", "@6am-@5am", "@6:66am 1h", "@11pm 25h", "@8am 0m", "@6am -", "hello@6am 1h"])
    expect(timeRange("Gym " + text)).toBeUndefined();
});
test("one derived block per task follows edits and round trips at midnight", () => {
  const task = { from: 0, id: "abc", checked: false, title: "Gym @6am - @7am" };
  const pages = [{ id: "d", dateKey: "2026-12-14", content: "", lastModified: 0, tasks: [task] }];
  const first = scheduledBlocks(pages)[0];
  task.title = "Gym" + scheduleSuffix({ ...first, start: 1380, end: 1440 });
  expect(scheduledBlocks(pages)).toEqual([{ ...first, start: 1380, end: 1440 }]);
  task.title = "Gym";
  expect(scheduledBlocks(pages)).toEqual([]);
});
test("first month omits pre-join days, handles leap years and pages without gaps", () => {
  const fresh = heatWindow("2024-02-20", "2024-02-18", 290, 0);
  expect(fresh.calendar).toBe(true);
  expect(fresh.dates[0]).toBe("2024-02-18");
  expect(fresh.dates.at(-1)).toBe("2024-02-29");
  const history = (page: number) => heatWindow("2026-12-14", "2025-10-28", 900, page);
  expect(history(0).cols).toBe(40);
  expect(history(1).dates).toContain("2025-10-28");
  expect(Date.parse(history(0).dates[0]) - Date.parse(history(1).dates.at(-1)!)).toBe(86400000);
});

test("both activity layouts are available immediately and calendar paging crosses years", () => {
  const grid = heatWindow("2026-12-14", "2026-12-14", 816, 0, "heatmap");
  expect(grid.calendar).toBe(false);
  expect(grid.cols).toBe(39);
  expect(grid.dates.at(-1)).toBe("2026-12-14");
  const month = heatWindow("2027-01-02", "2026-12-14", 300, 1, "calendar");
  expect(month.dates[0]).toBe("2026-12-14");
  expect(month.dates.at(-1)).toBe("2026-12-31");
  expect(month.earlier).toBe(false);
});
