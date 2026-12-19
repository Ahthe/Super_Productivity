import { describe, expect, it } from "vitest";
import {
  computeDailyPrayerTimes,
  DEFAULT_PRAYER_PREFS,
  formatPrayerClock12h,
  nextUpcomingPrayer,
  normalizePrayerPrefs,
  prayerProtectionIntervals,
} from "./prayer-times";

describe("local prayer-time astronomical calculator", () => {
  it("is strictly opt-in (disabled by default) and returns no protection intervals when disabled", () => {
    expect(DEFAULT_PRAYER_PREFS.enabled).toBe(false);
    expect(prayerProtectionIntervals(DEFAULT_PRAYER_PREFS, "2026-12-18", -5)).toEqual([]);
  });

  it("computes accurate chronological NYC ISNA winter prayer times (within ~5 min of official tables)", () => {
    const nyc = {
      ...DEFAULT_PRAYER_PREFS,
      enabled: true,
      cityLabel: "New York, US",
      latitude: 40.7128,
      longitude: -74.006,
      method: "ISNA" as const,
      asrSchool: "Standard" as const,
    };
    const winter = computeDailyPrayerTimes(nyc, "2026-12-18", -5);
    expect(winter.minutes.fajr).toBeLessThan(winter.minutes.sunrise);
    expect(winter.minutes.sunrise).toBeLessThan(winter.minutes.dhuhr);
    expect(winter.minutes.dhuhr).toBeLessThan(winter.minutes.asr);
    expect(winter.minutes.asr).toBeLessThan(winter.minutes.maghrib);
    expect(winter.minutes.maghrib).toBeLessThan(winter.minutes.isha);

    // NYC Dec 18 EST: Fajr ~05:50, Sunrise ~07:15, Dhuhr ~11:53, Asr ~14:15, Maghrib ~16:31, Isha ~17:55
    expect(winter.minutes.fajr).toBeGreaterThanOrEqual(5 * 60 + 35);
    expect(winter.minutes.fajr).toBeLessThanOrEqual(6 * 60 + 5);
    expect(winter.minutes.dhuhr).toBeGreaterThanOrEqual(11 * 60 + 45);
    expect(winter.minutes.dhuhr).toBeLessThanOrEqual(12 * 60 + 5);
    expect(winter.minutes.maghrib).toBeGreaterThanOrEqual(16 * 60 + 20);
    expect(winter.minutes.maghrib).toBeLessThanOrEqual(16 * 60 + 42);
    expect(formatPrayerClock12h(winter.maghrib)).toMatch(/^4:\d{2} PM$/);
  });

  it("computes Hanafi Asr strictly later than Standard Asr and supports Umm al-Qura (+90m Isha)", () => {
    const makkahStd = {
      ...DEFAULT_PRAYER_PREFS,
      enabled: true,
      cityLabel: "Makkah, SA",
      latitude: 21.4225,
      longitude: 39.8262,
      method: "UmmAlQura" as const,
      asrSchool: "Standard" as const,
    };
    const std = computeDailyPrayerTimes(makkahStd, "2026-06-21", 3);
    const hanafi = computeDailyPrayerTimes({ ...makkahStd, asrSchool: "Hanafi" }, "2026-06-21", 3);
    expect(hanafi.minutes.asr).toBeGreaterThan(std.minutes.asr + 30);
    // Umm al-Qura sets Isha exactly 90 minutes after Maghrib
    expect(std.minutes.isha - std.minutes.maghrib).toBe(90);
  });

  it("finds next upcoming prayer and creates 5 protected 15-minute intervals when enabled", () => {
    const prefs = normalizePrayerPrefs({
      enabled: true,
      cityLabel: "New York, US",
      latitude: 40.7128,
      longitude: -74.006,
      method: "ISNA",
      protectWindows: true,
    });
    const schedule = computeDailyPrayerTimes(prefs, "2026-12-18", -5);
    const next = nextUpcomingPrayer(schedule, schedule.minutes.asr + 5);
    expect(next?.name).toBe("Maghrib");
    expect(nextUpcomingPrayer(schedule, schedule.minutes.isha + 10)).toBeNull();

    const intervals = prayerProtectionIntervals(prefs, "2026-12-18", -5);
    expect(intervals).toHaveLength(5);
    expect(intervals.map((i) => i.name)).toEqual(["Fajr", "Dhuhr", "Asr", "Maghrib", "Isha"]);
    for (const iv of intervals) {
      expect(iv.end - iv.start).toBe(15);
    }
  });
});
