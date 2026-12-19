import { atom, getDefaultStore } from "jotai";
import { dateKey } from "../pages/navigation";
import { scoped } from "../sync/scope";

export const PRAYER_PREFS_STORAGE_KEY = "sp:prayer-prefs:v1";

export type PrayerCalcMethod = "ISNA" | "MWL" | "Egyptian" | "UmmAlQura" | "Karachi";
export type AsrSchool = "Standard" | "Hanafi";

export type PrayerPrefs = {
  enabled: boolean;
  cityLabel: string;
  latitude: number;
  longitude: number;
  method: PrayerCalcMethod;
  asrSchool: AsrSchool;
  /** Protect 15-minute salah windows in Mew's scheduling availability snapshot. */
  protectWindows: boolean;
};

export type PrayerCityPreset = {
  label: string;
  latitude: number;
  longitude: number;
  defaultMethod: PrayerCalcMethod;
};

export const PRAYER_CITY_PRESETS: readonly PrayerCityPreset[] = [
  { label: "New York, US", latitude: 40.7128, longitude: -74.006, defaultMethod: "ISNA" },
  { label: "Detroit / Dearborn, US", latitude: 42.3223, longitude: -83.1763, defaultMethod: "ISNA" },
  { label: "Chicago, US", latitude: 41.8781, longitude: -87.6298, defaultMethod: "ISNA" },
  { label: "Houston, US", latitude: 29.7604, longitude: -95.3698, defaultMethod: "ISNA" },
  { label: "Dallas, US", latitude: 32.7767, longitude: -96.797, defaultMethod: "ISNA" },
  { label: "Los Angeles, US", latitude: 34.0522, longitude: -118.2437, defaultMethod: "ISNA" },
  { label: "San Francisco, US", latitude: 37.7749, longitude: -122.4194, defaultMethod: "ISNA" },
  { label: "Washington, DC, US", latitude: 38.9072, longitude: -77.0369, defaultMethod: "ISNA" },
  { label: "Atlanta, US", latitude: 33.749, longitude: -84.388, defaultMethod: "ISNA" },
  { label: "Toronto, CA", latitude: 43.6532, longitude: -79.3832, defaultMethod: "ISNA" },
  { label: "London, UK", latitude: 51.5074, longitude: -0.1278, defaultMethod: "MWL" },
  { label: "Birmingham, UK", latitude: 52.4862, longitude: -1.8904, defaultMethod: "MWL" },
  { label: "Dubai, UAE", latitude: 25.2048, longitude: 55.2708, defaultMethod: "UmmAlQura" },
  { label: "Riyadh, SA", latitude: 24.7136, longitude: 46.6753, defaultMethod: "UmmAlQura" },
  { label: "Makkah, SA", latitude: 21.4225, longitude: 39.8262, defaultMethod: "UmmAlQura" },
  { label: "Madinah, SA", latitude: 24.5247, longitude: 39.5692, defaultMethod: "UmmAlQura" },
  { label: "Istanbul, TR", latitude: 41.0082, longitude: 28.9784, defaultMethod: "MWL" },
  { label: "Cairo, EG", latitude: 30.0444, longitude: 31.2357, defaultMethod: "Egyptian" },
  { label: "Karachi, PK", latitude: 24.8607, longitude: 67.0011, defaultMethod: "Karachi" },
  { label: "Lahore, PK", latitude: 31.5204, longitude: 74.3587, defaultMethod: "Karachi" },
  { label: "Hyderabad, IN", latitude: 17.385, longitude: 78.4867, defaultMethod: "Karachi" },
  { label: "Delhi, IN", latitude: 28.6139, longitude: 77.209, defaultMethod: "Karachi" },
  { label: "Kuala Lumpur, MY", latitude: 3.139, longitude: 101.6869, defaultMethod: "MWL" },
  { label: "Jakarta, ID", latitude: -6.2088, longitude: 106.8456, defaultMethod: "MWL" },
  { label: "Sydney, AU", latitude: -33.8688, longitude: 151.2093, defaultMethod: "MWL" },
] as const;

export const DEFAULT_PRAYER_PREFS: PrayerPrefs = {
  enabled: false,
  cityLabel: "New York, US",
  latitude: 40.7128,
  longitude: -74.006,
  method: "ISNA",
  asrSchool: "Standard",
  protectWindows: true,
};

export type DailyPrayerSchedule = {
  date: string;
  city: string;
  method: PrayerCalcMethod;
  fajr: string;
  sunrise: string;
  dhuhr: string;
  asr: string;
  maghrib: string;
  isha: string;
  /** Minute-of-day offsets (0..1439) for local availability calculations. */
  minutes: {
    fajr: number;
    sunrise: number;
    dhuhr: number;
    asr: number;
    maghrib: number;
    isha: number;
  };
};

const METHOD_PARAMS: Record<PrayerCalcMethod, { fajrAngle: number; ishaAngle?: number; ishaMinutes?: number }> = {
  ISNA: { fajrAngle: 15, ishaAngle: 15 },
  MWL: { fajrAngle: 18, ishaAngle: 17 },
  Egyptian: { fajrAngle: 19.5, ishaAngle: 17.5 },
  UmmAlQura: { fajrAngle: 18.5, ishaMinutes: 90 },
  Karachi: { fajrAngle: 18, ishaAngle: 18 },
};

const VALID_METHODS = new Set<PrayerCalcMethod>(["ISNA", "MWL", "Egyptian", "UmmAlQura", "Karachi"]);

export function normalizePrayerPrefs(raw: unknown): PrayerPrefs {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_PRAYER_PREFS };
  const obj = raw as Partial<PrayerPrefs>;
  const lat = typeof obj.latitude === "number" && Number.isFinite(obj.latitude) ? Math.max(-65, Math.min(65, obj.latitude)) : DEFAULT_PRAYER_PREFS.latitude;
  const lng = typeof obj.longitude === "number" && Number.isFinite(obj.longitude) ? Math.max(-180, Math.min(180, obj.longitude)) : DEFAULT_PRAYER_PREFS.longitude;
  const method: PrayerCalcMethod = VALID_METHODS.has(obj.method as PrayerCalcMethod)
    ? (obj.method as PrayerCalcMethod)
    : DEFAULT_PRAYER_PREFS.method;
  const asrSchool: AsrSchool = obj.asrSchool === "Hanafi" ? "Hanafi" : "Standard";
  const cityLabel =
    typeof obj.cityLabel === "string" && obj.cityLabel.trim()
      ? obj.cityLabel.trim().slice(0, 64)
      : DEFAULT_PRAYER_PREFS.cityLabel;

  return {
    enabled: Boolean(obj.enabled),
    cityLabel,
    latitude: Math.round(lat * 10000) / 10000,
    longitude: Math.round(lng * 10000) / 10000,
    method,
    asrSchool,
    protectWindows: obj.protectWindows !== false,
  };
}

function readStoredPrayerPrefs(): PrayerPrefs {
  try {
    if (typeof localStorage === "undefined") return { ...DEFAULT_PRAYER_PREFS };
    const raw = localStorage.getItem(scoped(PRAYER_PREFS_STORAGE_KEY));
    return raw ? normalizePrayerPrefs(JSON.parse(raw)) : { ...DEFAULT_PRAYER_PREFS };
  } catch {
    return { ...DEFAULT_PRAYER_PREFS };
  }
}

const basePrayerPrefsAtom = atom<PrayerPrefs>(readStoredPrayerPrefs());

export const prayerPrefsAtom = atom(
  (get) => get(basePrayerPrefsAtom),
  (_get, set, next: PrayerPrefs | ((prev: PrayerPrefs) => PrayerPrefs)) => {
    const prev = _get(basePrayerPrefsAtom);
    const resolved = normalizePrayerPrefs(typeof next === "function" ? next(prev) : next);
    set(basePrayerPrefsAtom, resolved);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(scoped(PRAYER_PREFS_STORAGE_KEY), JSON.stringify(resolved));
      }
    } catch {
      // Ignore storage quota errors
    }
  },
);

export function getPrayerPrefs(): PrayerPrefs {
  return getDefaultStore().get(prayerPrefsAtom);
}

export function updatePrayerPrefs(patch: Partial<PrayerPrefs>): PrayerPrefs {
  const store = getDefaultStore();
  const next = normalizePrayerPrefs({ ...store.get(prayerPrefsAtom), ...patch });
  store.set(prayerPrefsAtom, next);
  return next;
}

// ============================================================================
// Pure Solar Astronomical Prayer-Time Computation (PrayTimes / NOAA formula)
// Runs 100% locally offline with ~1-minute accuracy against ISNA/MWL tables.
// ============================================================================

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

function fixAngle(deg: number): number {
  const res = deg % 360;
  return res < 0 ? res + 360 : res;
}

function fixHour(hr: number): number {
  const res = hr % 24;
  return res < 0 ? res + 24 : res;
}

function julianDate(year: number, month: number, day: number): number {
  let y = year;
  let m = month;
  if (m <= 2) {
    y -= 1;
    m += 12;
  }
  const a = Math.floor(y / 100);
  const b = 2 - a + Math.floor(a / 4);
  return Math.floor(365.25 * (y + 4716)) + Math.floor(30.6001 * (m + 1)) + day + b - 1524.5;
}

function sunPosition(jd: number): { decl: number; eqTime: number } {
  const d = jd - 2451545.0;
  const g = fixAngle(357.529 + 0.98560028 * d);
  const q = fixAngle(280.459 + 0.98564736 * d);
  const l = fixAngle(q + 1.915 * Math.sin(g * D2R) + 0.02 * Math.sin(2 * g * D2R));
  const e = 23.439 - 0.00000036 * d;
  const ra = fixAngle(Math.atan2(Math.cos(e * D2R) * Math.sin(l * D2R), Math.cos(l * D2R)) * R2D) / 15;
  const eqTime = q / 15 - fixHour(ra);
  const decl = Math.asin(Math.sin(e * D2R) * Math.sin(l * D2R)) * R2D;
  return { decl, eqTime };
}

function sunAngleTime(jd: number, lat: number, angleDeg: number, direction: "ccw" | "cw"): number {
  const { decl } = sunPosition(jd);
  const noon = midDay(jd);
  const numerator = -Math.sin(angleDeg * D2R) - Math.sin(decl * D2R) * Math.sin(lat * D2R);
  const denominator = Math.cos(decl * D2R) * Math.cos(lat * D2R);
  const cosVal = Math.max(-1, Math.min(1, numerator / denominator));
  const t = (Math.acos(cosVal) * R2D) / 15;
  return noon + (direction === "ccw" ? -t : t);
}

function midDay(jd: number): number {
  const { eqTime } = sunPosition(jd);
  return fixHour(12 - eqTime);
}

function asrTime(jd: number, lat: number, factor: number): number {
  const { decl } = sunPosition(jd);
  const angle = -Math.atan(1 / (factor + Math.tan(Math.abs(lat - decl) * D2R))) * R2D;
  return sunAngleTime(jd, lat, angle, "cw");
}

function toMinuteOfDay(hours: number): number {
  const normalized = fixHour(hours);
  return Math.max(0, Math.min(1439, Math.round(normalized * 60)));
}

function formatHHMM(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(1439, Math.round(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function formatPrayerClock12h(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  const suffix = h < 12 ? "AM" : "PM";
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

/**
 * Resolves the local UTC offset in hours (positive East, negative West — e.g. EST = -5)
 * for a given YYYY-MM-DD date in the current environment timezone (or explicit offset).
 */
function localUtcOffsetHours(isoDate: string, explicitUtcOffsetHours?: number): number {
  if (typeof explicitUtcOffsetHours === "number" && Number.isFinite(explicitUtcOffsetHours)) {
    return explicitUtcOffsetHours;
  }
  const [y, m, d] = isoDate.split("-").map(Number);
  const probe = new Date(y, (m || 1) - 1, d || 1, 12, 0, 0);
  return -probe.getTimezoneOffset() / 60;
}

/**
 * Computes exact local prayer times for a given `YYYY-MM-DD` date using the user's opted-in
 * coordinates, calculation method, and Asr juristic school.
 */
export function computeDailyPrayerTimes(
  prefs: PrayerPrefs,
  isoDate = dateKey(new Date()),
  utcOffsetHours?: number,
): DailyPrayerSchedule {
  const [year, month, day] = isoDate.split("-").map(Number);
  const tz = localUtcOffsetHours(isoDate, utcOffsetHours);
  const jdBase = julianDate(year, month, day) - prefs.longitude / (15 * 24);
  const params = METHOD_PARAMS[prefs.method] ?? METHOD_PARAMS.ISNA;
  const asrFactor = prefs.asrSchool === "Hanafi" ? 2 : 1;

  // Iterative refinement pass (PrayTimes standard) for ~1-minute precision
  let fajrH = sunAngleTime(jdBase + 5 / 24, prefs.latitude, params.fajrAngle, "ccw");
  let sunriseH = sunAngleTime(jdBase + 6 / 24, prefs.latitude, 0.833, "ccw");
  let dhuhrH = midDay(jdBase + 12 / 24);
  let asrH = asrTime(jdBase + 13 / 24, prefs.latitude, asrFactor);
  let maghribH = sunAngleTime(jdBase + 18 / 24, prefs.latitude, 0.833, "cw");
  let ishaH =
    params.ishaMinutes !== undefined
      ? maghribH + params.ishaMinutes / 60
      : sunAngleTime(jdBase + 18 / 24, prefs.latitude, params.ishaAngle ?? 15, "cw");

  // Second pass evaluated at each prayer's refined fraction of day
  fajrH = sunAngleTime(jdBase + fajrH / 24, prefs.latitude, params.fajrAngle, "ccw");
  sunriseH = sunAngleTime(jdBase + sunriseH / 24, prefs.latitude, 0.833, "ccw");
  dhuhrH = midDay(jdBase + dhuhrH / 24);
  asrH = asrTime(jdBase + asrH / 24, prefs.latitude, asrFactor);
  maghribH = sunAngleTime(jdBase + maghribH / 24, prefs.latitude, 0.833, "cw");
  ishaH =
    params.ishaMinutes !== undefined
      ? maghribH + params.ishaMinutes / 60
      : sunAngleTime(jdBase + ishaH / 24, prefs.latitude, params.ishaAngle ?? 15, "cw");

  const shift = tz - prefs.longitude / 15;
  const fajrMin = toMinuteOfDay(fajrH + shift);
  const sunriseMin = toMinuteOfDay(sunriseH + shift);
  const dhuhrMin = toMinuteOfDay(dhuhrH + shift);
  const asrMin = toMinuteOfDay(asrH + shift);
  const maghribMin = toMinuteOfDay(maghribH + shift);
  const ishaMin = toMinuteOfDay(ishaH + shift);

  return {
    date: isoDate,
    city: prefs.cityLabel,
    method: prefs.method,
    fajr: formatHHMM(fajrMin),
    sunrise: formatHHMM(sunriseMin),
    dhuhr: formatHHMM(dhuhrMin),
    asr: formatHHMM(asrMin),
    maghrib: formatHHMM(maghribMin),
    isha: formatHHMM(ishaMin),
    minutes: {
      fajr: fajrMin,
      sunrise: sunriseMin,
      dhuhr: dhuhrMin,
      asr: asrMin,
      maghrib: maghribMin,
      isha: ishaMin,
    },
  };
}

/**
 * Returns the next upcoming salah (name + HH:mm) after `nowMinutes`, or null after Isha.
 */
export function nextUpcomingPrayer(
  schedule: DailyPrayerSchedule,
  nowMinutes: number,
): { name: "Fajr" | "Dhuhr" | "Asr" | "Maghrib" | "Isha"; time: string; minute: number } | null {
  const ordered: Array<{ name: "Fajr" | "Dhuhr" | "Asr" | "Maghrib" | "Isha"; time: string; minute: number }> = [
    { name: "Fajr", time: schedule.fajr, minute: schedule.minutes.fajr },
    { name: "Dhuhr", time: schedule.dhuhr, minute: schedule.minutes.dhuhr },
    { name: "Asr", time: schedule.asr, minute: schedule.minutes.asr },
    { name: "Maghrib", time: schedule.maghrib, minute: schedule.minutes.maghrib },
    { name: "Isha", time: schedule.isha, minute: schedule.minutes.isha },
  ];
  return ordered.find((p) => p.minute > nowMinutes) ?? null;
}

/**
 * Protected 15-minute salah windows for a given date when the user opted into prayer anchors.
 */
export function prayerProtectionIntervals(
  prefs: PrayerPrefs,
  isoDate: string,
  utcOffsetHours?: number,
): Array<{ name: "Fajr" | "Dhuhr" | "Asr" | "Maghrib" | "Isha"; start: number; end: number }> {
  if (!prefs.enabled || !prefs.protectWindows) return [];
  const s = computeDailyPrayerTimes(prefs, isoDate, utcOffsetHours);
  const items: Array<{ name: "Fajr" | "Dhuhr" | "Asr" | "Maghrib" | "Isha"; m: number }> = [
    { name: "Fajr", m: s.minutes.fajr },
    { name: "Dhuhr", m: s.minutes.dhuhr },
    { name: "Asr", m: s.minutes.asr },
    { name: "Maghrib", m: s.minutes.maghrib },
    { name: "Isha", m: s.minutes.isha },
  ];
  return items.map(({ name, m }) => ({ name, start: m, end: Math.min(1440, m + 15) }));
}
