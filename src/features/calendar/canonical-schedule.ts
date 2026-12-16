import type { Document } from "../../utils/atoms/multi-document";
import { resolveTimes } from "./local-time";
import { scheduledBlocks, timeRange } from "./schedule";
import { DAY, REMINDER_OPTIONS, type Block } from "./timeline";

export type DefaultReminderSetting = "off" | 0 | 5 | 10 | 15 | 30;

export type CanonicalScheduleBlock = {
  ownerId: string;
  blockId: string;
  source: "paper" | "manual" | "retained";
  taskId?: string;
  documentId?: string;
  title: string;
  exportTitle: string;
  date: string;
  startMinute: number;
  endMinute: number;
  startAtMs: number;
  endAtMs: number;
  timeZone: string;
  /** null means explicit Off; 0/5/10/15/30 means minutes before start */
  effectiveReminderMinutes: number | null;
  /** true when linked task is completed or page is trashed -> cancels future reminders */
  cancelled: boolean;
  /** Deterministic content/time/reminder fingerprint for change detection & coalescing */
  contentHash: string;
};

export function normalizeReminderMinutes(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "off" || value === -1) return null;
  const num = typeof value === "number" ? value : Number(value);
  if ((REMINDER_OPTIONS as readonly number[]).includes(num)) return num;
  return undefined;
}

export function resolveEffectiveReminder(
  blockOverride: number | null | undefined,
  defaultSetting: DefaultReminderSetting,
): number | null {
  const normalizedOverride = normalizeReminderMinutes(blockOverride);
  if (normalizedOverride !== undefined) return normalizedOverride;
  return defaultSetting === "off" ? null : defaultSetting;
}

/**
 * Formats an epoch instant as an RFC3339 timestamp with explicit offset or UTC Z.
 * Google Calendar v3 accepts RFC3339 instants paired with an IANA `timeZone` field so
 * recurring/travel/DST display stays anchored to the exact physical instant and zone.
 */
export function toRfc3339Instant(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

function resolveBlockInstants(block: Block): { startAtMs: number; endAtMs: number } | null {
  // Prefer explicitly stamped instants if finite and valid (preserves travel & DST choices!)
  if (
    typeof block.startAt === "number" &&
    typeof block.endAt === "number" &&
    Number.isFinite(block.startAt) &&
    Number.isFinite(block.endAt) &&
    block.endAt > block.startAt &&
    block.endAt - block.startAt <= DAY * 60_000 + 3_600_000
  ) {
    return { startAtMs: block.startAt, endAtMs: block.endAt };
  }

  const resolved = resolveTimes(block);
  if (resolved.valid && resolved.startAt !== undefined && resolved.endAt !== undefined) {
    return { startAtMs: resolved.startAt, endAtMs: resolved.endAt };
  }

  // Fallback for repeated fall-back wall times where user hasn't picked occurrence yet:
  // deterministically pick the first valid occurrence so scheduling never silently drops.
  if (resolved.starts.length > 0 && resolved.ends.length > 0) {
    const startAt = block.startAt !== undefined && resolved.starts.includes(block.startAt)
      ? block.startAt
      : resolved.starts[0];
    const endAt =
      (block.endAt !== undefined && resolved.ends.includes(block.endAt) ? block.endAt : undefined) ??
      resolved.ends.find((e) => e > startAt);
    if (endAt !== undefined && endAt > startAt) {
      return { startAtMs: startAt, endAtMs: endAt };
    }
  }

  return null;
}

function stableHash(parts: Array<string | number | boolean | null | undefined>): string {
  const raw = parts.map((p) => String(p ?? "")).join("|");
  let h = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    h ^= raw.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/**
 * Reconciles a SINGLE canonical schedule across:
 * - Active pages' typed time ranges (`Walk @6am - @7am` -> `paper:<taskId>`)
 * - Active pages' retained blocks (`retainedBlocks`)
 * - Manual / drag-created blocks (`calendar_blocks` in IndexedDB)
 *
 * Invariants:
 * - Ignores unscheduled tasks (no valid time range / date).
 * - Excludes trashed pages' tasks cleanly (so trashing a page cancels future reminders).
 * - Deduplicates linked manual vs paper blocks by `taskId` so a task NEVER exports twice.
 * - Marks blocks linked to completed tasks as `cancelled: true` so future reminders are removed
 *   immediately on early completion and restored once on undo.
 * - Preserves IANA timeZone and exact physical instants across travel, DST gaps, repeated hours,
 *   and overnight ranges (`end > 1440`).
 * - Never includes note body or goal logs; respects `privateTitles`.
 */
export function reconcileCanonicalSchedule(input: {
  ownerId: string;
  pages: Document[];
  manualBlocks: Block[];
  defaultReminder: DefaultReminderSetting;
  privateTitles: boolean;
  fallbackTimeZone?: string;
}): CanonicalScheduleBlock[] {
  const activePages = input.pages.filter((p) => typeof p.trashedAt !== "number");
  const fallbackZone = input.fallbackTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  const taskMap = new Map<string, { title: string; checked: boolean; documentId: string }>();
  const completedTaskIds = new Set<string>();
  const retainedOwnerMap = new Map<string, string>();

  for (const page of activePages) {
    for (const task of page.tasks ?? []) {
      taskMap.set(task.id, { title: task.title, checked: Boolean(task.checked), documentId: page.id });
      if (task.checked) completedTaskIds.add(task.id);
    }
    for (const doneId of Object.keys(page.completed ?? {})) {
      completedTaskIds.add(doneId);
    }
    for (const blockId of Object.keys(page.retainedBlocks ?? {})) {
      retainedOwnerMap.set(blockId, page.id);
    }
  }

  const byBlockId = new Map<string, CanonicalScheduleBlock>();
  const claimedTaskIds = new Set<string>();

  const registerBlock = (block: Block, source: "paper" | "manual" | "retained", documentId?: string) => {
    const instants = resolveBlockInstants(block);
    if (!instants) return; // Ignore DST gap / unresolvable / invalid blocks

    const linkedTask = block.taskId ? taskMap.get(block.taskId) : undefined;
    const rawTitle = linkedTask ? (timeRange(linkedTask.title)?.title ?? linkedTask.title) : block.title;
    const cleanTitle = rawTitle.trim() || "Scheduled block";
    const exportTitle = input.privateTitles ? "Scheduled block" : cleanTitle;
    const cancelled = Boolean(block.taskId && completedTaskIds.has(block.taskId));
    const timeZone = block.zone || fallbackZone;
    const effectiveReminderMinutes = cancelled
      ? null
      : resolveEffectiveReminder(block.reminderMinutes, input.defaultReminder);

    const canonical: CanonicalScheduleBlock = {
      ownerId: input.ownerId,
      blockId: block.id,
      source,
      taskId: block.taskId,
      documentId,
      title: cleanTitle,
      exportTitle,
      date: block.date,
      startMinute: block.start,
      endMinute: block.end,
      startAtMs: instants.startAtMs,
      endAtMs: instants.endAtMs,
      timeZone,
      effectiveReminderMinutes,
      cancelled,
      contentHash: stableHash([
        input.ownerId,
        block.id,
        exportTitle,
        block.date,
        block.start,
        block.end,
        instants.startAtMs,
        instants.endAtMs,
        timeZone,
        effectiveReminderMinutes,
        cancelled,
      ]),
    };

    byBlockId.set(block.id, canonical);
    if (block.taskId) claimedTaskIds.add(block.taskId);
  };

  // 1. Paper-scheduled tasks and retained blocks from active pages
  const paperAndRetained = scheduledBlocks(activePages);
  for (const block of paperAndRetained) {
    const isRetained = retainedOwnerMap.has(block.id) && !(block.taskId && taskMap.has(block.taskId));
    const docId = isRetained
      ? retainedOwnerMap.get(block.id)
      : block.taskId
        ? taskMap.get(block.taskId)?.documentId
        : undefined;
    registerBlock(block, isRetained ? "retained" : "paper", docId);
  }

  // 2. Manual & drag-created calendar blocks (deduplicating any taskId already scheduled via paper:<taskId>)
  for (const block of input.manualBlocks) {
    if (block.taskId && claimedTaskIds.has(block.taskId)) {
      continue; // Paper typed schedule is canonical for this taskId — prevent duplicate event!
    }
    const docId = block.taskId ? taskMap.get(block.taskId)?.documentId : undefined;
    registerBlock(block, "manual", docId);
  }

  return Array.from(byBlockId.values()).sort(
    (a, b) => a.startAtMs - b.startAtMs || a.blockId.localeCompare(b.blockId),
  );
}

export function countFutureExportableEvents(blocks: CanonicalScheduleBlock[], nowMs = Date.now()): number {
  return blocks.filter((b) => !b.cancelled && b.endAtMs > nowMs).length;
}
