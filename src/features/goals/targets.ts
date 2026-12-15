import { asDay, shift } from "../calendar/timeline";
import { dateKey } from "../pages/navigation";
import type { Goal, TargetPeriod, TargetVersion } from "./model";

export type { TargetPeriod, TargetVersion };

export type TargetChangeOptions = {
  period: TargetPeriod;
  /** Positive finite number to set/update a target, or undefined to stop/clear it. */
  amount?: number;
  /** When true, applies only to the single effective period (`to = from`). Defaults to false (recurring). */
  oneTime?: boolean;
  /** Whether the change takes effect in the current period or the next period. */
  effective: "current" | "next";
  /** Reference local civil date (`YYYY-MM-DD`). */
  today: string;
  /** Optional ID factory for deterministic testing. */
  makeId?: () => string;
};

/**
 * Returns the canonical start key (`YYYY-MM-DD`) of the calendar period containing `date`:
 * Monday for `"weekly"` and the first of the month (`YYYY-MM-01`) for `"monthly"`.
 */
export function periodStart(date: string, period: TargetPeriod): string {
  if (period === "monthly") return `${date.slice(0, 7)}-01`;
  return shift(date, -((asDay(date).getDay() + 6) % 7));
}

/** Returns the inclusive final civil date (`YYYY-MM-DD`) of the period containing `date`. */
export function periodEnd(date: string, period: TargetPeriod): string {
  if (period === "weekly") return shift(periodStart(date, "weekly"), 6);
  const [year, month] = date.split("-").map(Number);
  return dateKey(new Date(year, month, 0));
}

/** Returns the canonical start key of the period immediately following the one containing `date`. */
export function nextPeriod(date: string, period: TargetPeriod): string {
  const start = periodStart(date, period);
  if (period === "weekly") return shift(start, 7);
  const [year, month] = start.split("-").map(Number);
  return dateKey(new Date(year, month, 1));
}

/** Returns the canonical start key of the period immediately preceding the one containing `date`. */
export function prevPeriod(date: string, period: TargetPeriod): string {
  const start = periodStart(date, period);
  if (period === "weekly") return shift(start, -7);
  const [year, month] = start.split("-").map(Number);
  return dateKey(new Date(year, month - 2, 1));
}

/** Formats the inclusive calendar date range for the period containing `date`. */
export function periodRangeLabel(date: string, period: TargetPeriod): string {
  const startKey = periodStart(date, period);
  const endKey = periodEnd(date, period);
  const startDate = asDay(startKey);
  const endDate = asDay(endKey);
  const sameYear = startDate.getFullYear() === endDate.getFullYear();
  const startText = startDate.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
  const endText = endDate.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  return `${startText} – ${endText}`;
}

function versionsFor(goal: Goal, period: TargetPeriod): TargetVersion[] {
  return (goal.targetHistory ?? [])
    .filter((v) => v.period === period && Number.isFinite(v.amount) && v.amount > 0)
    .sort((a, b) => a.from.localeCompare(b.from));
}

/**
 * Returns the explicit `TargetVersion` covering `date` for `period`, if `goal.targetHistory`
 * contains a matching entry.
 */
export function targetVersionFor(goal: Goal, period: TargetPeriod, date: string): TargetVersion | undefined {
  const key = periodStart(date, period);
  const matches = versionsFor(goal, period).filter((v) => v.from <= key && (!v.to || key <= v.to));
  return matches.at(-1);
}

/**
 * Returns the earliest scheduled future `TargetVersion` starting after the period containing `date`.
 */
export function upcomingTargetFor(goal: Goal, period: TargetPeriod, date: string): TargetVersion | undefined {
  const key = periodStart(date, period);
  return versionsFor(goal, period).find((v) => v.from > key);
}

/**
 * Resolves the effective target amount for `goal` and `period` on local civil `date` (`YYYY-MM-DD`).
 *
 * - When `goal.targetHistory` contains versions for `period`, history is authoritative:
 *   periods before the first known start, after a one-time expiry, or in unscheduled gaps
 *   return `undefined` rather than inventing historical targets.
 * - When `goal.targetHistory` has no versions for `period`, falls back to the legacy
 *   recurring `goal.weekly` / `goal.monthly` field.
 */
export function targetFor(goal: Goal, period: TargetPeriod, date: string): number | undefined {
  const versions = versionsFor(goal, period);
  if (versions.length > 0) {
    return targetVersionFor(goal, period, date)?.amount;
  }
  const legacy = goal[period];
  return typeof legacy === "number" && Number.isFinite(legacy) && legacy > 0 ? legacy : undefined;
}

/**
 * Returns true if any two versions for the same goal and period overlap in effective range.
 */
export function hasOverlappingTargets(versions: TargetVersion[]): boolean {
  const grouped = new Map<string, TargetVersion[]>();
  for (const v of versions) {
    const key = `${v.goalId}:${v.period}`;
    const list = grouped.get(key) ?? [];
    list.push(v);
    grouped.set(key, list);
  }
  for (const list of grouped.values()) {
    const sorted = [...list].sort((a, b) => a.from.localeCompare(b.from));
    for (let i = 0; i < sorted.length; i++) {
      const current = sorted[i];
      if (current.to && current.to < current.from) return true;
      const next = sorted[i + 1];
      if (next && (!current.to || current.to >= next.from)) return true;
    }
  }
  return false;
}

/**
 * Applies a target addition, edit, one-time expiry, or removal without overlapping versions
 * or rewriting closed historical periods. Also keeps legacy `weekly`/`monthly` fields synced
 * for recurring targets.
 */
export function applyTargetChange(goal: Goal, options: TargetChangeOptions): Goal {
  const { period, amount, oneTime = false, effective, today } = options;
  const makeId = options.makeId ?? (() => crypto.randomUUID());
  const currentStart = periodStart(today, period);
  const effectiveStart = effective === "next" ? nextPeriod(today, period) : currentStart;
  const beforeEffective = prevPeriod(effectiveStart, period);

  const otherVersions = (goal.targetHistory ?? []).filter((v) => v.period !== period);
  let periodVersions = versionsFor(goal, period);

  // Preserve the current period's legacy target when scheduling a next-period change
  // on a goal that previously only had a legacy recurring field.
  const legacyAmount = goal[period];
  if (
    periodVersions.length === 0 &&
    effective === "next" &&
    typeof legacyAmount === "number" &&
    Number.isFinite(legacyAmount) &&
    legacyAmount > 0
  ) {
    periodVersions = [
      {
        id: makeId(),
        goalId: goal.id,
        period,
        amount: legacyAmount,
        from: currentStart,
        to: currentStart,
      },
    ];
  }

  let reusedId: string | undefined;
  const preserved: TargetVersion[] = [];
  for (const version of periodVersions) {
    if (version.from >= effectiveStart) {
      if (version.from === effectiveStart && !reusedId) reusedId = version.id;
      continue;
    }
    if (!version.to || version.to >= effectiveStart) {
      preserved.push({ ...version, to: beforeEffective });
    } else {
      preserved.push(version);
    }
  }

  const validAmount = typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? amount : undefined;
  if (validAmount !== undefined) {
    const nextVersion: TargetVersion = {
      id: reusedId ?? makeId(),
      goalId: goal.id,
      period,
      amount: validAmount,
      from: effectiveStart,
    };
    if (oneTime) nextVersion.to = effectiveStart;
    preserved.push(nextVersion);
  }

  preserved.sort((a, b) => a.from.localeCompare(b.from));

  // Keep legacy recurring field synchronized with the latest open-ended recurring version.
  const recurring = [...preserved].reverse().find((v) => !v.to);
  const nextHistory = [...otherVersions, ...preserved];

  return {
    ...goal,
    [period]: recurring?.amount,
    targetHistory: nextHistory.length > 0 ? nextHistory : undefined,
  };
}
