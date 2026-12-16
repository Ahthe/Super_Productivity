import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { SyncEntityType } from "./events";
import { scope } from "./scope";

export type OutboxOperation = {
  operationId: string;
  ownerId: string;
  deviceId: string;
  entityType: SyncEntityType;
  entityId: string;
  entityKey: string;
  action: "upsert" | "delete";
  baseRevision: number | null;
  payload: Record<string, unknown>;
  /** Document version UUID or durable mutation token represented by this operation. */
  localVersion?: string;
  /** Monotonic IndexedDB durable mutation generation represented by this operation. */
  localGeneration?: number;
  /** Server workspace generation when this edit was queued. NEVER relabeled across resets. */
  workspaceGeneration?: number;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  nextRetryAt: number;
  inFlight?: boolean;
  lastError?: string;
};

export type SyncConflict = {
  id: string;
  entityType: SyncEntityType;
  entityId: string;
  kind: "edit_conflict" | "date_collision" | "delete_conflict";
  detectedAt: string;
  localPayload: Record<string, unknown>;
  remotePayload: Record<string, unknown>;
  localRevision: number | null;
  remoteRevision: number;
  operationId?: string;
};

type MetaRecord =
  | { key: "cursor"; seq: number }
  | { key: "revisions"; map: Record<string, number> }
  | { key: "tombstones"; map: Record<string, number> }
  | { key: "docBases"; map: Record<string, string> }
  | { key: "lastSyncedAt"; value: string | null }
  | { key: "bootstrapped"; value: boolean }
  | { key: "workspaceGeneration"; value: number }
  | { key: "importLedger"; fingerprint: string; importedAt: string };

interface SyncDB extends DBSchema {
  outbox: {
    key: string;
    value: OutboxOperation;
    indexes: {
      by_created: number;
      by_entity: string;
    };
  };
  meta: {
    key: MetaRecord["key"];
    value: MetaRecord;
  };
  conflicts: {
    key: string;
    value: SyncConflict;
  };
}

export function entityKeyOf(entityType: SyncEntityType, entityId: string): string {
  return `${entityType}:${entityId}`;
}

export function computeBackoffMs(attempts: number, baseMs = 1500, maxMs = 60000): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempts));
  const jitter = Math.floor(Math.random() * Math.min(500, exp * 0.2));
  return Math.min(maxMs, exp + jitter);
}

export function openSyncDB(workspaceId = scope): Promise<IDBPDatabase<SyncDB>> {
  return openDB<SyncDB>(`super-productivity-sync-${workspaceId}`, 1, {
    upgrade(db) {
      const outbox = db.createObjectStore("outbox", { keyPath: "operationId" });
      outbox.createIndex("by_created", "createdAt");
      outbox.createIndex("by_entity", "entityKey");
      db.createObjectStore("meta", { keyPath: "key" });
      db.createObjectStore("conflicts", { keyPath: "id" });
    },
  });
}

export type SyncStore = {
  enqueue(input: {
    ownerId: string;
    deviceId: string;
    entityType: SyncEntityType;
    entityId: string;
    action: "upsert" | "delete";
    baseRevision: number | null;
    payload: Record<string, unknown>;
    localVersion?: string;
    localGeneration?: number;
    workspaceGeneration?: number;
    operationId?: string;
    coalesce?: boolean;
  }): Promise<OutboxOperation>;
  getAllOperations(): Promise<OutboxOperation[]>;
  getReadyOperations(limit: number, now?: number): Promise<OutboxOperation[]>;
  hasPendingForEntity(entityKey: string): Promise<boolean>;
  getPendingForEntity(entityKey: string): Promise<OutboxOperation[]>;
  markInFlight(operationIds: string[], inFlight: boolean): Promise<void>;
  /** Advances queued non-in-flight follow-up ops after an in-flight op commits a new revision. */
  advanceFollowUpBaseRevision(
    entityKey: string,
    fromBaseRevision: number | null,
    toBaseRevision: number,
  ): Promise<void>;
  removeOperations(operationIds: string[]): Promise<void>;
  removeOperationsForEntity(entityKey: string): Promise<void>;
  scheduleRetry(operationIds: string[], errorMessage: string, now?: number): Promise<void>;
  getCursor(): Promise<number>;
  setCursor(seq: number): Promise<void>;
  getRevisions(): Promise<Record<string, number>>;
  setRevisions(map: Record<string, number>): Promise<void>;
  setRevision(entityKey: string, revision: number): Promise<void>;
  getTombstones(): Promise<Record<string, number>>;
  setTombstones(map: Record<string, number>): Promise<void>;
  setTombstone(entityKey: string, revision: number): Promise<void>;
  getDocumentBases(): Promise<Record<string, string>>;
  setDocumentBase(documentId: string, content: string): Promise<void>;
  setDocumentBases(updates: Record<string, string>): Promise<void>;
  deleteDocumentBase(documentId: string): Promise<void>;
  getLastSyncedAt(): Promise<string | null>;
  setLastSyncedAt(iso: string | null): Promise<void>;
  isBootstrapped(): Promise<boolean>;
  setBootstrapped(value: boolean): Promise<void>;
  getWorkspaceGeneration(): Promise<number | null>;
  setWorkspaceGeneration(generation: number): Promise<void>;
  clearWorkingStateForGeneration(nextGeneration: number): Promise<void>;
  getImportLedger(): Promise<{ fingerprint: string; importedAt: string } | null>;
  setImportLedger(fingerprint: string): Promise<void>;
  getConflicts(): Promise<SyncConflict[]>;
  putConflict(conflict: SyncConflict): Promise<void>;
  deleteConflict(id: string): Promise<void>;
  close(): Promise<void>;
};

export function createSyncStore(workspaceId = scope): SyncStore {
  let dbPromise: Promise<IDBPDatabase<SyncDB>> | null = null;
  const getDb = () => {
    dbPromise ??= openSyncDB(workspaceId);
    return dbPromise;
  };

  return {
    async enqueue(input) {
      const db = await getDb();
      const entityKey = entityKeyOf(input.entityType, input.entityId);
      const now = Date.now();
      const tx = db.transaction(["outbox", "meta"], "readwrite");
      const store = tx.objectStore("outbox");
      const metaStore = tx.objectStore("meta");

      // Resolve baseRevision atomically against the latest committed revision if no op for this
      // entity is currently inFlight — prevents an interleaved push ack from leaving a stale base.
      const existingForEntity = (await store.index("by_entity").getAll(entityKey)).sort(
        (a, b) => a.createdAt - b.createdAt,
      );
      const hasInFlightForEntity = existingForEntity.some((op) => op.inFlight);
      let resolvedBaseRevision = input.baseRevision;
      if (!hasInFlightForEntity) {
        const revRec = await metaStore.get("revisions");
        const latestRev = revRec?.key === "revisions" ? revRec.map[entityKey] : undefined;
        if (typeof latestRev === "number" && (resolvedBaseRevision === null || latestRev > resolvedBaseRevision)) {
          resolvedBaseRevision = latestRev;
        }
      }

      // Coalesce unsent non-in-flight operations for the same entity and same baseRevision.
      // Never touch an in-flight operation; instead coalesce into any queued follow-up op
      // or append a fresh follow-up op behind the in-flight operation.
      if (input.coalesce !== false && !input.operationId) {
        const coalescable = existingForEntity.find(
          (op) =>
            !op.inFlight &&
            op.baseRevision === resolvedBaseRevision &&
            op.ownerId === input.ownerId &&
            op.workspaceGeneration === input.workspaceGeneration,
        );
        if (coalescable) {
          // Never allow a delayed older async mutation to overwrite a newer queued mutation!
          if (
            coalescable.localGeneration !== undefined &&
            input.localGeneration !== undefined &&
            input.localGeneration < coalescable.localGeneration
          ) {
            await tx.done;
            return coalescable;
          }

          // If the previous op was already sent at least once (attempts > 0), rotate operationId
          // so the server's idempotency ledger never deduplicates our newer payload as the old one!
          const rotateId = coalescable.attempts > 0;
          const updated: OutboxOperation = {
            ...coalescable,
            operationId: rotateId ? crypto.randomUUID() : coalescable.operationId,
            action: input.action,
            payload: input.payload,
            localVersion: input.localVersion ?? coalescable.localVersion,
            localGeneration: input.localGeneration ?? coalescable.localGeneration,
            updatedAt: now,
            attempts: rotateId ? 0 : coalescable.attempts,
            nextRetryAt: 0,
            lastError: undefined,
          };
          if (rotateId) {
            await store.delete(coalescable.operationId);
          }
          await store.put(updated);
          await tx.done;
          return updated;
        }
      }

      if (input.operationId) {
        const existingById = await store.get(input.operationId);
        if (existingById) {
          await tx.done;
          return existingById;
        }
      }

      const op: OutboxOperation = {
        operationId: input.operationId ?? crypto.randomUUID(),
        ownerId: input.ownerId,
        deviceId: input.deviceId,
        entityType: input.entityType,
        entityId: input.entityId,
        entityKey,
        action: input.action,
        baseRevision: resolvedBaseRevision,
        payload: input.payload,
        localVersion: input.localVersion,
        localGeneration: input.localGeneration,
        workspaceGeneration: input.workspaceGeneration,
        createdAt: now,
        updatedAt: now,
        attempts: 0,
        nextRetryAt: 0,
        inFlight: false,
      };
      await store.put(op);
      await tx.done;
      return op;
    },

    async getAllOperations() {
      const db = await getDb();
      return db.getAllFromIndex("outbox", "by_created");
    },

    async getReadyOperations(limit, now = Date.now()) {
      const db = await getDb();
      const all = await db.getAllFromIndex("outbox", "by_created");
      // Never send two operations for the same entityKey concurrently in the same batch:
      // wait until an earlier in-flight op finishes so baseRevision advances cleanly.
      const inFlightKeys = new Set(all.filter((op) => op.inFlight).map((op) => op.entityKey));
      const pickedKeys = new Set<string>();
      const ready: OutboxOperation[] = [];
      for (const op of all) {
        if (ready.length >= limit) break;
        if (op.inFlight || op.nextRetryAt > now) continue;
        if (inFlightKeys.has(op.entityKey) || pickedKeys.has(op.entityKey)) continue;
        pickedKeys.add(op.entityKey);
        ready.push(op);
      }
      return ready;
    },

    async hasPendingForEntity(entityKey) {
      const db = await getDb();
      const count = await db.countFromIndex("outbox", "by_entity", entityKey);
      return count > 0;
    },

    async getPendingForEntity(entityKey) {
      const db = await getDb();
      const ops = await db.getAllFromIndex("outbox", "by_entity", entityKey);
      return ops.sort((a, b) => a.createdAt - b.createdAt);
    },

    async markInFlight(operationIds, inFlight) {
      if (!operationIds.length) return;
      const db = await getDb();
      const tx = db.transaction("outbox", "readwrite");
      for (const id of operationIds) {
        const op = await tx.store.get(id);
        if (op) await tx.store.put({ ...op, inFlight });
      }
      await tx.done;
    },

    async advanceFollowUpBaseRevision(entityKey, fromBaseRevision, toBaseRevision) {
      const db = await getDb();
      const tx = db.transaction("outbox", "readwrite");
      const ops = await tx.store.index("by_entity").getAll(entityKey);
      for (const op of ops) {
        if (!op.inFlight && op.baseRevision === fromBaseRevision) {
          await tx.store.put({
            ...op,
            baseRevision: toBaseRevision,
            nextRetryAt: 0,
            updatedAt: Date.now(),
          });
        }
      }
      await tx.done;
    },

    async removeOperations(operationIds) {
      if (!operationIds.length) return;
      const db = await getDb();
      const tx = db.transaction("outbox", "readwrite");
      for (const id of operationIds) {
        await tx.store.delete(id);
      }
      await tx.done;
    },

    async removeOperationsForEntity(entityKey) {
      const db = await getDb();
      const tx = db.transaction("outbox", "readwrite");
      const ops = await tx.store.index("by_entity").getAll(entityKey);
      for (const op of ops) {
        await tx.store.delete(op.operationId);
      }
      await tx.done;
    },

    async scheduleRetry(operationIds, errorMessage, now = Date.now()) {
      if (!operationIds.length) return;
      const db = await getDb();
      const tx = db.transaction("outbox", "readwrite");
      for (const id of operationIds) {
        const op = await tx.store.get(id);
        if (!op) continue;
        const attempts = op.attempts + 1;
        await tx.store.put({
          ...op,
          inFlight: false,
          attempts,
          nextRetryAt: now + computeBackoffMs(attempts),
          lastError: errorMessage,
        });
      }
      await tx.done;
    },

    async getCursor() {
      const db = await getDb();
      const rec = await db.get("meta", "cursor");
      return rec?.key === "cursor" ? rec.seq : 0;
    },

    async setCursor(seq) {
      const db = await getDb();
      await db.put("meta", { key: "cursor", seq });
    },

    async getRevisions() {
      const db = await getDb();
      const rec = await db.get("meta", "revisions");
      return rec?.key === "revisions" ? rec.map : {};
    },

    async setRevisions(map) {
      const db = await getDb();
      await db.put("meta", { key: "revisions", map });
    },

    async setRevision(entityKey, revision) {
      const db = await getDb();
      const tx = db.transaction("meta", "readwrite");
      const rec = await tx.store.get("revisions");
      const map = rec?.key === "revisions" ? { ...rec.map } : {};
      map[entityKey] = revision;
      await tx.store.put({ key: "revisions", map });
      await tx.done;
    },

    async getTombstones() {
      const db = await getDb();
      const rec = await db.get("meta", "tombstones");
      return rec?.key === "tombstones" ? rec.map : {};
    },

    async setTombstones(map) {
      const db = await getDb();
      await db.put("meta", { key: "tombstones", map });
    },

    async setTombstone(entityKey, revision) {
      const db = await getDb();
      const tx = db.transaction("meta", "readwrite");
      const rec = await tx.store.get("tombstones");
      const map = rec?.key === "tombstones" ? { ...rec.map } : {};
      map[entityKey] = Math.max(map[entityKey] ?? 0, revision);
      await tx.store.put({ key: "tombstones", map });
      await tx.done;
    },

    async getDocumentBases() {
      const db = await getDb();
      const rec = await db.get("meta", "docBases");
      return rec?.key === "docBases" ? rec.map : {};
    },

    async setDocumentBase(documentId, content) {
      const db = await getDb();
      const tx = db.transaction("meta", "readwrite");
      const rec = await tx.store.get("docBases");
      const map = rec?.key === "docBases" ? { ...rec.map } : {};
      map[documentId] = content;
      await tx.store.put({ key: "docBases", map });
      await tx.done;
    },

    async setDocumentBases(updates) {
      if (!Object.keys(updates).length) return;
      const db = await getDb();
      const tx = db.transaction("meta", "readwrite");
      const rec = await tx.store.get("docBases");
      const map = rec?.key === "docBases" ? { ...rec.map, ...updates } : { ...updates };
      await tx.store.put({ key: "docBases", map });
      await tx.done;
    },

    async deleteDocumentBase(documentId) {
      const db = await getDb();
      const tx = db.transaction("meta", "readwrite");
      const rec = await tx.store.get("docBases");
      if (rec?.key === "docBases" && documentId in rec.map) {
        const map = { ...rec.map };
        delete map[documentId];
        await tx.store.put({ key: "docBases", map });
      }
      await tx.done;
    },

    async getLastSyncedAt() {
      const db = await getDb();
      const rec = await db.get("meta", "lastSyncedAt");
      return rec?.key === "lastSyncedAt" ? rec.value : null;
    },

    async setLastSyncedAt(value) {
      const db = await getDb();
      await db.put("meta", { key: "lastSyncedAt", value });
    },

    async isBootstrapped() {
      const db = await getDb();
      const rec = await db.get("meta", "bootstrapped");
      return rec?.key === "bootstrapped" ? rec.value : false;
    },

    async setBootstrapped(value) {
      const db = await getDb();
      await db.put("meta", { key: "bootstrapped", value });
    },

    async getWorkspaceGeneration() {
      const db = await getDb();
      const rec = await db.get("meta", "workspaceGeneration");
      return rec?.key === "workspaceGeneration" ? rec.value : null;
    },

    async setWorkspaceGeneration(generation) {
      if (!Number.isInteger(generation) || generation < 1) return;
      const db = await getDb();
      await db.put("meta", { key: "workspaceGeneration", value: generation });
    },

    async clearWorkingStateForGeneration(nextGeneration) {
      const db = await getDb();
      const tx = db.transaction(["outbox", "meta", "conflicts"], "readwrite");
      await tx.objectStore("outbox").clear();
      await tx.objectStore("conflicts").clear();
      const meta = tx.objectStore("meta");
      await meta.put({ key: "cursor", seq: 0 });
      await meta.put({ key: "revisions", map: {} });
      await meta.put({ key: "tombstones", map: {} });
      await meta.put({ key: "docBases", map: {} });
      await meta.put({ key: "bootstrapped", value: false });
      await meta.put({ key: "lastSyncedAt", value: null });
      if (Number.isInteger(nextGeneration) && nextGeneration >= 1) {
        await meta.put({ key: "workspaceGeneration", value: nextGeneration });
      }
      await tx.done;
    },

    async getImportLedger() {
      const db = await getDb();
      const rec = await db.get("meta", "importLedger");
      return rec?.key === "importLedger"
        ? { fingerprint: rec.fingerprint, importedAt: rec.importedAt }
        : null;
    },

    async setImportLedger(fingerprint) {
      const db = await getDb();
      await db.put("meta", { key: "importLedger", fingerprint, importedAt: new Date().toISOString() });
    },

    async getConflicts() {
      const db = await getDb();
      return db.getAll("conflicts");
    },

    async putConflict(conflict) {
      const db = await getDb();
      await db.put("conflicts", conflict);
    },

    async deleteConflict(id) {
      const db = await getDb();
      await db.delete("conflicts", id);
    },

    async close() {
      if (!dbPromise) return;
      const db = await dbPromise;
      db.close();
      dbPromise = null;
    },
  };
}
