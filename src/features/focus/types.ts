export type FocusSessionStatus = "running" | "paused" | "completed";

export type AmbienceSoundId = "rain" | "rain_fire" | "brown" | "fireplace" | "forest";

export type DeepWorkAppliedState = {
  appliedFocusMode: boolean;
  priorFocusMode: "on" | "off";
  focusModeOverridden?: boolean;
  startedAmbience: boolean;
  ambienceSound?: AmbienceSoundId;
  ambienceOverridden?: boolean;
};

export type FocusSessionContext = {
  sourcePageId?: string;
  categoryId?: string;
  goalId?: string;
  taskId?: string;
  taskTitle?: string;
};

export type FocusSession = FocusSessionContext & {
  id: string;
  version: number;
  status: FocusSessionStatus;
  plannedMinutes: number;
  plannedMs: number;
  startedAt: number;
  resumedAt: number | null;
  accumulatedMs: number;
  completedAt: number | null;
  completedDateKey: string | null;
  endedEarly: boolean;
  loggedEntryId?: string;
  loggedGoalId?: string;
  loggedMinutes?: number;
  loggedDateKey?: string;
  loggedAt?: number;
  undoneAt?: number;
  deepWork?: DeepWorkAppliedState;
};

export type FocusPrefs = {
  lastDurationMinutes: number;
  chimeEnabled: boolean;
};

export const FOCUS_PRESET_MINUTES = [25, 45, 60] as const;
export const FOCUS_MIN_MINUTES = 1;
export const FOCUS_MAX_MINUTES = 180;

export const FOCUS_STORAGE_KEYS = {
  SESSION: "sp:focus:session",
  PREFS: "sp:focus:prefs",
  CLAIM: "sp:focus:claim",
  LEDGER: "sp:focus:ledger",
  AMBIENCE: "sp:focus:ambience",
  DEEP_WORK: "sp:focus:deepwork",
} as const;

export const DEFAULT_FOCUS_PREFS: FocusPrefs = {
  lastDurationMinutes: 25,
  chimeEnabled: false,
};

export function isValidDurationMinutes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= FOCUS_MIN_MINUTES &&
    value <= FOCUS_MAX_MINUTES
  );
}

export function parseDurationInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return isValidDurationMinutes(parsed) ? parsed : null;
}

export function focusEntryIdForSession(sessionId: string): string {
  // Postgres goal_entries.id is text with char_length BETWEEN 1 AND 128.
  return `focus:${sessionId}`.slice(0, 128);
}
