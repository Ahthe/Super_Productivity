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
  | { key: "lastSyncedAt"; value: string | null }
  | { key: "bootstrapped"; value: boolean }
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
  return openDB<SyncDB>("super-productivity-sync-" + workspaceId, 1, {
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
    operationId?: string;
    coalesce?: boolean;
  }): Promise<OutboxOperation>;
  getAllOperations(): Promise<OutboxOperation[]>;
  getReadyOperations(limit: number, now?: number): Promise<OutboxOperation[]>;
  hasPendingForEntity(entityKey: string): Promise<boolean>;
  getPendingForEntity(entityKey: string): Promise<OutboxOperation[]>;
  markInFlight(operationIds: string[], inFlight: boolean): Promise<void>;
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
  getLastSyncedAt(): Promise<string | null>;
  setLastSyncedAt(iso: string | null): Promise<void>;
  isBootstrapped(): Promise<boolean>;
  setBootstrapped(value: boolean): Promise<void>;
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
      const tx = db.transaction("outbox", "readwrite");
      const store = tx.store;

      // Coalesce unsent non-in-flight operations for the same entity and same baseRevision
      if (input.coalesce !== false && !input.operationId) {
        const existing = await store.index("by_entity").getAll(entityKey);
        const coalescable = existing.find(
          (op) => !op.inFlight && op.baseRevision === input.baseRevision && op.ownerId === input.ownerId,
        );
        if (coalescable) {
          const updated: OutboxOperation = {
            ...coalescable,
            action: input.action,
            payload: input.payload,
            updatedAt: now,
            nextRetryAt: 0,
            lastError: undefined,
          };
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
        baseRevision: input.baseRevision,
        payload: input.payload,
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
      return all.filter((op) => !op.inFlight && op.nextRetryAt <= now).slice(0, limit);
    },

    async hasPendingForEntity(entityKey) {
      const db = await getDb();
      const count = await db.countFromIndex("outbox", "by_entity", entityKey);
      return count > 0;
    },

    async getPendingForEntity(entityKey) {
      const db = await getDb();
      return db.getAllFromIndex("outbox", "by_entity", entityKey);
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
