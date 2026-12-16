import { scoped } from "../../features/sync/scope";
import { notifyLocalSyncChange, runWithoutSyncEcho } from "../../features/sync/events";
import { atom, getDefaultStore } from "jotai";
import { dateKey, dayLabel } from "../../features/pages/navigation";
import {
  readWorkspacePages,
  persistWorkspacePages,
  replaceSyncedPages,
  readDirtySyncMarkers,
} from "../../features/pages/repository";
import {
  detachCalendarBlocksForTasks,
  preserveHistoricalActivityForPermanentDelete,
} from "../../features/goals/historical-activity";
import { LOCAL_STORAGE_KEYS } from "../constants";

export type Document = {
  retainedBlocks?: Record<string, import("../../features/calendar/timeline").Block>;
  scheduleInstants?: Record<
    string,
    { startAt?: number; endAt?: number; zone?: string; reminderMinutes?: number | null }
  >;
  scheduleDates?: Record<string, string>;
  modules?: import("../../features/modules/registry").Module[];
  tasks?: import("../../features/goals/tasks").Task[];
  completed?: Record<string, import("../../features/goals/tasks").Done>;
  id: string;
  content: string;
  lastModified: number;
  version?: string;
  dateKey?: string;
  title?: string;
  pinned?: boolean;
  /** Epoch ms when moved to recoverable Trash; undefined for live pages. */
  trashedAt?: number;
  /** Original daily dateKey preserved while trashed so live daily uniqueness stays free. */
  trashedDateKey?: string;
};

const pages = atom<Document[]>([]);
const trashedPages = atom<Document[]>([]);
const current = atom("");
export const saveStatusAtom = atom<"saving" | "error" | "saved">("saved");
const store = getDefaultStore();
let writes = 0;
let generation = 0;
let channel: BroadcastChannel | undefined;
const activeKey = scoped("sp:active-page");

// Serialized coalescing write queue prevents overlapping IndexedDB transactions during
// rapid typing bursts while keeping single/structural edits immediately durable.
let writeInFlight = false;
let committedActive: Document[] | null = null;
let committedTrashed: Document[] | null = null;
let pendingActive: Document[] | null = null;
let pendingTrashed: Document[] | null = null;
let idleWaiters: Array<() => void> = [];

function resolveIdleWaiters() {
  if (writeInFlight || pendingActive || pendingTrashed) return;
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const resolve of waiters) resolve();
}

export function waitForLocalWritesIdle(): Promise<void> {
  if (!writeInFlight && !pendingActive && !pendingTrashed) return Promise.resolve();
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
  });
}

// Cached activity-only projection spanning BOTH active and trashed documents so:
// 1. Typing plain prose never re-renders inline heatmaps or dashboards.
// 2. Moving a page to Trash never silently erases legitimate historical activity.
let cachedActivityDocs: Document[] = [];
export const completedActivityDocsAtom = atom((get) => {
  const active = get(pages);
  const trashed = get(trashedPages);
  const combinedLen = active.length + trashed.length;
  if (combinedLen === cachedActivityDocs.length) {
    let same = true;
    for (let i = 0; i < active.length; i++) {
      if (active[i].id !== cachedActivityDocs[i].id || active[i].completed !== cachedActivityDocs[i].completed) {
        same = false;
        break;
      }
    }
    if (same) {
      for (let i = 0; i < trashed.length; i++) {
        const idx = active.length + i;
        if (trashed[i].id !== cachedActivityDocs[idx].id || trashed[i].completed !== cachedActivityDocs[idx].completed) {
          same = false;
          break;
        }
      }
    }
    if (same) return cachedActivityDocs;
  }
  cachedActivityDocs = [...active, ...trashed];
  return cachedActivityDocs;
});

// Cached task/schedule projection so inline Calendar/Agenda modules never recompute or
// re-render on ordinary plain-prose typing that doesn't change tasks or schedule metadata.
let cachedScheduledDocs: Document[] = [];
export const scheduledTaskDocsAtom = atom((get) => {
  const active = get(pages);
  if (active.length === cachedScheduledDocs.length) {
    let same = true;
    for (let i = 0; i < active.length; i++) {
      const a = active[i];
      const b = cachedScheduledDocs[i];
      if (
        a.id !== b.id ||
        a.tasks !== b.tasks ||
        a.completed !== b.completed ||
        a.scheduleDates !== b.scheduleDates ||
        a.scheduleInstants !== b.scheduleInstants ||
        a.retainedBlocks !== b.retainedBlocks ||
        a.dateKey !== b.dateKey
      ) {
        same = false;
        break;
      }
    }
    if (same) return cachedScheduledDocs;
  }
  cachedScheduledDocs = active;
  return cachedScheduledDocs;
});

function drainWriteQueue() {
  if (writeInFlight || (!pendingActive && !pendingTrashed) || !committedActive || !committedTrashed) {
    resolveIdleWaiters();
    return;
  }
  if (store.get(saveStatusAtom) === "error") {
    pendingActive = null;
    pendingTrashed = null;
    resolveIdleWaiters();
    return;
  }
  const beforeActive = committedActive;
  const beforeTrashed = committedTrashed;
  const afterActive = pendingActive ?? beforeActive;
  const afterTrashed = pendingTrashed ?? beforeTrashed;
  pendingActive = null;
  pendingTrashed = null;
  writeInFlight = true;
  writes++;
  if (store.get(saveStatusAtom) !== "saving") store.set(saveStatusAtom, "saving");

  void persistWorkspacePages(beforeActive, afterActive, beforeTrashed, afterTrashed)
    .then(
      (result) => {
        committedActive = afterActive;
        committedTrashed = afterTrashed;
        channel?.postMessage("saved");

        const beforeAll = new Map([...beforeActive, ...beforeTrashed].map((d) => [d.id, d]));
        const afterAll = [...afterActive, ...afterTrashed];
        const afterAllIds = new Set(afterAll.map((d) => d.id));
        const durableGen = result?.generation;

        for (const doc of afterAll) {
          if (beforeAll.get(doc.id) !== doc) {
            const key = `document:${doc.id}`;
            notifyLocalSyncChange({
              entityType: "document",
              entityId: doc.id,
              action: "upsert",
              payload: doc as unknown as Record<string, unknown>,
              localVersion: result?.markerVersions[key] ?? doc.version,
              localGeneration: durableGen,
              debounced: typeof doc.trashedAt !== "number",
            });
          }
        }
        // Only emit irreversible `delete` tombstones for documents permanently removed from BOTH active and trash
        for (const [id] of beforeAll) {
          if (!afterAllIds.has(id)) {
            const key = `document:${id}`;
            notifyLocalSyncChange({
              entityType: "document",
              entityId: id,
              action: "delete",
              payload: { id },
              localVersion: result?.markerVersions[key],
              localGeneration: durableGen,
            });
          }
        }
        const reordered =
          afterActive.length !== beforeActive.length || afterActive.some((d, i) => beforeActive[i]?.id !== d.id);
        if (reordered) {
          const orderKey = "document_order:order";
          notifyLocalSyncChange({
            entityType: "document_order",
            entityId: "order",
            action: "upsert",
            payload: { orderedIds: afterActive.map((d) => d.id) },
            localVersion: result?.markerVersions[orderKey],
            localGeneration: durableGen,
          });
        }
      },
      async (err) => {
        // Recover gracefully when two tabs of the same account edit concurrently
        if (err instanceof Error && err.message.includes("Another tab changed these pages")) {
          try {
            const latest = await readWorkspacePages();
            const beforeAll = new Map([...beforeActive, ...beforeTrashed].map((d) => [d.id, d]));
            const localEditedActive = afterActive.filter((d) => beforeAll.get(d.id) !== d);
            const mergedActive = latest.active.map(
              (doc) => localEditedActive.find((edited) => edited.id === doc.id) ?? doc,
            );
            for (const added of localEditedActive) {
              if (!mergedActive.some((d) => d.id === added.id)) mergedActive.push(added);
            }
            const retryRes = await persistWorkspacePages(latest.active, mergedActive, latest.trashed, latest.trashed);
            committedActive = mergedActive;
            committedTrashed = latest.trashed;
            store.set(pages, mergedActive);
            store.set(trashedPages, latest.trashed);
            channel?.postMessage("saved");
            const durableGen = retryRes?.generation;
            for (const doc of localEditedActive) {
              const key = `document:${doc.id}`;
              notifyLocalSyncChange({
                entityType: "document",
                entityId: doc.id,
                action: "upsert",
                payload: doc as unknown as Record<string, unknown>,
                localVersion: retryRes?.markerVersions[key] ?? doc.version,
                localGeneration: durableGen,
                debounced: true,
              });
            }
            return;
          } catch {
            // Fall through to save error status
          }
        }
        store.set(saveStatusAtom, "error");
      },
    )
    .finally(() => {
      writes--;
      writeInFlight = false;
      if ((pendingActive || pendingTrashed) && store.get(saveStatusAtom) !== "error") {
        drainWriteQueue();
      } else {
        if (!writes && store.get(saveStatusAtom) !== "error") {
          store.set(saveStatusAtom, "saved");
        }
        resolveIdleWaiters();
      }
    });
}

function commitWorkspaceChange(nextActive: Document[], nextTrashed: Document[]) {
  const beforeActive = store.get(pages);
  const beforeTrashed = store.get(trashedPages);
  const activeChanged = nextActive !== beforeActive;
  const trashedChanged = nextTrashed !== beforeTrashed;
  if (!activeChanged && !trashedChanged) return;

  const known = new Set([...beforeActive, ...beforeTrashed]);
  const stampedActive = activeChanged
    ? nextActive.map((doc) => (known.has(doc) ? doc : { ...doc, version: crypto.randomUUID() }))
    : beforeActive;
  const stampedTrashed = trashedChanged
    ? nextTrashed.map((doc) => (known.has(doc) ? doc : { ...doc, version: crypto.randomUUID() }))
    : beforeTrashed;

  if (activeChanged) store.set(pages, stampedActive);
  if (trashedChanged) store.set(trashedPages, stampedTrashed);
  generation++;

  if (store.get(saveStatusAtom) === "error") return;
  if (!committedActive) committedActive = beforeActive;
  if (!committedTrashed) committedTrashed = beforeTrashed;
  pendingActive = stampedActive;
  pendingTrashed = stampedTrashed;
  if (store.get(saveStatusAtom) !== "saving") store.set(saveStatusAtom, "saving");
  drainWriteQueue();
}

export async function loadWorkspace() {
  const { active: rows, trashed } = await readWorkspacePages();
  if (!localStorage.getItem(scoped("sp:guest:started")))
    localStorage.setItem(scoped("sp:guest:started"), dateKey(new Date()));
  const { reconcile } = await import("../../features/goals/tasks");
  const indexed = rows.map((row) =>
    row.tasks ? row : { ...row, tasks: reconcile(row, row.content), version: crypto.randomUUID() },
  );
  if (indexed.some((row, i) => row !== rows[i])) {
    await persistWorkspacePages(rows, indexed, trashed, trashed, { trackSyncMarkers: false });
  }
  committedActive = indexed;
  committedTrashed = trashed;
  pendingActive = null;
  pendingTrashed = null;
  store.set(pages, indexed);
  store.set(trashedPages, trashed);
  const id = localStorage.getItem(activeKey);
  const legacyIndex = Number(localStorage.getItem(LOCAL_STORAGE_KEYS.ACTIVE_DOCUMENT_INDEX));
  store.set(current, (indexed.find((d) => d.id === id) ?? indexed[legacyIndex] ?? indexed[0]).id);
  if (typeof BroadcastChannel !== "undefined") {
    channel?.close();
    channel = new BroadcastChannel(scoped("sp:guest-pages"));
    channel.onmessage = async () => {
      if (writes || writeInFlight || store.get(saveStatusAtom) === "error") return;
      const stamp = generation;
      try {
        const next = await readWorkspacePages();
        if (stamp === generation) {
          committedActive = next.active;
          committedTrashed = next.trashed;
          store.set(pages, next.active);
          store.set(trashedPages, next.trashed);
        }
      } catch {
        store.set(saveStatusAtom, "error");
      }
    };
  }
}

type Update<T> = T | ((prev: T) => T);
export const documentsAtom = atom(
  (get) => get(pages),
  (get, _set, update: Update<Document[]>) => {
    const before = get(pages);
    const next = typeof update === "function" ? update(before) : update;
    if (before === next) return;
    commitWorkspaceChange(next, get(trashedPages));
  },
);

export const trashedDocumentsAtom = atom((get) => get(trashedPages));

/**
 * Moves a page into recoverable Trash atomically (retained until explicitly deleted).
 * - Preserves all other pages, order, pins, and historical completed activity.
 * - Never leaves active page undefined; creates a clean empty regular fallback paper if needed.
 * - Never emits an irreversible sync tombstone (sends recoverable trashedAt upsert instead).
 */
export function movePageToTrash(pageId: string): {
  trashed: Document;
  previousIndex: number;
  wasPinned: boolean;
  fallbackId?: string;
} | null {
  const active = store.get(pages);
  const trashedList = store.get(trashedPages);
  const targetIndex = active.findIndex((d) => d.id === pageId);
  if (targetIndex < 0) return null;

  const target = active[targetIndex];
  const wasPinned = Boolean(target.pinned);
  const trashedDoc: Document = {
    ...target,
    trashedAt: Date.now(),
    trashedDateKey: target.dateKey ?? target.trashedDateKey,
    dateKey: undefined,
    pinned: false,
    lastModified: Date.now(),
  };

  let remaining = active.filter((d) => d.id !== pageId);
  let fallbackId: string | undefined;
  if (remaining.length === 0) {
    const fallback: Document = {
      id: crypto.randomUUID(),
      content: "",
      lastModified: Date.now(),
    };
    fallbackId = fallback.id;
    remaining = [fallback];
  }

  const nextTrashed = [trashedDoc, ...trashedList.filter((d) => d.id !== pageId)];
  commitWorkspaceChange(remaining, nextTrashed);

  // Select appropriate next page if the active page was deleted
  const currentId = store.get(current);
  if (currentId === pageId || !remaining.some((d) => d.id === currentId)) {
    const nextIdx = Math.min(targetIndex, remaining.length - 1);
    const nextActiveDoc = remaining[Math.max(0, nextIdx)];
    store.set(current, nextActiveDoc.id);
    if (typeof localStorage !== "undefined") localStorage.setItem(activeKey, nextActiveDoc.id);
  }

  return { trashed: trashedDoc, previousIndex: targetIndex, wasPinned, fallbackId };
}

export type RestoreResult =
  | { status: "restored"; doc: Document }
  | { status: "date_collision"; existing: Document; trashed: Document }
  | { status: "not_found" };

/**
 * Restores a trashed page safely back to the active workspace.
 * Detects duplicate-date collisions for daily pages and returns explicit collision details
 * unless `asRegularNamed` is requested.
 */
export function restoreTrashedPage(
  pageId: string,
  options?: {
    asRegularNamed?: boolean;
    restoreAtIndex?: number;
    restorePinned?: boolean;
    removeEmptyFallbackId?: string;
  },
): RestoreResult {
  const active = store.get(pages);
  const trashedList = store.get(trashedPages);
  const target = trashedList.find((d) => d.id === pageId);
  if (!target) return { status: "not_found" };

  const originalDateKey = target.trashedDateKey;
  if (originalDateKey && !options?.asRegularNamed) {
    const existing = active.find((d) => d.dateKey === originalDateKey && d.id !== target.id);
    if (existing) {
      return { status: "date_collision", existing, trashed: target };
    }
  }

  const pinnedCount = active.filter((d) => d.pinned).length;
  const restored: Document = {
    ...target,
    trashedAt: undefined,
    trashedDateKey: undefined,
    dateKey: options?.asRegularNamed ? undefined : originalDateKey,
    title:
      options?.asRegularNamed && originalDateKey
        ? `${dayLabel(originalDateKey)} (Restored)`
        : target.title,
    pinned: Boolean(options?.restorePinned) && pinnedCount < 4,
    lastModified: Date.now(),
  };

  let baseActive = active;
  // On immediate Undo of deleting the last page, drop the untouched empty fallback if still blank
  if (options?.removeEmptyFallbackId && baseActive.length === 1) {
    const only = baseActive[0];
    if (only.id === options.removeEmptyFallbackId && !only.content && !only.title && !only.dateKey) {
      baseActive = [];
    }
  }

  const nextActive = [...baseActive];
  if (typeof options?.restoreAtIndex === "number" && options.restoreAtIndex >= 0 && options.restoreAtIndex <= nextActive.length) {
    nextActive.splice(options.restoreAtIndex, 0, restored);
  } else {
    nextActive.push(restored);
  }

  const nextTrashed = trashedList.filter((d) => d.id !== pageId);
  commitWorkspaceChange(nextActive, nextTrashed);

  store.set(current, restored.id);
  if (typeof localStorage !== "undefined") localStorage.setItem(activeKey, restored.id);

  return { status: "restored", doc: restored };
}

/**
 * Permanently deletes a page from Trash:
 * 1. Preserves minimal, privacy-safe historical activity (taskId, earnedDate, categoryId, goalId)
 *    with ZERO note content or task text retained.
 * 2. Detaches any stored calendar blocks referencing tasks on the deleted page so no broken
 *    task links remain while preserving the user's scheduled calendar blocks.
 * 3. Removes the page permanently and emits an irreversible sync delete tombstone.
 */
export function permanentlyDeleteTrashedPage(pageId: string): boolean {
  const active = store.get(pages);
  const trashedList = store.get(trashedPages);
  const target = trashedList.find((d) => d.id === pageId);
  if (!target) return false;

  // Preserve minimal earned activity before permanent deletion (zero note text retained!)
  preserveHistoricalActivityForPermanentDelete(target.completed);

  // Detach any calendar blocks linked to tasks on the permanently deleted page
  const deletedTaskIds = new Set<string>([
    ...(target.tasks ?? []).map((t) => t.id),
    ...Object.keys(target.completed ?? {}),
  ]);
  if (deletedTaskIds.size > 0) {
    void detachCalendarBlocksForTasks(deletedTaskIds);
  }

  const nextTrashed = trashedList.filter((d) => d.id !== pageId);
  commitWorkspaceChange(active, nextTrashed);
  return true;
}

/**
 * Applies remote document changes safely without racing active local IndexedDB writes
 * or overwriting locally edited/dirty documents.
 */
export async function applyRemoteDocuments(
  updater: (currentActive: Document[], currentTrashed: Document[]) => Document[] | { active: Document[]; trashed: Document[] },
  options?: { protectedIds?: Set<string>; forceOverwriteIds?: Set<string> },
): Promise<Document[]> {
  return runWithoutSyncEcho(async () => {
    // Wait for any active local IDB commit to finish before reading or applying remote state
    await waitForLocalWritesIdle();

    const startGeneration = generation;
    const beforeActive = store.get(pages);
    const beforeTrashed = store.get(trashedPages);
    const dirtyMarkers = await readDirtySyncMarkers();

    const protectedIds = new Set<string>(options?.protectedIds ?? []);
    for (const marker of Object.values(dirtyMarkers)) {
      if (marker.entityType === "document" && !options?.forceOverwriteIds?.has(marker.entityId)) {
        protectedIds.add(marker.entityId);
      }
    }

    const result = updater(beforeActive, beforeTrashed);

    let nextActive: Document[];
    let nextTrashed: Document[];
    if (Array.isArray(result)) {
      nextActive = result.filter((d) => typeof d.trashedAt !== "number");
      const incomingTrashed = result.filter((d) => typeof d.trashedAt === "number");
      const activeIds = new Set(nextActive.map((d) => d.id));
      const trashedMap = new Map<string, Document>();
      for (const t of beforeTrashed) {
        if (!activeIds.has(t.id)) trashedMap.set(t.id, t);
      }
      for (const t of incomingTrashed) {
        trashedMap.set(t.id, t);
      }
      nextTrashed = [...trashedMap.values()].sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
    } else {
      nextActive = result.active;
      nextTrashed = result.trashed;
    }

    const nonEmpty = nextActive.length
      ? nextActive
      : [{ id: crypto.randomUUID(), content: "", lastModified: Date.now() }];
    const stampedActive = nonEmpty.map((doc) => ({ ...doc, version: doc.version ?? crypto.randomUUID() }));
    const stampedTrashed = nextTrashed.map((doc) => ({ ...doc, version: doc.version ?? crypto.randomUUID() }));

    const persisted = await replaceSyncedPages(stampedActive, stampedTrashed, {
      protectedIds,
      forceOverwriteIds: options?.forceOverwriteIds,
    });

    // If the user typed locally while `replaceSyncedPages` was in flight, never clobber
    // their newer live state or discard `pendingActive` / `pendingTrashed`!
    if (generation !== startGeneration) {
      const liveActive = store.get(pages);
      const liveTrashed = store.get(trashedPages);
      const liveActiveMap = new Map(liveActive.map((d) => [d.id, d]));
      const liveTrashedMap = new Map(liveTrashed.map((d) => [d.id, d]));
      const beforeMap = new Map([...beforeActive, ...beforeTrashed].map((d) => [d.id, d]));

      const mergedActive = persisted.active.map((remoteDoc) => {
        const live = liveActiveMap.get(remoteDoc.id);
        return live && live !== beforeMap.get(remoteDoc.id) ? live : remoteDoc;
      });
      for (const live of liveActive) {
        if (!mergedActive.some((d) => d.id === live.id) && live !== beforeMap.get(live.id)) {
          mergedActive.push(live);
        }
      }
      const mergedTrashed = persisted.trashed.map((remoteDoc) => {
        const live = liveTrashedMap.get(remoteDoc.id);
        return live && live !== beforeMap.get(remoteDoc.id) ? live : remoteDoc;
      });

      committedActive = persisted.active;
      committedTrashed = persisted.trashed;
      store.set(pages, mergedActive);
      store.set(trashedPages, mergedTrashed);
      pendingActive = mergedActive;
      pendingTrashed = mergedTrashed;
      drainWriteQueue();
      return mergedActive;
    }

    committedActive = persisted.active;
    committedTrashed = persisted.trashed;
    store.set(pages, persisted.active);
    if (persisted.trashed.length > 0 || beforeTrashed.length > 0) {
      store.set(trashedPages, persisted.trashed);
    }

    const activeId = store.get(current);
    if (!persisted.active.some((d) => d.id === activeId)) {
      store.set(current, persisted.active[0].id);
      if (typeof localStorage !== "undefined") localStorage.setItem(activeKey, persisted.active[0].id);
    }
    generation++;
    channel?.postMessage("saved");
    return persisted.active;
  });
}

export const activeDocumentIndexAtom = atom(
  (get) =>
    Math.max(
      0,
      get(pages).findIndex((d) => d.id === get(current)),
    ),
  (get, set, update: Update<number>) => {
    const index = typeof update === "function" ? update(get(activeDocumentIndexAtom)) : update;
    const doc = get(pages)[index];
    if (doc) {
      set(current, doc.id);
      localStorage.setItem(activeKey, doc.id);
    }
  },
);

/** Narrow primitive projection so EditorPage/HoursDisplay never re-render on plain typing. */
export const activeDocumentDateKeyAtom = atom((get) => {
  const list = get(pages);
  const idx = get(activeDocumentIndexAtom);
  return (list[idx] ?? list[0])?.dateKey;
});

/** Narrow primitive projection so DocumentNavigation never re-renders on plain typing. */
export const documentCountAtom = atom((get) => get(pages).length);
