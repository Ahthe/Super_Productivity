import { atom, getDefaultStore } from "jotai";
import { applyRemoteDocuments, documentsAtom, type Document } from "../../utils/atoms/multi-document";
import { editorContentAtom } from "../../utils/atoms/editor";
import { LOCAL_STORAGE_KEYS } from "../../utils/constants";
import { storage as openCalendarDB } from "../calendar/storage";
import type { Block } from "../calendar/timeline";
import type { CompletedTask } from "../editor/tasks/task-storage";
import { goalsAtom, type Category, type Entry, type Goal, type Goals } from "../goals/model";
import { reconcile } from "../goals/tasks";
import type { Snapshot } from "../snapshots/snapshot-storage";
import { authStateAtom, markSessionExpired } from "./auth";
import { isApplyingRemoteSync, onLocalSyncChange, runWithoutSyncEcho, type LocalChangeEvent, type SyncEntityType } from "./events";
import { createSyncStore, entityKeyOf, type OutboxOperation, type SyncConflict, type SyncStore } from "./outbox";
import { accountIdFromScope, scope, scoped } from "./scope";
import { getSupabaseClient } from "./supabase";
import {
  createSupabaseTransport,
  SyncAuthError,
  type BootstrapResponse,
  type PullChangeItem,
  type SyncTransport,
} from "./transport";

export type SyncDisplayStatus = "saved" | "syncing" | "offline" | "paused" | "conflict";

export type SyncEngineState = {
  status: SyncDisplayStatus;
  pendingCount: number;
  conflictCount: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  deviceId: string;
  activeAccountId: string | null;
  isBootstrapped: boolean;
};

const DEVICE_ID_KEY = "sp:device-id";
const BATCH_SIZE = 25;
const PUSH_DEBOUNCE_MS = 1400;
const REALTIME_DEBOUNCE_MS = 220;
const FOREGROUND_POLL_MS = 8000;

const UPSERT_PRIORITY: Record<SyncEntityType, number> = {
  profile: 0,
  goal_category: 1,
  goal: 2,
  document: 3,
  document_order: 4,
  goal_entry: 5,
  calendar_block: 6,
  snapshot: 7,
  completed_task: 8,
};

export function getOrCreateDeviceId(): string {
  if (typeof localStorage === "undefined") return "device-node";
  const existing = localStorage.getItem(DEVICE_ID_KEY);
  if (existing) return existing;
  const created = "dev-" + crypto.randomUUID();
  localStorage.setItem(DEVICE_ID_KEY, created);
  return created;
}

export const syncStateAtom = atom<SyncEngineState>({
  status: "saved",
  pendingCount: 0,
  conflictCount: 0,
  lastSyncedAt: null,
  lastError: null,
  deviceId: getOrCreateDeviceId(),
  activeAccountId: accountIdFromScope(scope),
  isBootstrapped: false,
});

export const syncConflictsAtom = atom<SyncConflict[]>([]);

function isOnline(): boolean {
  if (typeof navigator === "undefined") return true;
  return navigator.onLine !== false;
}

function isVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState !== "hidden";
}

function sortOperationsForPush(ops: OutboxOperation[]): OutboxOperation[] {
  return [...ops].sort((a, b) => {
    if (a.action !== b.action) {
      return a.action === "upsert" ? -1 : 1;
    }
    const pa = UPSERT_PRIORITY[a.entityType] ?? 50;
    const pb = UPSERT_PRIORITY[b.entityType] ?? 50;
    if (pa !== pb) {
      return a.action === "upsert" ? pa - pb : pb - pa;
    }
    return a.createdAt - b.createdAt;
  });
}

function stripRevision<T extends Record<string, unknown>>(obj: T): Omit<T, "revision" | "deletedAt"> {
  const copy = { ...obj };
  delete copy.revision;
  delete copy.deletedAt;
  return copy;
}

function toClientDocument(raw: Record<string, unknown>): Document {
  const clean = stripRevision(raw);
  return {
    id: String(clean.id),
    content: typeof clean.content === "string" ? clean.content : "",
    lastModified: typeof clean.lastModified === "number" ? clean.lastModified : Date.now(),
    dateKey: typeof clean.dateKey === "string" ? clean.dateKey : undefined,
    title: typeof clean.title === "string" ? clean.title : undefined,
    pinned: Boolean(clean.pinned),
    tasks: Array.isArray(clean.tasks) ? (clean.tasks as Document["tasks"]) : undefined,
    completed:
      clean.completed && typeof clean.completed === "object"
        ? (clean.completed as Document["completed"])
        : undefined,
    modules: Array.isArray(clean.modules) ? (clean.modules as Document["modules"]) : undefined,
    scheduleDates:
      clean.scheduleDates && typeof clean.scheduleDates === "object"
        ? (clean.scheduleDates as Document["scheduleDates"])
        : undefined,
    scheduleInstants:
      clean.scheduleInstants && typeof clean.scheduleInstants === "object"
        ? (clean.scheduleInstants as Document["scheduleInstants"])
        : undefined,
    retainedBlocks:
      clean.retainedBlocks && typeof clean.retainedBlocks === "object"
        ? (clean.retainedBlocks as Document["retainedBlocks"])
        : undefined,
    version: crypto.randomUUID(),
  };
}

function readLocalSnapshots(): Snapshot[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEYS.SNAPSHOTS);
    return raw ? (JSON.parse(raw) as Snapshot[]) : [];
  } catch {
    return [];
  }
}

function writeLocalSnapshots(items: Snapshot[]): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(LOCAL_STORAGE_KEYS.SNAPSHOTS, JSON.stringify(items));
}

function readLocalCompletedTasks(): CompletedTask[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEYS.COMPLETED_TASKS);
    return raw ? (JSON.parse(raw) as CompletedTask[]) : [];
  } catch {
    return [];
  }
}

function writeLocalCompletedTasks(items: CompletedTask[]): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(LOCAL_STORAGE_KEYS.COMPLETED_TASKS, JSON.stringify(items));
}

async function applyRemoteCalendarBlock(id: string, block: Block | null): Promise<void> {
  const db = await openCalendarDB();
  try {
    if (block) await db.put("blocks", block);
    else await db.delete("blocks", id);
  } finally {
    db.close();
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("sp-calendar-change"));
  }
}

async function replaceAllCalendarBlocks(blocks: Block[]): Promise<void> {
  const db = await openCalendarDB();
  try {
    const tx = db.transaction("blocks", "readwrite");
    await tx.store.clear();
    for (const block of blocks) {
      await tx.store.put(block);
    }
    await tx.done;
  } finally {
    db.close();
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("sp-calendar-change"));
  }
}

function documentContentDiffers(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return (
    String(a.content ?? "") !== String(b.content ?? "") ||
    String(a.title ?? "") !== String(b.title ?? "") ||
    String(a.dateKey ?? "") !== String(b.dateKey ?? "") ||
    Boolean(a.pinned) !== Boolean(b.pinned)
  );
}

export class SyncEngine {
  private syncStore: SyncStore;
  private transport: SyncTransport | null = null;
  private ownerId: string | null = null;
  private deviceId: string;
  private syncing = false;
  private started = false;
  private paused = false;
  private pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private realtimeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeRealtime: (() => void) | null = null;
  private unsubscribeLocalEvents: (() => void) | null = null;
  private unsubscribeGoals: (() => void) | null = null;
  private unsubscribeSingleEditor: (() => void) | null = null;
  private unsubscribeBrowser: (() => void) | null = null;
  private previousGoals: Goals;
  private previousSingleContent: string;
  private syncQueue: Promise<void> = Promise.resolve();

  constructor(options?: { syncStore?: SyncStore; transport?: SyncTransport; deviceId?: string }) {
    this.syncStore = options?.syncStore ?? createSyncStore(scope);
    this.transport = options?.transport ?? null;
    this.deviceId = options?.deviceId ?? getOrCreateDeviceId();
    const store = getDefaultStore();
    this.previousGoals = store.get(goalsAtom);
    this.previousSingleContent = store.get(editorContentAtom);
  }

  private async refreshState(override?: Partial<SyncEngineState>): Promise<void> {
    const store = getDefaultStore();
    const [ops, conflicts, lastSyncedAt, isBootstrapped] = await Promise.all([
      this.syncStore.getAllOperations(),
      this.syncStore.getConflicts(),
      this.syncStore.getLastSyncedAt(),
      this.syncStore.isBootstrapped(),
    ]);
    store.set(syncConflictsAtom, conflicts);

    let status: SyncDisplayStatus;
    if (override?.status) {
      status = override.status;
    } else if (this.paused) {
      status = "paused";
    } else if (conflicts.length > 0) {
      status = "conflict";
    } else if (!isOnline()) {
      status = "offline";
    } else if (this.syncing) {
      status = "syncing";
    } else {
      status = "saved";
    }

    const prev = store.get(syncStateAtom);
    store.set(syncStateAtom, {
      ...prev,
      status,
      pendingCount: ops.length,
      conflictCount: conflicts.length,
      lastSyncedAt,
      isBootstrapped,
      deviceId: this.deviceId,
      activeAccountId: this.ownerId ?? accountIdFromScope(scope),
      lastError: override?.lastError !== undefined ? override.lastError : prev.lastError,
    });
  }

  /** Attaches local store observers so offline edits always persist into the account outbox even before network starts. */
  public attachLocalObservers(ownerId: string): void {
    this.ownerId = ownerId;
    if (!this.unsubscribeLocalEvents) {
      this.unsubscribeLocalEvents = onLocalSyncChange((event) => {
        void this.handleLocalChange(event);
      });
    }

    const store = getDefaultStore();
    if (!this.unsubscribeGoals) {
      this.previousGoals = store.get(goalsAtom);
      this.unsubscribeGoals = store.sub(goalsAtom, () => {
        const next = store.get(goalsAtom);
        if (isApplyingRemoteSync()) {
          this.previousGoals = next;
          return;
        }
        const prev = this.previousGoals;
        this.previousGoals = next;
        void this.enqueueGoalDiff(prev, next);
      });
    }

    if (!this.unsubscribeSingleEditor) {
      this.previousSingleContent = store.get(editorContentAtom);
      this.unsubscribeSingleEditor = store.sub(editorContentAtom, () => {
        const next = store.get(editorContentAtom);
        if (isApplyingRemoteSync()) {
          this.previousSingleContent = next;
          return;
        }
        if (next === this.previousSingleContent) return;
        this.previousSingleContent = next;
        void this.handleLocalChange({
          entityType: "profile",
          entityId: ownerId,
          action: "upsert",
          payload: this.buildProfilePayload(next),
          debounced: true,
        });
      });
    }
  }

  private buildProfilePayload(singleContent?: string): Record<string, unknown> {
    const store = getDefaultStore();
    const auth = store.get(authStateAtom);
    const startedDate =
      typeof localStorage !== "undefined" ? localStorage.getItem(scoped("sp:guest:started")) : null;
    return {
      email: auth.user?.email ?? undefined,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      startedDate: startedDate ?? undefined,
      singleContent: singleContent ?? store.get(editorContentAtom),
      preferences: {},
    };
  }

  private async enqueueGoalDiff(prev: Goals, next: Goals): Promise<void> {
    if (!this.ownerId) return;

    const prevCats = new Map(prev.categories.map((c) => [c.id, c]));
    const nextCats = new Map(next.categories.map((c) => [c.id, c]));
    for (const cat of next.categories) {
      if (JSON.stringify(prevCats.get(cat.id)) !== JSON.stringify(cat)) {
        await this.handleLocalChange({
          entityType: "goal_category",
          entityId: cat.id,
          action: "upsert",
          payload: cat as unknown as Record<string, unknown>,
        });
      }
    }
    for (const cat of prev.categories) {
      if (!nextCats.has(cat.id)) {
        await this.handleLocalChange({
          entityType: "goal_category",
          entityId: cat.id,
          action: "delete",
          payload: { id: cat.id },
        });
      }
    }

    const prevGoals = new Map(prev.goals.map((g) => [g.id, g]));
    const nextGoals = new Map(next.goals.map((g) => [g.id, g]));
    for (const goal of next.goals) {
      if (JSON.stringify(prevGoals.get(goal.id)) !== JSON.stringify(goal)) {
        await this.handleLocalChange({
          entityType: "goal",
          entityId: goal.id,
          action: "upsert",
          payload: goal as unknown as Record<string, unknown>,
        });
      }
    }
    for (const goal of prev.goals) {
      if (!nextGoals.has(goal.id)) {
        await this.handleLocalChange({
          entityType: "goal",
          entityId: goal.id,
          action: "delete",
          payload: { id: goal.id },
        });
      }
    }

    const prevEntries = new Map(prev.entries.map((e) => [e.id, e]));
    const nextEntries = new Map(next.entries.map((e) => [e.id, e]));
    for (const entry of next.entries) {
      if (JSON.stringify(prevEntries.get(entry.id)) !== JSON.stringify(entry)) {
        await this.handleLocalChange({
          entityType: "goal_entry",
          entityId: entry.id,
          action: "upsert",
          payload: entry as unknown as Record<string, unknown>,
        });
      }
    }
    for (const entry of prev.entries) {
      if (!nextEntries.has(entry.id)) {
        await this.handleLocalChange({
          entityType: "goal_entry",
          entityId: entry.id,
          action: "delete",
          payload: { id: entry.id },
        });
      }
    }
  }

  public async handleLocalChange(event: LocalChangeEvent): Promise<void> {
    if (!this.ownerId) return;
    const key = entityKeyOf(event.entityType, event.entityId);
    const revisions = await this.syncStore.getRevisions();
    const baseRevision = revisions[key] ?? null;

    await this.syncStore.enqueue({
      ownerId: this.ownerId,
      deviceId: this.deviceId,
      entityType: event.entityType,
      entityId: event.entityId,
      action: event.action,
      baseRevision,
      payload: event.payload,
      coalesce: true,
    });

    await this.refreshState();

    if (!this.started || this.paused || !isOnline()) return;

    if (event.debounced) {
      if (this.pushDebounceTimer) clearTimeout(this.pushDebounceTimer);
      this.pushDebounceTimer = setTimeout(() => {
        this.pushDebounceTimer = null;
        void this.syncNow();
      }, PUSH_DEBOUNCE_MS);
    } else {
      if (this.pushDebounceTimer) clearTimeout(this.pushDebounceTimer);
      this.pushDebounceTimer = setTimeout(() => {
        this.pushDebounceTimer = null;
        void this.syncNow();
      }, 300);
    }
  }

  public async start(ownerId: string, transport?: SyncTransport): Promise<void> {
    this.ownerId = ownerId;
    this.paused = false;
    if (transport) {
      this.transport = transport;
    } else if (!this.transport) {
      const client = getSupabaseClient();
      if (!client) return;
      this.transport = createSupabaseTransport(client);
    }

    this.attachLocalObservers(ownerId);

    // Reset any stale inFlight flags left over from an interrupted page unload
    const existingOps = await this.syncStore.getAllOperations();
    const stuckIds = existingOps.filter((op) => op.inFlight).map((op) => op.operationId);
    if (stuckIds.length > 0) {
      await this.syncStore.markInFlight(stuckIds, false);
    }

    this.started = true;
    await this.refreshState({ lastError: null });

    // Subscribe to Realtime change notifications
    this.unsubscribeRealtime?.();
    this.unsubscribeRealtime = this.transport.subscribe(ownerId, (remoteDeviceId) => {
      if (remoteDeviceId && remoteDeviceId === this.deviceId) return;
      if (this.realtimeDebounceTimer) clearTimeout(this.realtimeDebounceTimer);
      this.realtimeDebounceTimer = setTimeout(() => {
        this.realtimeDebounceTimer = null;
        void this.syncNow();
      }, REALTIME_DEBOUNCE_MS);
    });

    // Attach browser lifecycle listeners (reconnect, focus, app resume)
    if (!this.unsubscribeBrowser && typeof window !== "undefined") {
      const onOnline = () => {
        void this.refreshState();
        void this.syncNow();
      };
      const onOffline = () => {
        void this.refreshState({ status: "offline" });
      };
      const onFocus = () => {
        void this.syncNow();
      };
      const onVisibility = () => {
        if (isVisible()) void this.syncNow();
      };
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      window.addEventListener("focus", onFocus);
      document.addEventListener("visibilitychange", onVisibility);
      this.unsubscribeBrowser = () => {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
        window.removeEventListener("focus", onFocus);
        document.removeEventListener("visibilitychange", onVisibility);
      };
    }

    // Active foreground fallback poll guarantees updates within 10s even if Realtime drops
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        if (this.started && !this.paused && isOnline() && isVisible()) {
          void this.syncNow();
        }
      }, FOREGROUND_POLL_MS);
    }

    await this.syncNow();
  }

  public async pause(reason?: string): Promise<void> {
    this.paused = true;
    this.started = false;
    this.clearTimers();
    this.unsubscribeRealtime?.();
    this.unsubscribeRealtime = null;
    // Keep local observers attached so offline/paused edits still queue into the persistent outbox!
    await this.refreshState({ status: "paused", lastError: reason ?? null });
  }

  public async stop(): Promise<void> {
    this.started = false;
    this.paused = false;
    this.clearTimers();
    this.unsubscribeRealtime?.();
    this.unsubscribeRealtime = null;
    this.unsubscribeBrowser?.();
    this.unsubscribeBrowser = null;
    this.unsubscribeLocalEvents?.();
    this.unsubscribeLocalEvents = null;
    this.unsubscribeGoals?.();
    this.unsubscribeGoals = null;
    this.unsubscribeSingleEditor?.();
    this.unsubscribeSingleEditor = null;
    await this.syncQueue.catch(() => undefined);
    await this.syncStore.close();
  }

  private clearTimers(): void {
    if (this.pushDebounceTimer) {
      clearTimeout(this.pushDebounceTimer);
      this.pushDebounceTimer = null;
    }
    if (this.realtimeDebounceTimer) {
      clearTimeout(this.realtimeDebounceTimer);
      this.realtimeDebounceTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  public syncNow(): Promise<void> {
    this.syncQueue = this.syncQueue.then(() => this.runSyncCycle()).catch(() => undefined);
    return this.syncQueue;
  }

  private async runSyncCycle(): Promise<void> {
    if (!this.started || this.paused || !this.transport || !this.ownerId) return;
    if (!isOnline()) {
      await this.refreshState({ status: "offline" });
      return;
    }

    this.syncing = true;
    await this.refreshState({ status: "syncing", lastError: null });

    try {
      const bootstrapped = await this.syncStore.isBootstrapped();
      if (!bootstrapped) {
        const snapshot = await this.transport.bootstrap();
        await this.applyBootstrap(snapshot);
        await this.syncStore.setBootstrapped(true);
      }

      // 1. Push bounded batches of ready outbox operations
      await this.flushOutboxBatches();

      // 2. Pull incremental remote changes since cursor
      await this.pullIncrementalChanges();

      await this.syncStore.setLastSyncedAt(new Date().toISOString());
      this.syncing = false;
      await this.refreshState({ lastError: null });
      await this.scheduleNextRetryIfNeeded();
    } catch (error) {
      this.syncing = false;
      if (error instanceof SyncAuthError) {
        await this.pause("Session expired. Sign in again to resume syncing.");
        markSessionExpired();
        return;
      }
      const message = error instanceof Error ? error.message : "Sync failed. Will retry automatically.";
      await this.refreshState({
        status: isOnline() ? "saved" : "offline",
        lastError: message,
      });
      await this.scheduleNextRetryIfNeeded();
    }
  }

  private async scheduleNextRetryIfNeeded(): Promise<void> {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (!this.started || this.paused || !isOnline()) return;
    const ops = await this.syncStore.getAllOperations();
    const waiting = ops.filter((op) => !op.inFlight && op.nextRetryAt > Date.now());
    if (!waiting.length) return;
    const soonest = Math.min(...waiting.map((op) => op.nextRetryAt));
    const delay = Math.max(250, soonest - Date.now());
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.syncNow();
    }, delay);
  }

  private async flushOutboxBatches(): Promise<void> {
    if (!this.transport) return;

    while (true) {
      const ready = sortOperationsForPush(await this.syncStore.getReadyOperations(BATCH_SIZE));
      if (!ready.length) break;

      const ids = ready.map((op) => op.operationId);
      await this.syncStore.markInFlight(ids, true);

      try {
        const response = await this.transport.pushBatch(this.deviceId, ready);
        const byId = new Map(ready.map((op) => [op.operationId, op]));
        const doneIds: string[] = [];

        for (const result of response.results) {
          const op = byId.get(result.operationId);
          if (!op) continue;
          const key = entityKeyOf(result.entityType, result.entityId);

          if (result.status === "applied") {
            doneIds.push(result.operationId);
            if (typeof result.revision === "number") {
              if (op.action === "delete") {
                await this.syncStore.setTombstone(key, result.revision);
              } else {
                await this.syncStore.setRevision(key, result.revision);
              }
            }
          } else if (result.status === "rejected" && result.reason === "deleted_tombstone") {
            // Remote entity was already deleted; honor deletion tombstone and prevent resurrection.
            doneIds.push(result.operationId);
            if (typeof result.revision === "number") {
              await this.syncStore.setTombstone(key, result.revision);
            }
            await this.applyRemoteDeleteLocally(op.entityType, op.entityId);
          } else if (result.status === "conflict") {
            // Preserve both versions and let the user choose resolution without losing edits.
            doneIds.push(result.operationId);
            await this.syncStore.putConflict({
              id: `${key}:${result.remoteRevision ?? Date.now()}`,
              entityType: op.entityType,
              entityId: op.entityId,
              kind: result.conflictKind ?? "edit_conflict",
              detectedAt: new Date().toISOString(),
              localPayload: op.payload,
              remotePayload: result.remotePayload ?? {},
              localRevision: op.baseRevision,
              remoteRevision: result.remoteRevision ?? result.revision ?? 1,
              operationId: op.operationId,
            });
          } else {
            doneIds.push(result.operationId);
          }
        }

        await this.syncStore.removeOperations(doneIds);
      } catch (error) {
        if (error instanceof SyncAuthError) {
          await this.syncStore.markInFlight(ids, false);
          throw error;
        }
        const message = error instanceof Error ? error.message : "Network error";
        await this.syncStore.scheduleRetry(ids, message);
        throw error;
      }
    }
  }

  private async pullIncrementalChanges(): Promise<void> {
    if (!this.transport || !this.started) return;
    let cursor = await this.syncStore.getCursor();

    while (this.started) {
      const response = await this.transport.pullChanges(cursor, 100);
      if (!this.started) return;
      if (response.changes.length > 0) {
        await this.applyChanges(response.changes);
      }
      if (!this.started) return;
      if (response.nextSeq > cursor) {
        cursor = response.nextSeq;
        await this.syncStore.setCursor(cursor);
      }
      if (!response.hasMore || response.changes.length === 0) break;
    }
  }

  private async applyBootstrap(data: BootstrapResponse): Promise<void> {
    const store = getDefaultStore();
    const pendingOps = await this.syncStore.getAllOperations();
    const pendingKeys = new Set(pendingOps.map((op) => op.entityKey));

    // Persist server revisions and tombstones
    const mergedRevs = { ...(await this.syncStore.getRevisions()), ...data.revisions };
    const mergedTombs = { ...(await this.syncStore.getTombstones()), ...data.tombstones };
    await this.syncStore.setRevisions(mergedRevs);
    await this.syncStore.setTombstones(mergedTombs);
    if (data.latestSeq > 0) {
      await this.syncStore.setCursor(data.latestSeq);
    }

    await runWithoutSyncEcho(async () => {
      // 1. Profile & Single mode content
      if (data.profile && !pendingKeys.has(entityKeyOf("profile", this.ownerId ?? ""))) {
        if (typeof data.profile.singleContent === "string") {
          store.set(editorContentAtom, data.profile.singleContent);
          this.previousSingleContent = data.profile.singleContent;
        }
        if (data.profile.startedDate && typeof localStorage !== "undefined") {
          localStorage.setItem(scoped("sp:guest:started"), data.profile.startedDate);
        }
      }

      // 2. Goals (categories, goals, entries)
      if (data.goalCategories.length || data.goals.length || data.goalEntries.length) {
        const localGoals = store.get(goalsAtom);
        const categoriesMap = new Map<string, Category>(localGoals.categories.map((c) => [c.id, c]));
        for (const raw of data.goalCategories) {
          const cat = stripRevision(raw) as unknown as Category;
          if (!pendingKeys.has(entityKeyOf("goal_category", cat.id))) {
            categoriesMap.set(cat.id, cat);
          }
        }
        const goalsMap = new Map<string, Goal>(localGoals.goals.map((g) => [g.id, g]));
        for (const raw of data.goals) {
          const goal = stripRevision(raw) as unknown as Goal;
          if (!pendingKeys.has(entityKeyOf("goal", goal.id))) {
            goalsMap.set(goal.id, goal);
          }
        }
        const entriesMap = new Map<string, Entry>(localGoals.entries.map((e) => [e.id, e]));
        for (const raw of data.goalEntries) {
          const entry = stripRevision(raw) as unknown as Entry;
          if (!pendingKeys.has(entityKeyOf("goal_entry", entry.id))) {
            entriesMap.set(entry.id, entry);
          }
        }
        const merged: Goals = {
          categories: [...categoriesMap.values()],
          goals: [...goalsMap.values()],
          entries: [...entriesMap.values()],
        };
        this.previousGoals = merged;
        store.set(goalsAtom, merged);
      }

      // 3. Documents & order (never overwrite dirty local documents!)
      if (data.documents.length > 0) {
        const remoteDocs = data.documents.map(toClientDocument);
        const remoteById = new Map(remoteDocs.map((d) => [d.id, d]));

        await applyRemoteDocuments((localDocs) => {
          const hasAnyPendingDocs = localDocs.some((d) => pendingKeys.has(entityKeyOf("document", d.id)));
          // If local workspace has zero pending docs (fresh device bootstrap), adopt remote docs directly.
          if (!hasAnyPendingDocs) {
            if (data.documentOrder.length > 0) {
              const ordered: Document[] = [];
              const seen = new Set<string>();
              for (const id of data.documentOrder) {
                const doc = remoteById.get(id);
                if (doc) {
                  ordered.push(doc);
                  seen.add(id);
                }
              }
              for (const doc of remoteDocs) {
                if (!seen.has(doc.id)) ordered.push(doc);
              }
              return ordered;
            }
            return remoteDocs;
          }

          // Otherwise merge carefully without overwriting dirty local documents.
          const merged = new Map<string, Document>();
          for (const localDoc of localDocs) {
            const key = entityKeyOf("document", localDoc.id);
            const remoteDoc = remoteById.get(localDoc.id);
            if (remoteDoc && !pendingKeys.has(key)) {
              merged.set(localDoc.id, remoteDoc);
            } else {
              merged.set(localDoc.id, localDoc);
            }
          }
          for (const remoteDoc of remoteDocs) {
            if (!merged.has(remoteDoc.id)) {
              // Avoid duplicate live daily page on the same date in local IndexedDB unique index
              const dateCollision =
                remoteDoc.dateKey &&
                [...merged.values()].find((d) => d.dateKey === remoteDoc.dateKey && d.id !== remoteDoc.id);
              if (!dateCollision) {
                merged.set(remoteDoc.id, remoteDoc);
              }
            }
          }
          return [...merged.values()];
        });
      }

      // 4. Calendar blocks
      if (data.calendarBlocks.length > 0) {
        const db = await openCalendarDB();
        const existingBlocks = await db.getAll("blocks");
        db.close();
        const blockMap = new Map<string, Block>(existingBlocks.map((b) => [b.id, b]));
        for (const raw of data.calendarBlocks) {
          const block = stripRevision(raw) as unknown as Block;
          if (!pendingKeys.has(entityKeyOf("calendar_block", block.id))) {
            blockMap.set(block.id, block);
          }
        }
        await replaceAllCalendarBlocks([...blockMap.values()]);
      }

      // 5. Snapshots
      if (data.snapshots.length > 0) {
        const localSnaps = readLocalSnapshots();
        const snapMap = new Map(localSnaps.map((s) => [s.id, s]));
        for (const raw of data.snapshots) {
          const snap = stripRevision(raw) as unknown as Snapshot;
          if (!pendingKeys.has(entityKeyOf("snapshot", snap.id))) {
            snapMap.set(snap.id, snap);
          }
        }
        writeLocalSnapshots(
          [...snapMap.values()].sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
        );
      }

      // 6. Completed tasks history
      if (data.completedTasks.length > 0) {
        const localCompleted = readLocalCompletedTasks();
        const compMap = new Map(localCompleted.map((c) => [c.id, c]));
        for (const raw of data.completedTasks) {
          const item = stripRevision(raw) as unknown as CompletedTask;
          if (!pendingKeys.has(entityKeyOf("completed_task", item.id))) {
            compMap.set(item.id, item);
          }
        }
        writeLocalCompletedTasks(
          [...compMap.values()].sort((a, b) => b.completedAt.localeCompare(a.completedAt)),
        );
      }
    });
  }

  private async applyChanges(changes: PullChangeItem[]): Promise<void> {
    const store = getDefaultStore();
    const tombstones = await this.syncStore.getTombstones();

    for (const change of changes) {
      // Skip our own echoed changes (we already recorded their revision in pushBatch)
      if (change.deviceId && change.deviceId === this.deviceId) {
        continue;
      }

      const key = entityKeyOf(change.entityType, change.entityId);
      const tombstoneRev = tombstones[key];
      if (change.action === "upsert" && tombstoneRev && change.revision <= tombstoneRev) {
        // Never resurrect a deleted record from a stale change event
        continue;
      }

      const hasPending = await this.syncStore.hasPendingForEntity(key);

      if (change.action === "delete") {
        await this.syncStore.setTombstone(key, change.revision);
        if (hasPending && change.entityType === "document") {
          const pendingOps = await this.syncStore.getPendingForEntity(key);
          const localPayload = pendingOps.at(-1)?.payload ?? {};
          await this.syncStore.putConflict({
            id: `${key}:delete:${change.revision}`,
            entityType: change.entityType,
            entityId: change.entityId,
            kind: "delete_conflict",
            detectedAt: new Date().toISOString(),
            localPayload,
            remotePayload: { id: change.entityId, deleted: true },
            localRevision: pendingOps.at(-1)?.baseRevision ?? null,
            remoteRevision: change.revision,
          });
          continue;
        }
        await this.applyRemoteDeleteLocally(change.entityType, change.entityId);
        continue;
      }

      // Upsert change
      const payload = change.payload ?? {};
      if (hasPending && (change.entityType === "document" || change.entityType === "calendar_block")) {
        const pendingOps = await this.syncStore.getPendingForEntity(key);
        const localPayload = pendingOps.at(-1)?.payload ?? {};
        if (
          change.entityType !== "document" ||
          documentContentDiffers(localPayload, payload)
        ) {
          // NEVER overwrite an unsynchronized local document — preserve both versions as conflict!
          await this.syncStore.putConflict({
            id: `${key}:${change.revision}`,
            entityType: change.entityType,
            entityId: change.entityId,
            kind: "edit_conflict",
            detectedAt: new Date().toISOString(),
            localPayload,
            remotePayload: payload,
            localRevision: pendingOps.at(-1)?.baseRevision ?? null,
            remoteRevision: change.revision,
            operationId: pendingOps.at(-1)?.operationId,
          });
          continue;
        }
      }

      await this.syncStore.setRevision(key, change.revision);

      await runWithoutSyncEcho(async () => {
        switch (change.entityType) {
          case "profile": {
            if (typeof payload.singleContent === "string") {
              store.set(editorContentAtom, payload.singleContent);
              this.previousSingleContent = payload.singleContent;
            }
            if (typeof payload.startedDate === "string" && typeof localStorage !== "undefined") {
              localStorage.setItem(scoped("sp:guest:started"), payload.startedDate);
            }
            break;
          }
          case "document": {
            const incoming = toClientDocument(payload);
            const currentDocs = store.get(documentsAtom);
            // Check for daily-page date collision against a DIFFERENT local document ID
            const colliding = incoming.dateKey
              ? currentDocs.find((d) => d.dateKey === incoming.dateKey && d.id !== incoming.id)
              : undefined;
            if (colliding) {
              const collidingDirty = await this.syncStore.hasPendingForEntity(
                entityKeyOf("document", colliding.id),
              );
              if (collidingDirty || colliding.content.trim().length > 0) {
                await this.syncStore.putConflict({
                  id: `${entityKeyOf("document", colliding.id)}:date:${change.revision}`,
                  entityType: "document",
                  entityId: colliding.id,
                  kind: "date_collision",
                  detectedAt: new Date().toISOString(),
                  localPayload: colliding as unknown as Record<string, unknown>,
                  remotePayload: payload,
                  localRevision: null,
                  remoteRevision: change.revision,
                });
                return;
              }
              // Replace untouched empty placeholder daily page with the real cloud daily page
              await applyRemoteDocuments((docs) => docs.map((d) => (d.id === colliding.id ? incoming : d)));
              return;
            }
            await applyRemoteDocuments((docs) => {
              const idx = docs.findIndex((d) => d.id === incoming.id);
              if (idx >= 0) {
                const next = [...docs];
                next[idx] = incoming;
                return next;
              }
              return [...docs, incoming];
            });
            break;
          }
          case "document_order": {
            const orderedIds = Array.isArray(payload.orderedIds) ? (payload.orderedIds as string[]) : [];
            if (orderedIds.length > 0) {
              await applyRemoteDocuments((docs) => {
                const byId = new Map(docs.map((d) => [d.id, d]));
                const ordered: Document[] = [];
                const seen = new Set<string>();
                for (const id of orderedIds) {
                  const found = byId.get(id);
                  if (found) {
                    ordered.push(found);
                    seen.add(id);
                  }
                }
                for (const doc of docs) {
                  if (!seen.has(doc.id)) ordered.push(doc);
                }
                return ordered;
              });
            }
            break;
          }
          case "goal_category": {
            const cat = stripRevision(payload) as unknown as Category;
            const current = store.get(goalsAtom);
            const next: Goals = {
              ...current,
              categories: current.categories.some((c) => c.id === cat.id)
                ? current.categories.map((c) => (c.id === cat.id ? cat : c))
                : [...current.categories, cat],
            };
            this.previousGoals = next;
            store.set(goalsAtom, next);
            break;
          }
          case "goal": {
            const goal = stripRevision(payload) as unknown as Goal;
            const current = store.get(goalsAtom);
            const next: Goals = {
              ...current,
              goals: current.goals.some((g) => g.id === goal.id)
                ? current.goals.map((g) => (g.id === goal.id ? goal : g))
                : [...current.goals, goal],
            };
            this.previousGoals = next;
            store.set(goalsAtom, next);
            break;
          }
          case "goal_entry": {
            const entry = stripRevision(payload) as unknown as Entry;
            const current = store.get(goalsAtom);
            const next: Goals = {
              ...current,
              entries: current.entries.some((e) => e.id === entry.id)
                ? current.entries.map((e) => (e.id === entry.id ? entry : e))
                : [...current.entries, entry],
            };
            this.previousGoals = next;
            store.set(goalsAtom, next);
            break;
          }
          case "calendar_block": {
            const block = stripRevision(payload) as unknown as Block;
            await applyRemoteCalendarBlock(block.id, block);
            break;
          }
          case "snapshot": {
            const snap = stripRevision(payload) as unknown as Snapshot;
            const existing = readLocalSnapshots().filter((s) => s.id !== snap.id);
            writeLocalSnapshots([snap, ...existing].sort((a, b) => b.timestamp.localeCompare(a.timestamp)));
            break;
          }
          case "completed_task": {
            const task = stripRevision(payload) as unknown as CompletedTask;
            const existing = readLocalCompletedTasks().filter((t) => t.id !== task.id);
            writeLocalCompletedTasks([task, ...existing].sort((a, b) => b.completedAt.localeCompare(a.completedAt)));
            break;
          }
        }
      });
    }
  }

  private async applyRemoteDeleteLocally(entityType: SyncEntityType, entityId: string): Promise<void> {
    const store = getDefaultStore();
    await runWithoutSyncEcho(async () => {
      switch (entityType) {
        case "document": {
          await applyRemoteDocuments((docs) => docs.filter((d) => d.id !== entityId));
          break;
        }
        case "goal_category": {
          const current = store.get(goalsAtom);
          const next = { ...current, categories: current.categories.filter((c) => c.id !== entityId) };
          this.previousGoals = next;
          store.set(goalsAtom, next);
          break;
        }
        case "goal": {
          const current = store.get(goalsAtom);
          const next = { ...current, goals: current.goals.filter((g) => g.id !== entityId) };
          this.previousGoals = next;
          store.set(goalsAtom, next);
          break;
        }
        case "goal_entry": {
          const current = store.get(goalsAtom);
          const next = { ...current, entries: current.entries.filter((e) => e.id !== entityId) };
          this.previousGoals = next;
          store.set(goalsAtom, next);
          break;
        }
        case "calendar_block": {
          await applyRemoteCalendarBlock(entityId, null);
          break;
        }
        case "snapshot": {
          writeLocalSnapshots(readLocalSnapshots().filter((s) => s.id !== entityId));
          break;
        }
        case "completed_task": {
          writeLocalCompletedTasks(readLocalCompletedTasks().filter((t) => t.id !== entityId));
          break;
        }
        default:
          break;
      }
    });
  }

  public async resolveConflict(
    conflictId: string,
    resolution: "keep_local" | "use_cloud" | "keep_both" | "merge",
  ): Promise<void> {
    const conflicts = await this.syncStore.getConflicts();
    const conflict = conflicts.find((c) => c.id === conflictId);
    if (!conflict || !this.ownerId) return;

    const key = entityKeyOf(conflict.entityType, conflict.entityId);

    if (resolution === "use_cloud") {
      await this.syncStore.removeOperationsForEntity(key);
      await this.syncStore.setRevision(key, conflict.remoteRevision);
      if (conflict.kind === "delete_conflict") {
        await this.applyRemoteDeleteLocally(conflict.entityType, conflict.entityId);
      } else if (conflict.entityType === "document") {
        const remoteDoc = toClientDocument(conflict.remotePayload);
        await applyRemoteDocuments((docs) => {
          const filtered = docs.filter((d) => d.id !== conflict.entityId && d.id !== remoteDoc.id);
          return [...filtered, remoteDoc];
        });
      } else if (conflict.entityType === "calendar_block") {
        await applyRemoteCalendarBlock(conflict.entityId, stripRevision(conflict.remotePayload) as unknown as Block);
      }
      await this.syncStore.deleteConflict(conflictId);
      await this.refreshState();
      return;
    }

    if (resolution === "keep_local") {
      await this.syncStore.removeOperationsForEntity(key);
      await this.syncStore.setRevision(key, conflict.remoteRevision);
      await this.syncStore.enqueue({
        ownerId: this.ownerId,
        deviceId: this.deviceId,
        entityType: conflict.entityType,
        entityId: conflict.entityId,
        action: "upsert",
        baseRevision: conflict.remoteRevision,
        payload: conflict.localPayload,
        coalesce: false,
      });
      await this.syncStore.deleteConflict(conflictId);
      await this.refreshState();
      void this.syncNow();
      return;
    }

    if (resolution === "keep_both" && conflict.entityType === "document") {
      const remoteDoc = toClientDocument(conflict.remotePayload);
      const localDoc = toClientDocument(conflict.localPayload);
      const copyTitleBase = localDoc.title || localDoc.dateKey || "Page";
      const copyId = crypto.randomUUID();
      const copyDoc: Document = {
        id: copyId,
        title: `${copyTitleBase} (conflict copy)`,
        dateKey: undefined,
        content: localDoc.content,
        lastModified: Date.now(),
        pinned: false,
        tasks: reconcile({ id: copyId, content: "", lastModified: Date.now() }, localDoc.content),
        version: crypto.randomUUID(),
      };

      await this.syncStore.removeOperationsForEntity(key);
      await this.syncStore.setRevision(entityKeyOf("document", remoteDoc.id), conflict.remoteRevision);

      await applyRemoteDocuments((docs) => {
        const rest = docs.filter((d) => d.id !== conflict.entityId && d.id !== remoteDoc.id);
        return [...rest, remoteDoc, copyDoc];
      });

      await this.syncStore.enqueue({
        ownerId: this.ownerId,
        deviceId: this.deviceId,
        entityType: "document",
        entityId: copyDoc.id,
        action: "upsert",
        baseRevision: null,
        payload: copyDoc as unknown as Record<string, unknown>,
      });
      await this.syncStore.deleteConflict(conflictId);
      await this.refreshState();
      void this.syncNow();
      return;
    }

    if (resolution === "merge" && conflict.entityType === "document") {
      const remoteDoc = toClientDocument(conflict.remotePayload);
      const localDoc = toClientDocument(conflict.localPayload);
      const mergedContent = [
        localDoc.content.trimEnd(),
        "",
        "--- Cloud version ---",
        remoteDoc.content.trimStart(),
      ]
        .join("\n")
        .trim();

      const mergedDoc: Document = {
        ...remoteDoc,
        content: mergedContent,
        lastModified: Date.now(),
        tasks: reconcile(remoteDoc, mergedContent),
        completed: { ...remoteDoc.completed, ...localDoc.completed },
        version: crypto.randomUUID(),
      };

      await this.syncStore.removeOperationsForEntity(key);
      await this.syncStore.setRevision(entityKeyOf("document", mergedDoc.id), conflict.remoteRevision);

      await applyRemoteDocuments((docs) => {
        const rest = docs.filter((d) => d.id !== conflict.entityId && d.id !== mergedDoc.id);
        return [...rest, mergedDoc];
      });

      await this.syncStore.enqueue({
        ownerId: this.ownerId,
        deviceId: this.deviceId,
        entityType: "document",
        entityId: mergedDoc.id,
        action: "upsert",
        baseRevision: conflict.remoteRevision,
        payload: mergedDoc as unknown as Record<string, unknown>,
        coalesce: false,
      });
      await this.syncStore.deleteConflict(conflictId);
      await this.refreshState();
      void this.syncNow();
    }
  }
}

let singletonEngine: SyncEngine | null = null;

export function getSyncEngine(): SyncEngine {
  singletonEngine ??= new SyncEngine();
  return singletonEngine;
}

export function resetSyncEngineForTests(): void {
  singletonEngine = null;
}
