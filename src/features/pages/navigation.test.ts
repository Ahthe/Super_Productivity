import { test, expect } from "vitest";
import { dockIndices, dateKey, dayLabel } from "./navigation";
import { planRemaining } from "../goals/plan-remaining";
test("dock keeps pins without losing access to the active page", () => {
  expect(dockIndices(Array(6).fill(false), 5)).toEqual([1, 2, 3, 4, 5]);
  expect(dockIndices([true, false, false, false, false, false], 5)).toEqual([0, 2, 3, 4, 5]);
  expect(dockIndices(Array(6).fill(true), 5)).toEqual([0, 1, 2, 3, 5]);
});
test("calendar keys use local dates and reject invalid rollover", () => {
  expect(dateKey(new Date(2024, 1, 29, 23, 59))).toBe("2024-02-29");
  expect(dayLabel("2025-02-29")).toBe("2025-02-29");
});
test("walk plan splits evenly, respects edits and prevents double planning", () => {
  const days = [10, 11, 12, 13].map((day) => ({ date: "2026-12-" + day, planned: 0 }));
  expect(planRemaining(35000, 21000, days).map((d) => d.add)).toEqual([3500, 3500, 3500, 3500]);
  days[0].planned = 6000;
  expect(planRemaining(35000, 21000, days).map((d) => d.add)).toEqual([2667, 2667, 2666]);
  days[1].planned = 8000;
  expect(planRemaining(35000, 21000, days)).toEqual([]);
  expect(() => planRemaining(5, 0, [days[0], days[0]])).toThrow();
});
