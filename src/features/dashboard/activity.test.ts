import { test, expect } from "vitest";
import { runs } from "./runs";
import { activity } from "./activity";
import { shift } from "../calendar/timeline";
import type { Goal } from "../goals/model";

test("streaks handle blank today, gaps, duplicate dates, leap years and late dates", () => {
  const dates = Array.from({ length: 400 }, (_, i) => shift("2024-03-11", -i));
  expect(runs([...dates, dates[0], "2024-04-01"], "2024-03-12", "day")).toEqual({ current: 400, best: 400 });
  expect(runs(dates, "2024-03-13", "day")).toEqual({ current: 0, best: 400 });
  expect(runs(["2025-12-01", "2026-01-01"], "2026-02-28", "month").current).toBe(2);
  expect(runs(["2026-12-07", "2026-11-30"], "2026-12-20", "week").current).toBe(2);
});
const goal: Goal = {
  id: "walking",
  name: "Walking",
  categoryId: "gym",
  alias: "walking",
  method: "Quantity",
  unit: "steps",
  weekly: 35000,
  monthly: 140000,
};
const data = {
  categories: [],
  goals: [goal],
  entries: ["2026-12-06", "2026-12-13", "2026-12-14"].map((date, i) => ({
    id: String(i),
    goalId: "walking",
    amount: i === 2 ? 3500 : 35000,
    date,
  })),
};
const docs = [
  {
    id: "paper",
    content: "",
    lastModified: 1,
    completed: {
      a: { date: "2026-12-12", categoryId: "gym", title: "Pack" },
      b: { date: "2026-12-14", goalId: "walking", categoryId: "gym", title: "Loop" },
    },
  },
];
test("overview counts days once. Category streak and selected units stay independent", () => {
  const today = "2026-12-14";
  const overview = activity(data, docs, today, "", undefined, "weekly");
  expect(overview.total).toBe(1);
  expect(overview.day(today).value).toBe(2);
  const a = activity(data, docs, today, "gym", goal, "weekly");
  expect(a.daily.current).toBe(3);
  expect(a.goalRun.current).toBe(2);
  expect(a.day("2026-12-12").value).toBe(0);
  expect(a.total).toBe(3500);
  expect(a.pace).toBe(4500);
  expect(activity(data, docs, today, "gym", goal, "monthly").total).toBe(73500);
  expect(activity(data, docs, today, "work", undefined, "weekly").daily.best).toBe(0);
});
test("empty, consistency and over-target totals", () => {
  const empty = activity({ goals: [], entries: [], categories: [] }, [], "2026-12-13", "", undefined, "weekly");
  expect(empty.total).toBe(0);
  const same = { ...data, entries: [...data.entries, ...data.entries.map((e) => ({ ...e, id: "extra" + e.id }))] };
  expect(activity(same, docs, "2026-12-14", "gym", { ...goal, method: "Consistency" }, "weekly").total).toBe(1);
  const over = activity(same, docs, "2026-12-13", "gym", goal, "weekly");
  expect(over.total).toBe(70000);
  expect(over.remaining).toBe(0);
});

test("historical activity survives permanent deletion without retaining note text or double-counting restored tasks", () => {
  const historical = [
    { id: "a", date: "2026-12-12", categoryId: "gym" },
    { id: "b", date: "2026-12-14", categoryId: "gym", goalId: "walking" },
    { id: "perm-del-1", date: "2026-12-13", categoryId: "gym" },
  ];

  // After source doc is permanently deleted (`docs = []`), historical activity keeps the earned streak & overview
  const afterPermanentDelete = activity(
    { categories: [], goals: [goal], entries: [] },
    [],
    "2026-12-14",
    "gym",
    undefined,
    "weekly",
    historical,
  );
  expect(afterPermanentDelete.daily.current).toBe(3); // 12, 13, 14 preserved!
  expect(afterPermanentDelete.day("2026-12-13").value).toBe(1);

  // If another doc containing the same task IDs `a` & `b` is still present or restored, stable ID deduplication prevents double counting!
  const withLiveAndHistorical = activity(
    { categories: [], goals: [goal], entries: [] },
    docs,
    "2026-12-14",
    "",
    undefined,
    "weekly",
    historical,
  );
  // Task `a` on 2026-12-12 is in BOTH `docs` and `historical` -> must be counted ONCE, not twice!
  expect(withLiveAndHistorical.day("2026-12-12").value).toBe(1);
  // Task `b` on 2026-12-14 is in BOTH `docs` and `historical` -> must be counted ONCE!
  expect(withLiveAndHistorical.day("2026-12-14").value).toBe(1);
  // Task `perm-del-1` only in historical -> counted once!
  expect(withLiveAndHistorical.day("2026-12-13").value).toBe(1);
});

test("count linked walks once while retaining confirmed amounts and independent entries", () => {
  const today = "2026-12-14";
  const walk = { id: "entry", date: today, goalId: goal.id, amount: 5000, taskId: "b" };
  const entries = [walk, walk, { ...walk, id: "other", amount: 16000, taskId: undefined }];
  const source = { ...data, entries };
  expect(activity(source, docs, today, "gym", undefined, "weekly").day(today).value).toBe(2);
  expect(activity(source, docs, today, "", undefined, "monthly").day(today).value).toBe(2);
  const stats = activity(source, docs, today, "gym", { ...goal, monthly: 35000 }, "monthly");
  expect(stats.total).toBe(21000);
  expect(stats.remaining).toBe(14000);
  expect(activity(source, docs, today, "gym", goal, "weekly").total).toBe(21000);
  expect(activity(source, docs, today, "gym", { ...goal, method: "Completion" }, "weekly").total).toBe(2);
});
