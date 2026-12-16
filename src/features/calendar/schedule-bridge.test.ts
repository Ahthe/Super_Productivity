import { describe, expect, it } from "vitest";
import { scheduleJobs } from "./schedule-bridge";

describe("committed calendar reminders", () => {
  const snapshot = {
    stamp: "test", owner: "owner", generation: 1, seq: 4, private: true,
    minutes: 0 as const, documents: [],
    calendarBlocks: [{ id: "block", title: "Private title", date: "2030-01-02", start: 360, end: 420 }],
  };
  it("routes start reminders without duplicating the selected channel", () => {
    const [push] = scheduleJobs({ ...snapshot, channel: "push" }, 0);
    expect(push.remindAtMs).toBe(push.startAtMs);
    expect(push.payload.reminders.overrides).toEqual([]);
    expect(JSON.stringify(push)).not.toContain("Private title");
    const [google] = scheduleJobs({ ...snapshot, channel: "google" }, 0);
    expect(google.cancelled).toBe(true);
    expect(google.payload.reminders.overrides).toEqual([{ method: "popup", minutes: 0 }]);
  });
  it("honors explicit Off and skips expired blocks", () => {
    const [job] = scheduleJobs({ ...snapshot, channel: "both", minutes: null }, 0);
    expect(job.cancelled).toBe(true);
    expect(job.payload.reminders.overrides).toEqual([]);
    expect(scheduleJobs({ ...snapshot, channel: "both" }, job.endAtMs)).toEqual([]);
  });
});
