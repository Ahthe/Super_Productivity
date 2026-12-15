import { atom, getDefaultStore } from "jotai";
import { storage as openCalendarDB } from "../calendar/storage";
import { notifyLocalSyncChange, runWithoutSyncEcho } from "../sync/events";
import { scope, scoped } from "../sync/scope";
import type { Done } from "./tasks";

export const HISTORICAL_ACTIVITY_KEY = "sp:guest:historical-activity";

/**
 * Minimal, privacy-safe completion record preserved after a source page is permanently
 * deleted. Intentionally stores zero note content and zero private task text while
 * preserving earned daily/category streaks and Completion/Consistency goal progress.
 */
export type DurableCompletionRecord = {
  /** Stable task identifier (matches `doc.completed[taskId]`) for exact deduplication. */
  id: string;
  /** Local earned date (`YYYY-MM-DD`). */
  date: string;
  /** Original category ID, if linked. */
  categoryId?: string;
  /** Original goal ID, if linked. */
  goalId?: string;
};

export function isValidHistoricalRecord(raw: unknown): raw is DurableCompletionRecord {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || r.id.length === 0 || r.id.length > 128) return false;
  if (typeof r.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) return false;
  if (r.categoryId !== undefined && typeof r.categoryId !== "string") return false;
  if (r.goalId !== undefined && typeof r.goalId !== "string") return false;
  return true;
}

export function sanitizeHistoricalRecord(raw: DurableCompletionRecord): DurableCompletionRecord {
  const clean: DurableCompletionRecord = {
    id: raw.id,
    date: raw.date,
  };
  if (raw.categoryId) clean.categoryId = raw.categoryId;
  if (raw.goalId) clean.goalId = raw.goalId;
  return clean;
}

export function readHistoricalActivity(workspaceScope = scope): DurableCompletionRecord[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(scoped(HISTORICAL_ACTIVITY_KEY, workspaceScope));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const byId = new Map<string, DurableCompletionRecord>();
    for (const item of parsed) {
      if (isValidHistoricalRecord(item)) {
        byId.set(item.id, sanitizeHistoricalRecord(item));
      }
    }
    return [...byId.values()];
  } catch {
    return [];
  }
}

export function writeHistoricalActivity(records: DurableCompletionRecord[], workspaceScope = scope): void {
  if (typeof localStorage === "undefined") return;
  const deduped = new Map<string, DurableCompletionRecord>();
  for (const rec of records) {
    if (isValidHistoricalRecord(rec)) {
      deduped.set(rec.id, sanitizeHistoricalRecord(rec));
    }
  }
  localStorage.setItem(scoped(HISTORICAL_ACTIVITY_KEY, workspaceScope), JSON.stringify([...deduped.values()]));
}

const baseHistoricalActivityAtom = atom<DurableCompletionRecord[]>(readHistoricalActivity());

export const historicalActivityAtom = atom(
  (get) => get(baseHistoricalActivityAtom),
  (_get, set, next: DurableCompletionRecord[]) => {
    const deduped = new Map<string, DurableCompletionRecord>();
    for (const rec of next) {
      if (isValidHistoricalRecord(rec)) {
        deduped.set(rec.id, sanitizeHistoricalRecord(rec));
      }
    }
    const list = [...deduped.values()];
    writeHistoricalActivity(list);
    set(baseHistoricalActivityAtom, list);
  },
);

/**
 * Extracts minimal privacy-safe completion records from a page's `completed` map
 * right before permanent deletion, deduplicated strictly by stable task ID.
 */
export function preserveHistoricalActivityForPermanentDelete(
  completed: Record<string, Done> | undefined,
): DurableCompletionRecord[] {
  if (!completed) return [];
  const entries = Object.entries(completed);
  if (!entries.length) return [];

  const store = getDefaultStore();
  const existing = store.get(baseHistoricalActivityAtom);
  const byId = new Map(existing.map((r) => [r.id, r]));
  const added: DurableCompletionRecord[] = [];

  for (const [taskId, done] of entries) {
    if (!taskId || !done || !/^\d{4}-\d{2}-\d{2}$/.test(done.date)) continue;
    const nextRec: DurableCompletionRecord = sanitizeHistoricalRecord({
      id: taskId,
      date: done.date,
      categoryId: done.categoryId,
      goalId: done.goalId,
    });
    const prev = byId.get(taskId);
    if (
      !prev ||
      prev.date !== nextRec.date ||
      prev.categoryId !== nextRec.categoryId ||
      prev.goalId !== nextRec.goalId
    ) {
      byId.set(taskId, nextRec);
      added.push(nextRec);
    }
  }

  if (added.length > 0) {
    const merged = [...byId.values()];
    writeHistoricalActivity(merged);
    store.set(baseHistoricalActivityAtom, merged);
    for (const rec of added) {
      notifyLocalSyncChange({
        entityType: "historical_activity",
        entityId: rec.id,
        action: "upsert",
        payload: rec as unknown as Record<string, unknown>,
      });
    }
  }
  return added;
}

export async function mergeRemoteHistoricalActivity(incoming: DurableCompletionRecord[]): Promise<void> {
  if (!incoming.length) return;
  await runWithoutSyncEcho(() => {
    const store = getDefaultStore();
    const byId = new Map(store.get(baseHistoricalActivityAtom).map((r) => [r.id, r]));
    let changed = false;
    for (const rec of incoming) {
      if (!isValidHistoricalRecord(rec)) continue;
      const clean = sanitizeHistoricalRecord(rec);
      const prev = byId.get(clean.id);
      if (!prev || prev.date !== clean.date || prev.categoryId !== clean.categoryId || prev.goalId !== clean.goalId) {
        byId.set(clean.id, clean);
        changed = true;
      }
    }
    if (changed) {
      const merged = [...byId.values()];
      writeHistoricalActivity(merged);
      store.set(baseHistoricalActivityAtom, merged);
    }
  });
}

export async function removeRemoteHistoricalActivity(id: string): Promise<void> {
  await runWithoutSyncEcho(() => {
    const store = getDefaultStore();
    const current = store.get(baseHistoricalActivityAtom);
    const next = current.filter((r) => r.id !== id);
    if (next.length !== current.length) {
      writeHistoricalActivity(next);
      store.set(baseHistoricalActivityAtom, next);
    }
  });
}

/**
 * Detaches `taskId` from stored calendar blocks belonging to a permanently deleted page so
 * calendar time blocks remain readable as standalone blocks without broken task/paper links.
 */
export async function detachCalendarBlocksForTasks(taskIds: Set<string>): Promise<void> {
  if (taskIds.size === 0 || typeof indexedDB === "undefined") return;
  try {
    const db = await openCalendarDB();
    const updated: Array<Record<string, unknown>> = [];
    try {
      const all = await db.getAll("blocks");
      const affected = all.filter((b) => b.taskId && taskIds.has(b.taskId));
      if (!affected.length) return;
      const tx = db.transaction("blocks", "readwrite");
      for (const block of affected) {
        const detached = { ...block, taskId: undefined };
        await tx.store.put(detached);
        updated.push(detached as unknown as Record<string, unknown>);
      }
      await tx.done;
    } finally {
      db.close();
    }
    for (const block of updated) {
      notifyLocalSyncChange({
        entityType: "calendar_block",
        entityId: String(block.id),
        action: "upsert",
        payload: block,
      });
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("sp-calendar-change"));
    }
  } catch {
    // Calendar DB unavailable; non-fatal
  }
}
