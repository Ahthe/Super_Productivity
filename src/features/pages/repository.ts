import { scope } from "../sync/scope";
import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { Document } from "../../utils/atoms/multi-document";
import { LOCAL_STORAGE_KEYS } from "../../utils/constants";
import { dateKey } from "./navigation";

export type DirtySyncMarker = {
  entityType: "document" | "document_order";
  entityId: string;
  action: "upsert" | "delete";
  /** Document version UUID for upserts, or durable generation token for deletes/order. */
  version: string;
  /** Monotonic durable mutation generation committed inside IndexedDB. */
  generation: number;
  /** Epoch ms when this local mutation committed to IndexedDB. */
  committedAt: number;
};

export type DirtySyncAck = {
  key: string;
  version?: string;
  generation?: number;
};

export type PersistResult = {
  generation: number;
  changedKeys: string[];
  removedKeys: string[];
  reordered: boolean;
  markerVersions: Record<string, string>;
};

type SettingsValue = string[] | number | Record<string, DirtySyncMarker>;

interface PaperDB extends DBSchema {
  pages: { key: string; value: Document; indexes: { date: string } };
  settings: { key: string; value: SettingsValue };
}

export const openPages = (id = scope) =>
  openDB<PaperDB>(`super-productivity-${id}`, 1, {
    upgrade(db) {
      db.createObjectStore("pages", { keyPath: "id" }).createIndex("date", "dateKey", { unique: true });
      db.createObjectStore("settings");
    },
  });

let connection: ReturnType<typeof openPages> | undefined;
const database = () => (connection ??= openPages());

async function withPagesDB<T>(workspaceId: string | undefined, fn: (db: IDBPDatabase<PaperDB>) => Promise<T>): Promise<T> {
  if (!workspaceId || workspaceId === scope) {
    const db = await database();
    return fn(db);
  }
  const db = await openPages(workspaceId);
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

function dirtyKeyOf(entityType: "document" | "document_order", entityId: string): string {
  return `${entityType}:${entityId}`;
}

/**
 * Migrates legacy string[] `sync_dirty_ids` entries into structured version-aware
 * `sync_dirty_markers` records so upgrades from Phase 6.5 never drop pending recovery state.
 */
function mergeLegacyDirtyIds(
  existingMarkers: Record<string, DirtySyncMarker>,
  legacyIds: unknown,
  fallbackNow = Date.now(),
): { markers: Record<string, DirtySyncMarker>; migrated: boolean } {
  const markers: Record<string, DirtySyncMarker> = { ...existingMarkers };
  if (!Array.isArray(legacyIds) || legacyIds.length === 0) {
    return { markers, migrated: false };
  }
  for (const raw of legacyIds) {
    if (typeof raw !== "string" || !raw) continue;
    const isDelete = raw.startsWith("del:");
    const entityId = isDelete ? raw.slice(4) : raw;
    if (!entityId) continue;
    const key = dirtyKeyOf("document", entityId);
    if (!markers[key]) {
      markers[key] = {
        entityType: "document",
        entityId,
        action: isDelete ? "delete" : "upsert",
        version: "legacy",
        generation: 0,
        committedAt: fallbackNow,
      };
    }
  }
  return { markers, migrated: true };
}

function isDirtyMarkerMap(value: unknown): value is Record<string, DirtySyncMarker> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function importedPages(): Document[] {
  const legacy = localStorage.getItem(LOCAL_STORAGE_KEYS.DOCUMENTS);
  if (!legacy)
    return [{ id: crypto.randomUUID(), dateKey: dateKey(new Date()), content: "", lastModified: Date.now() }];
  const rows = JSON.parse(legacy);
  if (
    !Array.isArray(rows) ||
    !rows.length ||
    rows.some((d) => !d || typeof d.id !== "string" || typeof d.content !== "string") ||
    new Set(rows.map((d) => d.id)).size !== rows.length
  ) {
    throw new Error("The original Ephe pages could not be verified.");
  }
  return rows;
}

export async function readWorkspacePages(workspaceId?: string): Promise<{ active: Document[]; trashed: Document[] }> {
  return withPagesDB(workspaceId, async (db) => {
    const tx = db.transaction(["pages", "settings"], "readwrite");
    const pages = tx.objectStore("pages");
    const settings = tx.objectStore("settings");
    const rawOrder = await settings.get("order");
    const order = Array.isArray(rawOrder) ? rawOrder : undefined;
    if (!order) {
      const rows = importedPages();
      await Promise.all([
        ...rows.map((row) => pages.add(row)),
        settings.add(
          rows.map((d) => d.id),
          "order",
        ),
        tx.done,
      ]);
      return { active: rows, trashed: [] };
    }
    const [orderedRows, allRows] = await Promise.all([
      Promise.all(order.map((id) => pages.get(id))),
      pages.getAll(),
    ]);
    await tx.done;

    const active = orderedRows.map((row) => {
      if (!row) throw new Error("Missing page in the saved workspace.");
      return row;
    });
    const activeIds = new Set(active.map((d) => d.id));
    const trashed = allRows
      .filter((row) => typeof row.trashedAt === "number" && !activeIds.has(row.id))
      .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));

    return { active, trashed };
  });
}

export async function readPages(workspaceId?: string): Promise<Document[]> {
  const { active } = await readWorkspacePages(workspaceId);
  return active;
}

/**
 * Atomically commits active pages, trashed pages, active document ordering, and version-aware
 * sync recovery markers in a single IndexedDB transaction.
 * Computes removals strictly by document ID identity (supporting same-length replacements).
 */
export async function persistWorkspacePages(
  beforeActive: Document[],
  afterActive: Document[],
  beforeTrashed: Document[] = [],
  afterTrashed: Document[] = [],
  options?: { workspaceId?: string; trackSyncMarkers?: boolean },
): Promise<PersistResult | undefined> {
  const beforeAll = [...beforeActive, ...beforeTrashed];
  const afterAll = [...afterActive, ...afterTrashed];

  const original = new Map(beforeAll.map((d) => [d.id, d]));
  const afterIds = new Set(afterAll.map((d) => d.id));
  const changed = afterAll.filter((d) => d !== original.get(d.id));
  // Compute removed IDs strictly by identity (never by array length comparison!)
  const removed = beforeAll.filter((d) => !afterIds.has(d.id));
  const reordered =
    afterActive.length !== beforeActive.length || afterActive.some((d, i) => beforeActive[i]?.id !== d.id);

  if (!changed.length && !removed.length && !reordered) return undefined;

  const activeScope = options?.workspaceId ?? scope;
  const shouldTrackMarkers = options?.trackSyncMarkers ?? activeScope !== "guest";

  return withPagesDB(options?.workspaceId, async (db) => {
    const tx = db.transaction(["pages", "settings"], "readwrite");
    const pages = tx.objectStore("pages");
    const settings = tx.objectStore("settings");
    try {
      const touched = [...changed, ...removed];
      const stored = await Promise.all(touched.map((d) => pages.get(d.id)));
      const stale = stored.some((row, i) => row?.version !== original.get(touched[i].id)?.version);
      if (
        stale ||
        (reordered && JSON.stringify(await settings.get("order")) !== JSON.stringify(beforeActive.map((d) => d.id)))
      ) {
        throw new Error("Another tab changed these pages.");
      }

      // Delete permanently removed rows BEFORE putting new rows to avoid unique date collisions on swap
      const ops: Promise<unknown>[] = [];
      for (const row of removed) ops.push(pages.delete(row.id));
      // Put trashed rows (with dateKey cleared) BEFORE live rows so unique `date` index frees first
      const trashedChanged = changed.filter((row) => typeof row.trashedAt === "number");
      const liveChanged = changed.filter((row) => typeof row.trashedAt !== "number");
      for (const row of trashedChanged) ops.push(pages.put(row));
      for (const row of liveChanged) ops.push(pages.put(row));
      if (reordered) {
        ops.push(
          settings.put(
            afterActive.map((d) => d.id),
            "order",
          ),
        );
      }

      let nextGen = 0;
      const markerVersions: Record<string, string> = {};

      // Atomically journal version-aware dirty markers inside the same IndexedDB transaction
      // so any crash between IDB commit and outbox enqueue can recover the exact newest state.
      if (shouldTrackMarkers) {
        const [rawGen, rawMarkers, rawLegacy] = await Promise.all([
          settings.get("sync_mutation_gen"),
          settings.get("sync_dirty_markers"),
          settings.get("sync_dirty_ids"),
        ]);
        nextGen = (typeof rawGen === "number" && Number.isFinite(rawGen) ? rawGen : 0) + 1;
        const now = Date.now();
        const baseMarkers = isDirtyMarkerMap(rawMarkers) ? rawMarkers : {};
        const { markers, migrated } = mergeLegacyDirtyIds(baseMarkers, rawLegacy, now);

        for (const row of changed) {
          const key = dirtyKeyOf("document", row.id);
          const version = row.version ?? `gen:${nextGen}`;
          markers[key] = {
            entityType: "document",
            entityId: row.id,
            action: "upsert",
            version,
            generation: nextGen,
            committedAt: now,
          };
          markerVersions[key] = version;
        }
        for (const row of removed) {
          const key = dirtyKeyOf("document", row.id);
          const version = `del:${nextGen}`;
          markers[key] = {
            entityType: "document",
            entityId: row.id,
            action: "delete",
            version,
            generation: nextGen,
            committedAt: now,
          };
          markerVersions[key] = version;
        }
        if (reordered) {
          const key = dirtyKeyOf("document_order", "order");
          const version = `order:${nextGen}`;
          markers[key] = {
            entityType: "document_order",
            entityId: "order",
            action: "upsert",
            version,
            generation: nextGen,
            committedAt: now,
          };
          markerVersions[key] = version;
        }

        ops.push(settings.put(nextGen, "sync_mutation_gen"));
        ops.push(settings.put(markers, "sync_dirty_markers"));
        if (migrated || rawLegacy !== undefined) {
          ops.push(settings.delete("sync_dirty_ids"));
        }
      }

      await Promise.all([...ops, tx.done]);
      return {
        generation: nextGen,
        changedKeys: changed.map((d) => dirtyKeyOf("document", d.id)),
        removedKeys: removed.map((d) => dirtyKeyOf("document", d.id)),
        reordered,
        markerVersions,
      };
    } catch (error) {
      await tx.done.catch(() => undefined);
      throw error;
    }
  });
}

export async function persistPages(before: Document[], after: Document[]) {
  return persistWorkspacePages(before, after, [], []);
}

/**
 * Replaces local workspace pages with remotely synchronized documents while protecting
 * any locally dirty documents whose dirty recovery markers exist in IndexedDB (unless
 * explicitly overridden via `forceOverwriteIds`, e.g., user-confirmed conflict resolution).
 */
export async function replaceSyncedPages(
  nextActive: Document[],
  nextTrashed: Document[] = [],
  options?: {
    workspaceId?: string;
    protectedIds?: Set<string>;
    forceOverwriteIds?: Set<string>;
  },
): Promise<{ active: Document[]; trashed: Document[]; preservedIds: string[] }> {
  return withPagesDB(options?.workspaceId, async (db) => {
    const tx = db.transaction(["pages", "settings"], "readwrite");
    const pages = tx.objectStore("pages");
    const settings = tx.objectStore("settings");

    const [existingRows, rawOrder, rawMarkers, rawLegacy] = await Promise.all([
      pages.getAll(),
      settings.get("order"),
      settings.get("sync_dirty_markers"),
      settings.get("sync_dirty_ids"),
    ]);

    const existingById = new Map(existingRows.map((row) => [row.id, row]));
    const existingOrder = Array.isArray(rawOrder) ? rawOrder : [];
    const baseMarkers = isDirtyMarkerMap(rawMarkers) ? rawMarkers : {};
    const { markers } = mergeLegacyDirtyIds(baseMarkers, rawLegacy);
    const force = options?.forceOverwriteIds;

    // Collect every document ID that has an unacknowledged local mutation in IndexedDB
    // or was explicitly marked protected by the caller.
    const protectedDocIds = new Set<string>(options?.protectedIds ?? []);
    for (const marker of Object.values(markers)) {
      if (marker.entityType === "document" && !force?.has(marker.entityId)) {
        protectedDocIds.add(marker.entityId);
      }
    }
    const orderProtected = Boolean(markers["document_order:order"]) && !force?.has("order");

    const preservedIds: string[] = [];
    const finalMap = new Map<string, Document>();

    for (const row of [...nextActive, ...nextTrashed]) {
      if (protectedDocIds.has(row.id)) {
        const localRow = existingById.get(row.id);
        const marker = markers[dirtyKeyOf("document", row.id)];
        if (marker?.action === "delete") {
          // Preserve pending local permanent deletion instead of resurrecting remote row
          preservedIds.push(row.id);
          continue;
        }
        if (localRow) {
          finalMap.set(row.id, localRow);
          preservedIds.push(row.id);
          continue;
        }
      }
      finalMap.set(row.id, row);
    }

    // Ensure locally created dirty pages that don't exist in remote payload yet are never deleted!
    for (const id of protectedDocIds) {
      const marker = markers[dirtyKeyOf("document", id)];
      if (marker?.action === "delete") continue;
      if (!finalMap.has(id)) {
        const localRow = existingById.get(id);
        if (localRow) {
          finalMap.set(id, localRow);
          preservedIds.push(id);
        }
      }
    }

    // Prevent unique `date` index collisions: if a protected live local daily page owns a dateKey,
    // keep the local page and demote/skip any colliding incoming non-protected daily page with a different ID.
    const protectedDateOwners = new Map<string, string>();
    for (const id of protectedDocIds) {
      const doc = finalMap.get(id);
      if (doc && typeof doc.trashedAt !== "number" && doc.dateKey) {
        protectedDateOwners.set(doc.dateKey, doc.id);
      }
    }
    for (const [id, doc] of [...finalMap.entries()]) {
      if (typeof doc.trashedAt !== "number" && doc.dateKey) {
        const owner = protectedDateOwners.get(doc.dateKey);
        if (owner && owner !== id) {
          finalMap.delete(id);
        }
      }
    }

    // Build final active ordering
    const activeIdsPreferred = orderProtected
      ? [...existingOrder, ...nextActive.map((d) => d.id)]
      : [...nextActive.map((d) => d.id), ...existingOrder];

    const finalActive: Document[] = [];
    const seenActive = new Set<string>();
    for (const id of activeIdsPreferred) {
      if (seenActive.has(id)) continue;
      const doc = finalMap.get(id);
      if (doc && typeof doc.trashedAt !== "number") {
        finalActive.push(doc);
        seenActive.add(id);
      }
    }
    for (const doc of finalMap.values()) {
      if (typeof doc.trashedAt !== "number" && !seenActive.has(doc.id)) {
        finalActive.push(doc);
        seenActive.add(doc.id);
      }
    }
    const finalTrashed = [...finalMap.values()]
      .filter((d) => typeof d.trashedAt === "number")
      .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));

    const ops: Promise<unknown>[] = [];
    // Delete removed keys first, then write trashed rows (freeing date keys), then live rows
    for (const existing of existingRows) {
      if (!finalMap.has(existing.id)) {
        ops.push(pages.delete(existing.id));
      }
    }
    for (const row of finalTrashed) {
      ops.push(pages.put(row));
    }
    for (const row of finalActive) {
      ops.push(pages.put(row));
    }
    ops.push(
      settings.put(
        finalActive.map((d) => d.id),
        "order",
      ),
    );
    await Promise.all([...ops, tx.done]);
    return { active: finalActive, trashed: finalTrashed, preservedIds };
  });
}

/**
 * Reads all pending version-aware recovery markers, transparently migrating any legacy
 * `sync_dirty_ids` string entries inside a readwrite transaction if present.
 */
export async function readDirtySyncMarkers(workspaceId?: string): Promise<Record<string, DirtySyncMarker>> {
  try {
    return await withPagesDB(workspaceId, async (db) => {
      const tx = db.transaction("settings", "readwrite");
      const [rawMarkers, rawLegacy] = await Promise.all([
        tx.store.get("sync_dirty_markers"),
        tx.store.get("sync_dirty_ids"),
      ]);
      const baseMarkers = isDirtyMarkerMap(rawMarkers) ? rawMarkers : {};
      const { markers, migrated } = mergeLegacyDirtyIds(baseMarkers, rawLegacy);
      if (migrated || rawLegacy !== undefined) {
        await tx.store.put(markers, "sync_dirty_markers");
        await tx.store.delete("sync_dirty_ids");
      }
      await tx.done;
      return markers;
    });
  } catch {
    return {};
  }
}

export async function hasDirtySyncMarkers(workspaceId?: string): Promise<boolean> {
  const markers = await readDirtySyncMarkers(workspaceId);
  return Object.keys(markers).length > 0;
}

/**
 * Conditionally acknowledges dirty recovery markers by matching their committed version
 * and mutation generation. Never clears a marker if a newer local edit has since committed!
 */
export async function acknowledgeDirtySyncMarkers(acks: DirtySyncAck[], workspaceId?: string): Promise<void> {
  if (!acks.length) return;
  try {
    await withPagesDB(workspaceId, async (db) => {
      const tx = db.transaction("settings", "readwrite");
      const [rawMarkers, rawLegacy] = await Promise.all([
        tx.store.get("sync_dirty_markers"),
        tx.store.get("sync_dirty_ids"),
      ]);
      const baseMarkers = isDirtyMarkerMap(rawMarkers) ? rawMarkers : {};
      const { markers, migrated } = mergeLegacyDirtyIds(baseMarkers, rawLegacy);

      let changed = migrated || rawLegacy !== undefined;
      for (const ack of acks) {
        const stored = markers[ack.key];
        if (!stored) continue;

        // Protect any newer generation committed after this async enqueue started
        if (ack.generation !== undefined && stored.generation > ack.generation) {
          continue;
        }
        // Protect any different/newer document version UUID
        if (ack.version !== undefined && stored.version !== "legacy" && stored.version !== ack.version) {
          continue;
        }

        delete markers[ack.key];
        changed = true;
      }

      if (changed) {
        await tx.store.put(markers, "sync_dirty_markers");
        if (rawLegacy !== undefined) {
          await tx.store.delete("sync_dirty_ids");
        }
      }
      await tx.done;
    });
  } catch {
    // Non-fatal: reconciliation will retry cleanly on next cycle
  }
}
