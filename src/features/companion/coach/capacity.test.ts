import { it, expect } from "vitest";
import { capacity, routineWindows } from "./capacity";
import { contextForMew } from "../mew-context";
import { computeDailyPrayerTimes, DEFAULT_PRAYER_PREFS } from "../prayer-times";
const notes = [
  {
    slot: 4,
    revision: "x",
    note: "[routines] Tue-Thu 09:00-12:00 class. Sun 11:00-17:00 shift. Fri 12:00-14:00 appointment.",
  },
];
it("honors weekday exceptions and wraps week boundaries", () => {
  expect(routineWindows(notes, "2026-12-20")).toEqual([{ start: 660, end: 1020 }]);
  expect(routineWindows(notes, "2026-12-19")).toEqual([]);
  expect(routineWindows(notes, "2026-12-18")).toEqual([{ start: 720, end: 840 }]);
});
it("merges overlaps, carries overnight blocks, and checks proposals against each other", () => {
  const date = "2026-12-17";
  const plan = capacity(
    [],
    [
      { id: "a", title: "private", date, start: 650, end: 810 },
      { id: "b", date, title: "private", start: 1380, end: 1480 },
    ],
    notes,
    new Date(date + "T08:00:00"),
  );
  const snap = plan.snapshot();
  expect(snap.days[0].gaps).toEqual(["08:00-09:00", "13:30-23:00"]);
  expect(snap.days[1].gaps[0]).toBe("00:40-12:00");
  expect(JSON.stringify(snap)).not.toContain("private");
  const a = { line: "A @2pm - @3pm", date };
  expect(plan.conflict([a])).toBeNull();
  expect(plan.conflict([a, a])).toContain("another new task");
  expect(plan.conflict([{ line: "B @9am - @10am #gym", date }])).toContain("usual routine");
  expect(plan.conflict([{ line: "B @12pm - @1pm", date }])).toContain("another block");
  expect(contextForMew(false, { availability: snap })).not.toHaveProperty("availability");
  expect(contextForMew(true, { intent: "capture", availability: snap })).toHaveProperty("availability");
});

it("protects opt-in prayer windows in availability gaps and conflict checks", () => {
  const date = "2026-12-18";
  const optedIn = { ...DEFAULT_PRAYER_PREFS, enabled: true, protectWindows: true };
  const times = computeDailyPrayerTimes(optedIn, date);
  const plan = capacity([], [], [], new Date(date + "T08:00:00"), optedIn);
  const snap = plan.snapshot();
  expect(snap.days[0].prayers?.length).toBe(5);
  // Proposing a block overlapping Maghrib warns specifically about Maghrib prayer time
  const maghribH = Math.floor(times.minutes.maghrib / 60);
  const maghribM = times.minutes.maghrib % 60;
  const h12 = maghribH % 12 || 12;
  const startClock = `@${h12}:${String(maghribM).padStart(2, "0")}${maghribH < 12 ? "am" : "pm"}`;
  const endH = Math.floor((times.minutes.maghrib + 45) / 60);
  const endM = (times.minutes.maghrib + 45) % 60;
  const endClock = `@${endH % 12 || 12}:${String(endM).padStart(2, "0")}${endH < 12 ? "am" : "pm"}`;
  expect(plan.conflict([{ line: `Study ${startClock} - ${endClock}`, date }])).toContain("Maghrib prayer time");
});
