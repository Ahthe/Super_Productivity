import { atom, getDefaultStore } from "jotai";
import { applyRemoteDocuments, documentsAtom, type Document } from "../../utils/atoms/multi-document";
import {
  acknowledgeDirtySyncMarkers,
  readDirtySyncMarkers,
  readWorkspacePages,
  type DirtySyncAck,
} from "../pages/repository";
import {
  mergeRemoteHistoricalActivity,
  removeRemoteHistoricalActivity,
  type DurableCompletionRecord,
} from "../goals/historical-activity";
import { editorContentAtom } from "../../utils/atoms/editor";
import { LOCAL_STORAGE_KEYS } from "../../utils/constants";
import { storage as openCalendarDB } from "../calendar/storage";
import type { Block } from "../calendar/timeline";
import type { CompletedTask } from "../editor/tasks/task-storage";
import {
  categoryColorsAtom,
  reconcileRemoteCategoryColor,
  categoryPayload,
  type CategoryColor,
} from "../goals/category-colors";
import { goalsAtom, type Category, type Entry, type Goal, type Goals } from "../goals/model";
import {
  fitnessAtom,
  hasFitnessRecords,
  mergeFitnessData,
  normalizeFitnessData,
} from "../fitness/model";
import { DEFAULT_FITNESS_DATA, type FitnessData } from "../fitness/types";
import {
  DEFAULT_PRAYER_PREFS,
  normalizePrayerPrefs,
  prayerPrefsAtom,
  type PrayerPrefs,
} from "../companion/prayer-times";
import { reconcile } from "../goals/tasks";
import type { Snapshot } from "../snapshots/snapshot-storage";
import { toast } from "sonner";
import { authStateAtom, markSessionExpired } from "./auth";
import { isApplyingRemoteSync, onLocalSyncChange, runWithoutSyncEcho, type LocalChangeEvent, type SyncEntityType } from "./events";
import { createSyncStore, entityKeyOf, type OutboxOperation, type SyncConflict, type SyncStore } from "./outbox";
import { mergeCalendarBlockRecords, mergeDocumentRecords, mergeGoalRecords, reconcileDocumentText } from "./reconcile";
import { stopFocusRuntimeForSignOut } from "../focus/timer-engine";
import {
  saveQuarantinedGenerationEdits,
  setStoredWorkspaceGeneration,
} from "./reset";
import { saveRecoveryEntry } from "./recovery-history";
import { accountIdFromScope, scope, scoped } from "./scope";
import { getSupabaseClient } from "./supabase";
import {
  createSupabaseTransport,
  SyncAuthError,
  SyncGenerationMismatchError,
  type BootstrapResponse,
  type PullChangeItem,
  type RealtimeChannelStatus,
  type SyncTransport,
} from "./transport";

export type SyncDisplayStatus = "saved" | "syncing" | "offline" | "paused" | "conflict";

export type SyncEngineState = {
  status: SyncDisplayStatus;
  pendingCount: number;
  conflictCount: number;
  lastSyncedAt: string | null;
  lastError: string | null;
  consecutiveErrors: number;
  realtimeConnected: boolean;
  deviceId: string;
  activeAccountId: string | null;
  isBootstrapped: boolean;
};

const DEVICE_ID_KEY = "sp:device-id";
const BATCH_SIZE = 25;
const TYPING_DEBOUNCE_MS = 500;
const TYPING_MAX_WAIT_MS = 2000;
const STRUCTURAL_DEBOUNCE_MS = 200;
const REALTIME_DEBOUNCE_MS = 150;
const ACTIVE_POLL_MS = 4000;
const QUIET_POLL_MS = 10000;
const IDLE_POLL_MS = 20000;
const DEEP_IDLE_POLL_MS = 35000;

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
  historical_activity: 9,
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
  consecutiveErrors: 0,
  realtimeConnected: false,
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
  const trashedAt = typeof clean.trashedAt === "number" ? clean.trashedAt : undefined;
  return {
    id: String(clean.id),
    content: typeof clean.content === "string" ? clean.content : "",
    lastModified: typeof clean.lastModified === "number" ? clean.lastModified : Date.now(),
    dateKey: trashedAt === undefined && typeof clean.dateKey === "string" ? clean.dateKey : undefined,
    title: typeof clean.title === "string" ? clean.title : undefined,
    pinned: trashedAt === undefined ? Boolean(clean.pinned) : false,
    trashedAt,
    trashedDateKey: typeof clean.trashedDateKey === "string" ? clean.trashedDateKey : undefined,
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

function stableJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null && b == null) return true;
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function documentPayloadMatches(opPayload: Record<string, unknown>, doc: Document): boolean {
  if (
    String(opPayload.content ?? "") !== doc.content ||
    String(opPayload.title ?? "") !== String(doc.title ?? "") ||
    String(opPayload.dateKey ?? "") !== String(doc.dateKey ?? "") ||
    Boolean(opPayload.pinned) !== Boolean(doc.pinned) ||
    (opPayload.trashedAt ?? null) !== (doc.trashedAt ?? null) ||
    String(opPayload.trashedDateKey ?? "") !== String(doc.trashedDateKey ?? "")
  ) {
    return false;
  }
  return (
    stableJsonEqual(opPayload.tasks ?? [], doc.tasks ?? []) &&
    stableJsonEqual(opPayload.completed ?? {}, doc.completed ?? {}) &&
    stableJsonEqual(opPayload.modules ?? [], doc.modules ?? []) &&
    stableJsonEqual(opPayload.scheduleDates ?? {}, doc.scheduleDates ?? {}) &&
    stableJsonEqual(opPayload.scheduleInstants ?? {}, doc.scheduleInstants ?? {}) &&
    stableJsonEqual(opPayload.retainedBlocks ?? {}, doc.retainedBlocks ?? {})
  );
}

function isAutoCreatedBlankPlaceholder(doc: Document, allDocs: Document[], isBootstrapped: boolean): boolean {
  if (isBootstrapped) return false;
  if (allDocs.length !== 1) return false;
  return (
    doc.content === "" &&
    !doc.title &&
    !doc.pinned &&
    doc.trashedAt === undefined &&
    (!doc.tasks || doc.tasks.length === 0) &&
    (!doc.modules || doc.modules.length === 0) &&
    (!doc.completed || Object.keys(doc.completed).length === 0) &&
    (!doc.retainedBlocks || Object.keys(doc.retainedBlocks).length === 0)
  );
}

export class SyncEngine {
  private syncStore: SyncStore;
  private transport: SyncTransport | null = null;
  private ownerId: string | null = null;
  private workspaceId: string;
  private deviceId: string;
  private syncing = false;
  private started = false;
  private paused = false;
  private sessionGeneration = 0;
  private serverWorkspaceGeneration: number | null = null;
  private activeCycle: Promise<void> | null = null;
  private rerunRequested = false;
  private rerunWaiters: Array<() => void> = [];
  private pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pushMaxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private realtimeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private realtimeReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private realtimeReconnectAttempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private realtimeConnected = false;
  private authRefreshAttempted = false;
  private consecutiveErrors = 0;
  private lastActivityAt = Date.now();
  private lastRecoveryToastAt = 0;
  private tabChannel: BroadcastChannel | null = null;
  private resetChannel: BroadcastChannel | null = null;
  private unsubscribeRealtime: (() => void) | null = null;
  private unsubscribeLocalEvents: (() => void) | null = null;
  private unsubscribeGoals: (() => void) | null = null;
  private unsubscribeFitness: (() => void) | null = null;
  private unsubscribePrayerPrefs: (() => void) | null = null;
  private unsubscribeSingleEditor: (() => void) | null = null;
  private unsubscribeBrowser: (() => void) | null = null;
  private previousGoals: Goals;
  private previousFitness: FitnessData;
  private previousPrayerPrefs: PrayerPrefs;
  private previousSingleContent: string;
  private knownProfilePreferences: Record<string, unknown> = {};

  constructor(options?: { syncStore?: SyncStore; transport?: SyncTransport; deviceId?: string; workspaceId?: string }) {
    this.workspaceId = options?.workspaceId ?? scope;
    this.syncStore = options?.syncStore ?? createSyncStore(this.workspaceId);
    this.transport = options?.transport ?? null;
    this.deviceId = options?.deviceId ?? getOrCreateDeviceId();
    const store = getDefaultStore();
    this.previousGoals = store.get(goalsAtom);
    this.previousFitness = store.get(fitnessAtom);
    this.previousPrayerPrefs = store.get(prayerPrefsAtom);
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
    } else if (this.syncing || this.rerunRequested) {
      status = "syncing";
    } else {
      status = "saved";
    }

    const prev = store.get(syncStateAtom);
    const next: SyncEngineState = {
      ...prev,
      status,
      pendingCount: ops.length,
      conflictCount: conflicts.length,
      lastSyncedAt,
      isBootstrapped,
      consecutiveErrors: this.consecutiveErrors,
      realtimeConnected: this.realtimeConnected,
      deviceId: this.deviceId,
      activeAccountId: this.ownerId ?? accountIdFromScope(scope),
      lastError: override?.lastError !== undefined ? override.lastError : prev.lastError,
    };
    if (
      prev.status !== next.status ||
      prev.pendingCount !== next.pendingCount ||
      prev.conflictCount !== next.conflictCount ||
      prev.lastSyncedAt !== next.lastSyncedAt ||
      prev.isBootstrapped !== next.isBootstrapped ||
      prev.consecutiveErrors !== next.consecutiveErrors ||
      prev.realtimeConnected !== next.realtimeConnected ||
      prev.deviceId !== next.deviceId ||
      prev.activeAccountId !== next.activeAccountId ||
      prev.lastError !== next.lastError
    ) {
      store.set(syncStateAtom, next);
    }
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

    if (!this.unsubscribeFitness) {
      this.previousFitness = store.get(fitnessAtom);
      this.unsubscribeFitness = store.sub(fitnessAtom, () => {
        const next = store.get(fitnessAtom);
        if (isApplyingRemoteSync()) {
          this.previousFitness = next;
          return;
        }
        if (JSON.stringify(next) === JSON.stringify(this.previousFitness)) return;
        this.previousFitness = next;
        void this.handleLocalChange({
          entityType: "profile",
          entityId: ownerId,
          action: "upsert",
          payload: this.buildProfilePayload(),
          debounced: false,
        });
      });
    }

    if (!this.unsubscribePrayerPrefs) {
      this.previousPrayerPrefs = store.get(prayerPrefsAtom);
      this.unsubscribePrayerPrefs = store.sub(prayerPrefsAtom, () => {
        const next = store.get(prayerPrefsAtom);
        if (isApplyingRemoteSync()) {
          this.previousPrayerPrefs = next;
          return;
        }
        if (JSON.stringify(next) === JSON.stringify(this.previousPrayerPrefs)) return;
        this.previousPrayerPrefs = next;
        void this.handleLocalChange({
          entityType: "profile",
          entityId: ownerId,
          action: "upsert",
          payload: this.buildProfilePayload(),
          debounced: false,
        });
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
    const fitness = store.get(fitnessAtom);
    const prayerPrefs = store.get(prayerPrefsAtom);
    return {
      email: auth.user?.email ?? undefined,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      startedDate: startedDate ?? undefined,
      singleContent: singleContent ?? store.get(editorContentAtom),
      preferences: {
        ...this.knownProfilePreferences,
        fitness,
        prayerPrefs,
      },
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
          payload: categoryPayload(cat, prevCats.get(cat.id)),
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
      localVersion: event.localVersion,
      localGeneration: event.localGeneration,
      workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
      coalesce: true,
    });

    // Conditionally acknowledge ONLY the exact version/generation just enqueued so a slower
    // older async enqueue can never clear a recovery marker belonging to a newer local edit.
    if (
      (event.entityType === "document" || event.entityType === "document_order") &&
      (event.localVersion !== undefined || event.localGeneration !== undefined)
    ) {
      await acknowledgeDirtySyncMarkers(
        [
          {
            key,
            version: event.localVersion,
            generation: event.localGeneration,
          },
        ],
        this.workspaceId,
      );
    }

    this.lastActivityAt = Date.now();
    // Skip redundant 4-store IDB status reads on every single character during an active typing burst;
    // the first keystroke updates status and the upcoming scheduled push refreshes on completion.
    const midTypingBurst = Boolean(event.debounced) && this.pushDebounceTimer !== null;
    if (!midTypingBurst) {
      await this.refreshState();
    }

    if (!this.started || this.paused || !isOnline()) return;

    this.schedulePush(Boolean(event.debounced));
  }

  private schedulePush(isTypingEdit: boolean): void {
    if (!this.started || this.paused || !isOnline()) return;

    const triggerUpload = () => {
      if (this.pushDebounceTimer) {
        clearTimeout(this.pushDebounceTimer);
        this.pushDebounceTimer = null;
      }
      if (this.pushMaxWaitTimer) {
        clearTimeout(this.pushMaxWaitTimer);
        this.pushMaxWaitTimer = null;
      }
      void this.syncNow();
    };

    if (isTypingEdit) {
      if (this.pushDebounceTimer) clearTimeout(this.pushDebounceTimer);
      this.pushDebounceTimer = setTimeout(triggerUpload, TYPING_DEBOUNCE_MS);
      // Guarantee periodic uploads (<= 2s) even during uninterrupted continuous typing
      if (!this.pushMaxWaitTimer) {
        this.pushMaxWaitTimer = setTimeout(triggerUpload, TYPING_MAX_WAIT_MS);
      }
    } else {
      if (this.pushDebounceTimer) clearTimeout(this.pushDebounceTimer);
      if (this.pushMaxWaitTimer) {
        clearTimeout(this.pushMaxWaitTimer);
        this.pushMaxWaitTimer = null;
      }
      this.pushDebounceTimer = setTimeout(triggerUpload, STRUCTURAL_DEBOUNCE_MS);
    }
  }

  private subscribeRealtime(ownerId: string, gen: number): void {
    if (!this.transport) return;
    if (this.realtimeReconnectTimer) {
      clearTimeout(this.realtimeReconnectTimer);
      this.realtimeReconnectTimer = null;
    }
    this.unsubscribeRealtime?.();
    this.realtimeConnected = false;

    this.unsubscribeRealtime = this.transport.subscribe(
      ownerId,
      (remoteDeviceId) => {
        if (gen !== this.sessionGeneration || !this.started || this.paused) return;
        if (remoteDeviceId && remoteDeviceId === this.deviceId) return;
        this.lastActivityAt = Date.now();
        if (this.realtimeDebounceTimer) clearTimeout(this.realtimeDebounceTimer);
        this.realtimeDebounceTimer = setTimeout(() => {
          this.realtimeDebounceTimer = null;
          if (gen === this.sessionGeneration && this.started && !this.paused) {
            void this.syncNow();
          }
        }, REALTIME_DEBOUNCE_MS);
      },
      (status: RealtimeChannelStatus) => {
        if (gen !== this.sessionGeneration) return;
        if (status === "SUBSCRIBED") {
          const wasDisconnected = !this.realtimeConnected;
          this.realtimeConnected = true;
          this.realtimeReconnectAttempts = 0;
          if (this.realtimeReconnectTimer) {
            clearTimeout(this.realtimeReconnectTimer);
            this.realtimeReconnectTimer = null;
          }
          this.lastActivityAt = Date.now();
          if (wasDisconnected && this.started && !this.paused && isOnline()) {
            void this.syncNow();
          }
        } else {
          this.realtimeConnected = false;
          // If Realtime drops while browser remains online, schedule bounded backoff reconnect
          // while adaptive foreground polling continues to deliver changes uninterrupted.
          if (this.started && !this.paused && isOnline() && !this.realtimeReconnectTimer) {
            const delay = Math.min(30_000, 2000 * 2 ** Math.min(this.realtimeReconnectAttempts, 4));
            this.realtimeReconnectAttempts++;
            this.realtimeReconnectTimer = setTimeout(() => {
              this.realtimeReconnectTimer = null;
              if (gen === this.sessionGeneration && this.started && !this.paused && isOnline() && !this.realtimeConnected && this.ownerId) {
                this.subscribeRealtime(this.ownerId, gen);
              }
            }, delay);
          }
        }
        void this.refreshState();
      },
    );
  }

  private scheduleNextPoll(gen: number): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (gen !== this.sessionGeneration || !this.started || this.paused) return;
    if (!isVisible()) return;

    const idleMs = Date.now() - this.lastActivityAt;
    const interval =
      idleMs < 30_000
        ? ACTIVE_POLL_MS
        : idleMs < 120_000
          ? QUIET_POLL_MS
          : idleMs < 300_000
            ? IDLE_POLL_MS
            : DEEP_IDLE_POLL_MS;

    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (gen !== this.sessionGeneration || !this.started || this.paused) return;
      if (isOnline() && isVisible()) {
        void this.syncNow().finally(() => this.scheduleNextPoll(gen));
      } else {
        this.scheduleNextPoll(gen);
      }
    }, interval);
  }

  public async start(ownerId: string, transport?: SyncTransport): Promise<void> {
    const gen = ++this.sessionGeneration;
    this.ownerId = ownerId;
    this.paused = false;
    this.authRefreshAttempted = false;
    this.consecutiveErrors = 0;
    this.lastActivityAt = Date.now();

    if (transport) {
      this.transport = transport;
    } else if (!this.transport) {
      const client = getSupabaseClient();
      if (!client) return;
      this.transport = createSupabaseTransport(client);
    }

    this.attachLocalObservers(ownerId);

    // Load known server workspace generation (null on legacy 001-006 servers)
    this.serverWorkspaceGeneration = await this.syncStore.getWorkspaceGeneration();
    if (gen !== this.sessionGeneration) return;

    // Reset any stale inFlight flags left over from an interrupted page unload
    const existingOps = await this.syncStore.getAllOperations();
    if (gen !== this.sessionGeneration) return;
    const stuckIds = existingOps.filter((op) => op.inFlight).map((op) => op.operationId);
    if (stuckIds.length > 0) {
      await this.syncStore.markInFlight(stuckIds, false);
    }

    // Reconcile any committed local IndexedDB page writes that crashed before reaching the outbox
    await this.reconcileDirtyLocalDocuments();
    if (gen !== this.sessionGeneration) return;

    this.started = true;
    await this.refreshState({ lastError: null });

    // Multi-tab coordination inside the same browser profile
    if (typeof BroadcastChannel !== "undefined") {
      this.tabChannel?.close();
      this.tabChannel = new BroadcastChannel(`sp-sync-coord-${this.workspaceId}`);
      this.tabChannel.onmessage = (ev) => {
        if (gen !== this.sessionGeneration || !this.started || this.paused) return;
        const msg = ev.data as { type?: string; fromTab?: string } | null;
        if (msg?.type === "synced" && isVisible() && isOnline()) {
          void this.refreshState();
        }
      };

      // Cross-tab account reset fencing: immediately pause stale writers & refresh fresh generation
      this.resetChannel?.close();
      this.resetChannel = new BroadcastChannel("sp:account-reset");
      this.resetChannel.onmessage = (ev) => {
        if (gen !== this.sessionGeneration) return;
        const msg = ev.data as { type?: string; userId?: string; generation?: number } | null;
        if (msg?.type === "account-reset" && msg.userId === ownerId) {
          void this.handleWorkspaceGenerationMismatch(gen, msg.generation);
        }
      };
    }

    // Subscribe to Realtime change notifications with reconnect awareness
    this.subscribeRealtime(ownerId, gen);

    // Attach browser lifecycle listeners (reconnect, focus, PWA resume, pagehide best-effort flush)
    this.unsubscribeBrowser?.();
    if (typeof window !== "undefined") {
      const wakeAndSync = () => {
        if (gen !== this.sessionGeneration || !this.started || this.paused) return;
        this.lastActivityAt = Date.now();
        this.authRefreshAttempted = false;
        if (isOnline()) {
          if (!this.realtimeConnected && this.ownerId) {
            this.realtimeReconnectAttempts = 0;
            this.subscribeRealtime(this.ownerId, gen);
          }
          void this.syncNow();
          this.scheduleNextPoll(gen);
        }
      };
      const onOnline = () => {
        void this.refreshState();
        wakeAndSync();
      };
      const onOffline = () => {
        this.realtimeConnected = false;
        void this.refreshState({ status: "offline" });
      };
      const onFocus = () => {
        wakeAndSync();
      };
      const onPageShow = () => {
        wakeAndSync();
      };
      const flushBestEffort = () => {
        if (gen !== this.sessionGeneration || !this.started || this.paused || !isOnline()) return;
        if (this.pushDebounceTimer || this.pushMaxWaitTimer) {
          if (this.pushDebounceTimer) {
            clearTimeout(this.pushDebounceTimer);
            this.pushDebounceTimer = null;
          }
          if (this.pushMaxWaitTimer) {
            clearTimeout(this.pushMaxWaitTimer);
            this.pushMaxWaitTimer = null;
          }
          void this.syncNow();
        }
      };
      const onVisibility = () => {
        if (isVisible()) {
          wakeAndSync();
        } else {
          if (this.pollTimer) {
            clearTimeout(this.pollTimer);
            this.pollTimer = null;
          }
          flushBestEffort();
        }
      };
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      window.addEventListener("focus", onFocus);
      window.addEventListener("pageshow", onPageShow);
      window.addEventListener("pagehide", flushBestEffort);
      document.addEventListener("visibilitychange", onVisibility);
      this.unsubscribeBrowser = () => {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("offline", onOffline);
        window.removeEventListener("focus", onFocus);
        window.removeEventListener("pageshow", onPageShow);
        window.removeEventListener("pagehide", flushBestEffort);
        document.removeEventListener("visibilitychange", onVisibility);
      };
    }

    await this.syncNow();
    this.scheduleNextPoll(gen);
  }

  /**
   * Version-aware durable crash recovery.
   * Compares every unacknowledged IndexedDB mutation marker against actual committed local
   * state and all pending/in-flight outbox operations. Stale unsent ops are safely coalesced
   * with the newest local state; in-flight ops are preserved while newer mutations queue
   * behind them; markers are acknowledged strictly conditionally by version & generation.
   */
  public async reconcileDirtyLocalDocuments(ownerOverride?: string): Promise<{ recovered: number; acknowledged: number }> {
    const owner = ownerOverride ?? this.ownerId;
    if (!owner) return { recovered: 0, acknowledged: 0 };

    const markers = await readDirtySyncMarkers(this.workspaceId);
    const entries = Object.entries(markers);
    if (!entries.length) return { recovered: 0, acknowledged: 0 };

    const [{ active, trashed }, revisions, bootstrapped] = await Promise.all([
      readWorkspacePages(this.workspaceId),
      this.syncStore.getRevisions(),
      this.syncStore.isBootstrapped(),
    ]);

    const allDocs = [...active, ...trashed];
    const allDocsMap = new Map<string, Document>(allDocs.map((d) => [d.id, d]));
    const activeOrder = active.map((d) => d.id);
    const acks: DirtySyncAck[] = [];
    let recovered = 0;

    for (const [key, marker] of entries) {
      if (marker.entityType === "document_order") {
        // Skip only an auto-created blank placeholder order before initial cloud bootstrap
        if (
          !bootstrapped &&
          active.length === 1 &&
          trashed.length === 0 &&
          isAutoCreatedBlankPlaceholder(active[0], allDocs, false)
        ) {
          acks.push({ key, version: marker.version, generation: marker.generation });
          continue;
        }

        const pendingOps = await this.syncStore.getPendingForEntity(key);
        const queuedOps = pendingOps.filter((op) => !op.inFlight);
        const inFlightOps = pendingOps.filter((op) => op.inFlight);
        const latestOp = queuedOps.at(-1) ?? inFlightOps.at(-1);

        const orderMatches =
          latestOp?.action === "upsert" &&
          stableJsonEqual(latestOp.payload.orderedIds ?? [], activeOrder) &&
          (latestOp.localGeneration === undefined || latestOp.localGeneration >= marker.generation);

        if (!orderMatches) {
          const baseRevision =
            queuedOps.at(-1)?.baseRevision ?? inFlightOps.at(-1)?.baseRevision ?? revisions[key] ?? null;
          await this.syncStore.enqueue({
            ownerId: owner,
            deviceId: this.deviceId,
            entityType: "document_order",
            entityId: "order",
            action: "upsert",
            baseRevision,
            payload: { orderedIds: activeOrder },
            localVersion: marker.version,
            localGeneration: marker.generation,
            workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
            coalesce: true,
          });
          recovered++;
        }
        acks.push({ key, version: marker.version, generation: marker.generation });
        continue;
      }

      // Document marker (active upsert, trash upsert, restore upsert, or permanent delete)
      const doc = allDocsMap.get(marker.entityId);
      const effectiveAction: "upsert" | "delete" = doc ? "upsert" : "delete";

      // Only clear untouched blank auto-created placeholder before initial bootstrap;
      // genuine local edits made offline before bootstrap MUST be preserved and queued!
      if (effectiveAction === "upsert" && doc && isAutoCreatedBlankPlaceholder(doc, allDocs, bootstrapped)) {
        acks.push({ key, version: marker.version, generation: marker.generation });
        continue;
      }

      const pendingOps = await this.syncStore.getPendingForEntity(key);
      const queuedOps = pendingOps.filter((op) => !op.inFlight);
      const inFlightOps = pendingOps.filter((op) => op.inFlight);
      const latestOp = queuedOps.at(-1) ?? inFlightOps.at(-1);

      let alreadyRepresented = false;
      if (latestOp) {
        if (effectiveAction === "delete") {
          alreadyRepresented =
            latestOp.action === "delete" &&
            (latestOp.localGeneration === undefined || latestOp.localGeneration >= marker.generation);
        } else if (doc) {
          const versionOk =
            marker.version === "legacy" ||
            !doc.version ||
            latestOp.localVersion === undefined ||
            latestOp.localVersion === doc.version;
          const genOk =
            latestOp.localGeneration === undefined || latestOp.localGeneration >= marker.generation;
          alreadyRepresented =
            latestOp.action === "upsert" && versionOk && genOk && documentPayloadMatches(latestOp.payload, doc);
        }
      }

      if (!alreadyRepresented) {
        const baseRevision =
          queuedOps.at(-1)?.baseRevision ?? inFlightOps.at(-1)?.baseRevision ?? revisions[key] ?? null;
        await this.syncStore.enqueue({
          ownerId: owner,
          deviceId: this.deviceId,
          entityType: "document",
          entityId: marker.entityId,
          action: effectiveAction,
          baseRevision,
          payload: effectiveAction === "delete" ? { id: marker.entityId } : (doc as unknown as Record<string, unknown>),
          localVersion: effectiveAction === "upsert" ? (doc?.version ?? marker.version) : marker.version,
          localGeneration: marker.generation,
          workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
          coalesce: true,
        });
        recovered++;
      }

      acks.push({ key, version: marker.version, generation: marker.generation });
    }

    if (acks.length > 0) {
      await acknowledgeDirtySyncMarkers(acks, this.workspaceId);
    }

    return { recovered, acknowledged: acks.length };
  }

  public async pause(reason?: string): Promise<void> {
    this.sessionGeneration++;
    this.paused = true;
    this.started = false;
    this.realtimeConnected = false;
    this.rerunRequested = false;
    this.clearTimers();
    this.unsubscribeRealtime?.();
    this.unsubscribeRealtime = null;
    // Keep local observers attached so offline/paused edits still queue into the persistent outbox!
    await this.refreshState({ status: "paused", lastError: reason ?? null });
  }

  public async stop(): Promise<void> {
    this.sessionGeneration++;
    this.started = false;
    this.paused = false;
    this.realtimeConnected = false;
    this.rerunRequested = false;
    this.clearTimers();
    this.tabChannel?.close();
    this.tabChannel = null;
    this.resetChannel?.close();
    this.resetChannel = null;
    this.unsubscribeRealtime?.();
    this.unsubscribeRealtime = null;
    this.unsubscribeBrowser?.();
    this.unsubscribeBrowser = null;
    this.unsubscribeLocalEvents?.();
    this.unsubscribeLocalEvents = null;
    this.unsubscribeGoals?.();
    this.unsubscribeGoals = null;
    this.unsubscribeFitness?.();
    this.unsubscribeFitness = null;
    this.unsubscribePrayerPrefs?.();
    this.unsubscribePrayerPrefs = null;
    this.unsubscribeSingleEditor?.();
    this.unsubscribeSingleEditor = null;
    if (this.activeCycle) {
      await this.activeCycle.catch(() => undefined);
    }
    this.resolveRerunWaiters();
    await this.syncStore.close();
  }

  private clearTimers(): void {
    if (this.pushDebounceTimer) {
      clearTimeout(this.pushDebounceTimer);
      this.pushDebounceTimer = null;
    }
    if (this.pushMaxWaitTimer) {
      clearTimeout(this.pushMaxWaitTimer);
      this.pushMaxWaitTimer = null;
    }
    if (this.realtimeDebounceTimer) {
      clearTimeout(this.realtimeDebounceTimer);
      this.realtimeDebounceTimer = null;
    }
    if (this.realtimeReconnectTimer) {
      clearTimeout(this.realtimeReconnectTimer);
      this.realtimeReconnectTimer = null;
    }
    this.realtimeReconnectAttempts = 0;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private resolveRerunWaiters(): void {
    const waiters = this.rerunWaiters;
    this.rerunWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /**
   * Single coalescing synchronization scheduler.
   * Only one cycle runs at a time per account/workspace; concurrent callers coalesce
   * into at most one immediate follow-up cycle instead of building an unbounded queue.
   */
  public syncNow(): Promise<void> {
    if (!this.started || this.paused) return Promise.resolve();
    if (this.activeCycle) {
      this.rerunRequested = true;
      return new Promise<void>((resolve) => {
        this.rerunWaiters.push(resolve);
      });
    }

    const gen = this.sessionGeneration;
    const cycle = this.runSyncCycle(gen).finally(() => {
      if (this.activeCycle === cycle) {
        this.activeCycle = null;
      }
      if (this.rerunRequested && gen === this.sessionGeneration && this.started && !this.paused && isOnline()) {
        this.rerunRequested = false;
        const waiters = this.rerunWaiters;
        this.rerunWaiters = [];
        void this.syncNow().finally(() => {
          for (const resolve of waiters) resolve();
        });
      } else {
        this.rerunRequested = false;
        this.resolveRerunWaiters();
      }
    });
    this.activeCycle = cycle;
    return cycle;
  }

  private notifyRecoveryOnce(message: string): void {
    if (typeof window === "undefined") return;
    const now = Date.now();
    if (now - this.lastRecoveryToastAt < 4000) return;
    this.lastRecoveryToastAt = now;
    toast(message, { duration: 6000 });
  }

  /**
   * Automatically reconciles and drains any legacy Phase 6.5.2 manual SyncConflict
   * records left in IndexedDB so users never see stale "Review changes" prompts.
   */
  private async drainLegacyConflicts(): Promise<void> {
    if (!this.ownerId) return;
    const existing = await this.syncStore.getConflicts();
    if (!existing.length) return;
    for (const conflict of existing) {
      try {
        if (conflict.entityType === "document") {
          await this.reconcileConflictingDocument({
            entityId: conflict.entityId,
            localPayload: conflict.localPayload,
            remotePayload: conflict.remotePayload,
            remoteRevision: conflict.remoteRevision || 1,
            kind: conflict.kind,
          });
        }
      } catch {
        // Always clear malformed legacy conflict entries after best-effort recovery
      }
      await this.syncStore.deleteConflict(conflict.id);
    }
    getDefaultStore().set(syncConflictsAtom, []);
  }

  private async runSyncCycle(gen: number): Promise<void> {
    if (gen !== this.sessionGeneration || !this.started || this.paused || !this.transport || !this.ownerId) return;
    if (!isOnline()) {
      await this.refreshState({ status: "offline" });
      return;
    }

    this.syncing = true;
    await this.refreshState({ status: "syncing", lastError: null });

    try {
      // 0. Always reconcile any committed IndexedDB changes and drain legacy conflict records
      // before pulling/pushing so local edits are never overwritten or stuck in manual prompts.
      await this.reconcileDirtyLocalDocuments();
      if (gen !== this.sessionGeneration) return;
      await this.drainLegacyConflicts();
      if (gen !== this.sessionGeneration) return;

      const bootstrapped = await this.syncStore.isBootstrapped();
      if (!bootstrapped) {
        const snapshot = await this.transport.bootstrap();
        if (gen !== this.sessionGeneration) return;
        if (typeof snapshot.workspaceGeneration === "number") {
          const priorGen = this.serverWorkspaceGeneration;
          if (priorGen !== null && snapshot.workspaceGeneration > priorGen) {
            await this.handleWorkspaceGenerationMismatch(gen, snapshot.workspaceGeneration, snapshot);
            return;
          }
          this.serverWorkspaceGeneration = snapshot.workspaceGeneration;
          await this.syncStore.setWorkspaceGeneration(snapshot.workspaceGeneration);
          setStoredWorkspaceGeneration(this.ownerId, snapshot.workspaceGeneration);
        }
        await this.applyBootstrap(snapshot);
        if (gen !== this.sessionGeneration) return;
        await this.syncStore.setBootstrapped(true);
      }

      // 1. Pull incremental remote changes FIRST so any concurrent edits made while offline
      // reconcile cleanly against pending outbox ops before we push, avoiding stale rollbacks.
      await this.pullIncrementalChanges(gen);
      if (gen !== this.sessionGeneration) return;

      // 2. Push bounded batches of ready outbox operations (including any newly merged docs)
      await this.flushOutboxBatches(gen);
      if (gen !== this.sessionGeneration) return;

      this.authRefreshAttempted = false;
      this.consecutiveErrors = 0;
      await this.syncStore.setLastSyncedAt(new Date().toISOString());
      this.syncing = false;
      await this.refreshState({ lastError: null });
      this.tabChannel?.postMessage({ type: "synced" });
      if (import.meta.env.VITE_ENABLE_GOOGLE_CALENDAR === "true" || import.meta.env.VITE_ENABLE_WEB_PUSH === "true") {
        const client = getSupabaseClient();
        const owner = this.ownerId;
        const current = () => this.started && !this.paused && this.sessionGeneration === gen && this.ownerId === owner;
        if (client && owner && current()) {
          void import("../calendar/schedule-bridge")
            .then(({ reconcileReminders }) => current() ? reconcileReminders(client, owner, current) : undefined)
            .catch(() => console.warn("Reminder scheduling postponed until the next sync."));
        }
      }
      await this.scheduleNextRetryIfNeeded();
    } catch (error) {
      this.syncing = false;
      if (gen !== this.sessionGeneration) return;

      if (error instanceof SyncGenerationMismatchError) {
        await this.handleWorkspaceGenerationMismatch(gen, error.serverGeneration);
        return;
      }

      if (error instanceof SyncAuthError) {
        if (!this.authRefreshAttempted && this.transport?.refreshSession) {
          this.authRefreshAttempted = true;
          const refreshed = await this.transport.refreshSession();
          if (refreshed && gen === this.sessionGeneration && this.started && !this.paused) {
            this.rerunRequested = true;
            return;
          }
        }
        await this.pause("Sign in to continue syncing");
        markSessionExpired();
        return;
      }

      this.consecutiveErrors++;
      const message = error instanceof Error ? error.message : "Sync failed. Will retry automatically.";
      await this.refreshState({
        status: isOnline() ? "saved" : "offline",
        lastError: message,
      });
      await this.scheduleNextRetryIfNeeded();
    }
  }

  /**
   * Handles server workspace generation advancement (e.g. account reset on another device or tab):
   * 1. Immediately pauses writes and fences all in-flight callbacks via sessionGeneration++.
   * 2. Preserves all pending pre-reset edits separately recoverable (quarantine + Recovery History);
   *    NEVER relabels old queued edits to the new generation.
   * 3. Clears ONLY this owner's stale working state (never auth, guest, or other accounts).
   * 4. Fetches fresh server state at the new generation and resumes cleanly.
   */
  private async handleWorkspaceGenerationMismatch(
    expectedSessionGen: number,
    serverGenHint?: number,
    preloadedBootstrap?: BootstrapResponse,
  ): Promise<void> {
    if (expectedSessionGen !== this.sessionGeneration || !this.ownerId || !this.transport) return;
    const ownerId = this.ownerId;
    const fromGen = this.serverWorkspaceGeneration ?? 1;
    const nextSessionGen = ++this.sessionGeneration;

    // 1. Pause writes immediately
    this.paused = true;
    this.started = false;
    this.syncing = false;
    this.rerunRequested = false;
    this.realtimeConnected = false;
    this.clearTimers();
    this.unsubscribeRealtime?.();
    this.unsubscribeRealtime = null;

    // 2. Preserve pending edits separately recoverable before clearing stale working state
    const [pendingOps, dirtyMarkers] = await Promise.all([
      this.syncStore.getAllOperations(),
      readDirtySyncMarkers(this.workspaceId),
    ]);
    if (nextSessionGen !== this.sessionGeneration) return;

    const targetGen = serverGenHint && serverGenHint > fromGen ? serverGenHint : fromGen + 1;
    let recoveredDocs = 0;
    if (pendingOps.length > 0) {
      saveQuarantinedGenerationEdits({
        userId: ownerId,
        fromGeneration: fromGen,
        toGeneration: targetGen,
        capturedAt: new Date().toISOString(),
        operations: pendingOps.map((op) => ({
          operationId: op.operationId,
          entityType: op.entityType,
          entityId: op.entityId,
          action: op.action,
          workspaceGeneration: op.workspaceGeneration,
          payload: op.payload,
        })),
      });
      for (const op of pendingOps) {
        if (op.entityType === "document" && op.action === "upsert" && typeof op.payload.content === "string" && op.payload.content.trim()) {
          saveRecoveryEntry(
            {
              documentId: op.entityId,
              title: String(op.payload.title || op.payload.dateKey || "Unsynced page"),
              content: op.payload.content,
              kind: "overlapping_edit",
              summary: `Saved offline pre-reset edit (generation ${fromGen}) before refreshing workspace.`,
            },
            this.workspaceId,
          );
          recoveredDocs++;
        }
      }
    }

    const dirtyKeys = Object.keys(dirtyMarkers);
    if (dirtyKeys.length > 0) {
      try {
        const { active, trashed } = await readWorkspacePages(this.workspaceId);
        const byId = new Map([...active, ...trashed].map((d) => [d.id, d]));
        for (const key of dirtyKeys) {
          if (!key.startsWith("document:")) continue;
          const docId = key.slice("document:".length);
          const doc = byId.get(docId);
          if (doc?.content.trim() && !pendingOps.some((op) => op.entityKey === key)) {
            saveRecoveryEntry(
              {
                documentId: doc.id,
                title: doc.title || doc.dateKey || "Unsynced page",
                content: doc.content,
                kind: "overlapping_edit",
                summary: `Saved local pre-reset edit (generation ${fromGen}) before refreshing workspace.`,
              },
              this.workspaceId,
            );
            recoveredDocs++;
          }
        }
      } catch {
        // Best-effort dirty page capture
      }
      await acknowledgeDirtySyncMarkers(dirtyKeys.map((key) => ({ key })), this.workspaceId);
    }

    // 3. Clear ONLY this owner's stale working state (auth, guest, other accounts & quarantine remain intact)
    if (this.workspaceId === scope) {
      stopFocusRuntimeForSignOut();
    }
    await this.syncStore.clearWorkingStateForGeneration(targetGen);
    await runWithoutSyncEcho(async () => {
      const store = getDefaultStore();
      await applyRemoteDocuments(() => ({ active: [], trashed: [] }));
      await replaceAllCalendarBlocks([]);
      const emptyGoals: Goals = { categories: [], goals: [], entries: [] };
      this.previousGoals = emptyGoals;
      store.set(goalsAtom, emptyGoals);
      store.set(categoryColorsAtom, {});
      const emptyFitness: FitnessData = { ...DEFAULT_FITNESS_DATA };
      this.previousFitness = emptyFitness;
      store.set(fitnessAtom, emptyFitness);
      const emptyPrayerPrefs: PrayerPrefs = { ...DEFAULT_PRAYER_PREFS };
      this.previousPrayerPrefs = emptyPrayerPrefs;
      store.set(prayerPrefsAtom, emptyPrayerPrefs);
      this.knownProfilePreferences = {};
      this.previousSingleContent = "";
      store.set(editorContentAtom, "");
      writeLocalSnapshots([]);
      writeLocalCompletedTasks([]);
    });

    // 4. Fetch fresh server state at the new generation
    try {
      const fresh = preloadedBootstrap ?? (await this.transport.bootstrap());
      if (nextSessionGen !== this.sessionGeneration) return;
      const confirmedGen =
        typeof fresh.workspaceGeneration === "number" && fresh.workspaceGeneration >= 1
          ? fresh.workspaceGeneration
          : targetGen;
      this.serverWorkspaceGeneration = confirmedGen;
      await this.syncStore.setWorkspaceGeneration(confirmedGen);
      setStoredWorkspaceGeneration(ownerId, confirmedGen);
      await this.applyBootstrap(fresh);
      if (nextSessionGen !== this.sessionGeneration) return;
      await this.syncStore.setBootstrapped(true);
      await this.syncStore.setLastSyncedAt(new Date().toISOString());

      // 5. Resume cleanly at the new generation
      this.paused = false;
      this.started = true;
      this.consecutiveErrors = 0;
      this.subscribeRealtime(ownerId, nextSessionGen);
      this.scheduleNextPoll(nextSessionGen);
      await this.refreshState({ status: "saved", lastError: null });

      if (recoveredDocs > 0 || pendingOps.length > 0) {
        this.notifyRecoveryOnce(
          "This account was reset on another device. Unsynced edits were kept in History → Recovery.",
        );
      }
    } catch (err) {
      if (nextSessionGen !== this.sessionGeneration) return;
      const msg = err instanceof Error ? err.message : "Account was reset. Refresh to load your clean workspace.";
      await this.refreshState({ status: "paused", lastError: msg });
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

  private async reconcileConflictingDocument(options: {
    entityId: string;
    localPayload: Record<string, unknown>;
    remotePayload: Record<string, unknown>;
    remoteRevision: number;
    kind: "edit_conflict" | "date_collision" | "delete_conflict";
    removeSourceId?: string;
  }): Promise<void> {
    if (!this.ownerId) return;
    const { entityId, remoteRevision, kind, removeSourceId } = options;
    const key = entityKeyOf("document", entityId);

    // Read the latest committed local document so edits written while the RPC was in flight are never lost
    let localDoc = toClientDocument({ id: entityId, ...options.localPayload });
    try {
      const { active, trashed } = await readWorkspacePages(this.workspaceId);
      const latestLocal = [...active, ...trashed].find((d) => d.id === entityId);
      if (latestLocal && latestLocal.lastModified >= localDoc.lastModified) {
        localDoc = latestLocal;
      }
    } catch {
      // Fallback to payload snapshot
    }

    if (kind === "delete_conflict") {
      if (localDoc.content.trim().length > 0) {
        saveRecoveryEntry(
          {
            documentId: entityId,
            title: localDoc.title || localDoc.dateKey || "Deleted page",
            content: localDoc.content,
            kind: "deleted_while_edited",
            summary: "Saved local edits after this page was deleted on another device.",
          },
          this.workspaceId,
        );
        this.notifyRecoveryOnce("Local edits to a deleted page were saved in History → Recovery.");
      }
      await this.syncStore.removeOperationsForEntity(key);
      await acknowledgeDirtySyncMarkers([{ key }], this.workspaceId);
      await this.syncStore.deleteDocumentBase(entityId);
      await this.syncStore.setTombstone(key, remoteRevision);
      await this.applyRemoteDeleteLocally("document", entityId);
      return;
    }

    const remoteDoc = toClientDocument(options.remotePayload);
    const targetId = remoteDoc.id || entityId;
    const targetKey = entityKeyOf("document", targetId);
    const bases = await this.syncStore.getDocumentBases();
    const baseText = bases[targetId] ?? bases[entityId] ?? null;

    const textResult = reconcileDocumentText(baseText, localDoc.content, remoteDoc.content);

    // Preserve the alternate before clearing pending edits or advancing the revision.
    if (textResult.kind === "merged_with_recovery" && textResult.alternate.trim()) {
      saveRecoveryEntry(
        {
          documentId: targetId,
          title: localDoc.title || remoteDoc.title || localDoc.dateKey || remoteDoc.dateKey || "Page",
          content: textResult.alternate,
          kind: kind === "date_collision" ? "date_collision" : "overlapping_edit",
          summary: "Preserved alternate version from overlapping edits during automatic sync.",
        },
        this.workspaceId,
      );
      this.notifyRecoveryOnce("Overlapping edits were reconciled automatically — alternate saved in History → Recovery.");
    }

    await this.syncStore.removeOperationsForEntity(key);
    if (targetKey !== key) await this.syncStore.removeOperationsForEntity(targetKey);
    await acknowledgeDirtySyncMarkers([{ key }, ...(targetKey !== key ? [{ key: targetKey }] : [])], this.workspaceId);
    await this.syncStore.setRevision(targetKey, remoteRevision);
    await this.syncStore.setDocumentBase(targetId, remoteDoc.content);

    if (textResult.kind === "identical") {
      const mergedMeta = mergeDocumentRecords(localDoc, remoteDoc, remoteDoc.content);
      const needsMetaPush =
        Object.keys(mergedMeta.completed ?? {}).length !== Object.keys(remoteDoc.completed ?? {}).length ||
        (mergedMeta.modules?.length ?? 0) !== (remoteDoc.modules?.length ?? 0);
      await runWithoutSyncEcho(async () => {
        await applyRemoteDocuments(
          (docs, trashed) => {
            const cleanedActive = docs.filter((d) => d.id !== removeSourceId && d.id !== targetId);
            const cleanedTrashed = trashed.filter((d) => d.id !== removeSourceId && d.id !== targetId);
            if (typeof mergedMeta.trashedAt === "number") {
              return { active: cleanedActive, trashed: [mergedMeta, ...cleanedTrashed] };
            }
            const idx = docs.findIndex((d) => d.id === targetId || d.id === removeSourceId);
            const nextActive = [...cleanedActive];
            if (idx >= 0 && idx <= nextActive.length) nextActive.splice(idx, 0, mergedMeta);
            else nextActive.push(mergedMeta);
            return { active: nextActive, trashed: cleanedTrashed };
          },
          { forceOverwriteIds: new Set([entityId, targetId, ...(removeSourceId ? [removeSourceId] : [])]) },
        );
      });
      if (needsMetaPush) {
        await this.syncStore.enqueue({
          ownerId: this.ownerId,
          deviceId: this.deviceId,
          entityType: "document",
          entityId: targetId,
          action: "upsert",
          baseRevision: remoteRevision,
          payload: mergedMeta as unknown as Record<string, unknown>,
          localVersion: mergedMeta.version,
          workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
          coalesce: true,
        });
        this.rerunRequested = true;
      }
      return;
    }

    if (textResult.kind === "remote") {
      await runWithoutSyncEcho(async () => {
        await applyRemoteDocuments(
          (docs, trashed) => {
            const cleanedActive = docs.filter((d) => d.id !== removeSourceId && d.id !== targetId);
            const cleanedTrashed = trashed.filter((d) => d.id !== removeSourceId && d.id !== targetId);
            if (typeof remoteDoc.trashedAt === "number") {
              return { active: cleanedActive, trashed: [remoteDoc, ...cleanedTrashed] };
            }
            const idx = docs.findIndex((d) => d.id === targetId || d.id === removeSourceId);
            const nextActive = [...cleanedActive];
            if (idx >= 0 && idx <= nextActive.length) nextActive.splice(idx, 0, remoteDoc);
            else nextActive.push(remoteDoc);
            return { active: nextActive, trashed: cleanedTrashed };
          },
          { forceOverwriteIds: new Set([entityId, targetId, ...(removeSourceId ? [removeSourceId] : [])]) },
        );
      });
      return;
    }

    // Case 2 (local), Case 4 (merged_clean), or Case 5 (merged_with_recovery)
    const mergedDoc = mergeDocumentRecords(localDoc, remoteDoc, textResult.merged);
    await runWithoutSyncEcho(async () => {
      await applyRemoteDocuments(
        (docs, trashed) => {
          const cleanedActive = docs.filter((d) => d.id !== removeSourceId && d.id !== targetId);
          const cleanedTrashed = trashed.filter((d) => d.id !== removeSourceId && d.id !== targetId);
          if (typeof mergedDoc.trashedAt === "number") {
            return { active: cleanedActive, trashed: [mergedDoc, ...cleanedTrashed] };
          }
          const idx = docs.findIndex((d) => d.id === targetId || d.id === removeSourceId);
          const nextActive = [...cleanedActive];
          if (idx >= 0 && idx <= nextActive.length) nextActive.splice(idx, 0, mergedDoc);
          else nextActive.push(mergedDoc);
          return { active: nextActive, trashed: cleanedTrashed };
        },
        { forceOverwriteIds: new Set([entityId, targetId, ...(removeSourceId ? [removeSourceId] : [])]) },
      );
    });

    await this.syncStore.enqueue({
      ownerId: this.ownerId,
      deviceId: this.deviceId,
      entityType: "document",
      entityId: mergedDoc.id,
      action: "upsert",
      baseRevision: remoteRevision,
      payload: mergedDoc as unknown as Record<string, unknown>,
      localVersion: mergedDoc.version,
      workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
      coalesce: true,
    });
    this.rerunRequested = true;
  }

  private async flushOutboxBatches(gen: number): Promise<void> {
    if (!this.transport) return;

    while (gen === this.sessionGeneration && this.started && !this.paused) {
      const readyAll = sortOperationsForPush(await this.syncStore.getReadyOperations(BATCH_SIZE));
      if (!readyAll.length) break;

      // NEVER relabel old queued edits with a newer generation!
      // If any queued op carries a generation older than the known server generation, abort push
      // and run generation-mismatch quarantine + fresh bootstrap immediately.
      const knownServerGen = this.serverWorkspaceGeneration;
      if (knownServerGen !== null) {
        const staleOp = readyAll.find(
          (op) =>
            (op.workspaceGeneration !== undefined && op.workspaceGeneration !== knownServerGen) ||
            (op.workspaceGeneration === undefined && knownServerGen > 1),
        );
        if (staleOp) {
          throw new SyncGenerationMismatchError(
            `Pending operation belongs to stale workspace generation (op=${staleOp.workspaceGeneration ?? 1}, server=${knownServerGen})`,
            knownServerGen,
          );
        }
      }

      // Send one generation cohort per batch using the operations' own stamped generation
      const batchGeneration = readyAll[0].workspaceGeneration ?? this.serverWorkspaceGeneration ?? undefined;
      const ready = readyAll.filter(
        (op) => (op.workspaceGeneration ?? this.serverWorkspaceGeneration ?? undefined) === batchGeneration,
      );

      const ids = ready.map((op) => op.operationId);
      await this.syncStore.markInFlight(ids, true);

      try {
        const response = await this.transport.pushBatch(this.deviceId, ready, batchGeneration);
        if (gen !== this.sessionGeneration) {
          await this.syncStore.markInFlight(ids, false);
          return;
        }
        if (typeof response.workspaceGeneration === "number") {
          if (this.serverWorkspaceGeneration !== null && response.workspaceGeneration > this.serverWorkspaceGeneration) {
            await this.syncStore.markInFlight(ids, false);
            throw new SyncGenerationMismatchError(
              `Workspace generation advanced during push (server=${response.workspaceGeneration})`,
              response.workspaceGeneration,
            );
          }
          if (this.serverWorkspaceGeneration === null && this.ownerId) {
            this.serverWorkspaceGeneration = response.workspaceGeneration;
            await this.syncStore.setWorkspaceGeneration(response.workspaceGeneration);
            setStoredWorkspaceGeneration(this.ownerId, response.workspaceGeneration);
          }
        }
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
                if (op.entityType === "document") {
                  await this.syncStore.deleteDocumentBase(op.entityId);
                }
              } else {
                await this.syncStore.setRevision(key, result.revision);
                if (op.entityType === "document" && typeof op.payload.content === "string") {
                  await this.syncStore.setDocumentBase(op.entityId, op.payload.content);
                }
              }
              await this.syncStore.advanceFollowUpBaseRevision(key, op.baseRevision, result.revision);
            }
          } else if (result.status === "rejected" && result.reason === "deleted_tombstone") {
            // Remote entity was already deleted; preserve local text in Recovery History & honor deletion.
            doneIds.push(result.operationId);
            if (op.entityType === "document") {
              await this.reconcileConflictingDocument({
                entityId: op.entityId,
                localPayload: op.payload,
                remotePayload: { id: op.entityId, deleted: true },
                remoteRevision: result.revision ?? 1,
                kind: "delete_conflict",
              });
            } else {
              if (typeof result.revision === "number") {
                await this.syncStore.setTombstone(key, result.revision);
              }
              await this.applyRemoteDeleteLocally(op.entityType, op.entityId);
            }
          } else if (result.status === "conflict") {
            doneIds.push(result.operationId);
            const remoteRev = result.remoteRevision ?? result.revision ?? 1;
            if (op.entityType === "document") {
              await this.reconcileConflictingDocument({
                entityId: op.entityId,
                localPayload: op.payload,
                remotePayload: result.remotePayload ?? {},
                remoteRevision: remoteRev,
                kind: result.conflictKind ?? "edit_conflict",
              });
            } else if (op.entityType === "goal_category" && this.ownerId) {
              // Deterministic server-wins on category revision conflict: never overwrite newer remote color/name
              const rawRemote = result.remotePayload ?? {};
              const remoteCat = stripRevision(rawRemote) as unknown as Category;
              const store = getDefaultStore();
              const curColors = store.get(categoryColorsAtom);
              const { color: validColor } = reconcileRemoteCategoryColor(
                { color: rawRemote.color, hasColorField: Object.hasOwn(rawRemote, "color") },
                curColors[remoteCat.id],
              );
              const canonical: Category = validColor
                ? { id: remoteCat.id, name: remoteCat.name, alias: remoteCat.alias, color: validColor }
                : { id: remoteCat.id, name: remoteCat.name, alias: remoteCat.alias };
              await runWithoutSyncEcho(async () => {
                const current = store.get(goalsAtom);
                const nextCategories = current.categories.some((c) => c.id === canonical.id)
                  ? current.categories.map((c) => (c.id === canonical.id ? canonical : c))
                  : [...current.categories, canonical];
                this.previousGoals = { ...current, categories: nextCategories };
                store.set(goalsAtom, this.previousGoals);
                const nextColors = { ...curColors };
                if (canonical.color && canonical.color !== "Jade") nextColors[canonical.id] = canonical.color;
                else delete nextColors[canonical.id];
                if (JSON.stringify(nextColors) !== JSON.stringify(curColors)) {
                  store.set(categoryColorsAtom, nextColors);
                }
              });
              await this.syncStore.setRevision(key, remoteRev);
            } else if (op.entityType === "goal" && this.ownerId) {
              const mergedGoal = mergeGoalRecords(
                op.payload as unknown as Goal,
                stripRevision(result.remotePayload ?? {}) as unknown as Goal,
              );
              await runWithoutSyncEcho(async () => {
                const store = getDefaultStore();
                const current = store.get(goalsAtom);
                const nextGoals = current.goals.some((g) => g.id === mergedGoal.id)
                  ? current.goals.map((g) => (g.id === mergedGoal.id ? mergedGoal : g))
                  : [...current.goals, mergedGoal];
                this.previousGoals = { ...current, goals: nextGoals };
                store.set(goalsAtom, this.previousGoals);
              });
              await this.syncStore.setRevision(key, remoteRev);
              await this.syncStore.enqueue({
                ownerId: this.ownerId,
                deviceId: this.deviceId,
                entityType: "goal",
                entityId: mergedGoal.id,
                action: "upsert",
                baseRevision: remoteRev,
                payload: mergedGoal as unknown as Record<string, unknown>,
                workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
                coalesce: true,
              });
              this.rerunRequested = true;
            } else if (op.entityType === "calendar_block" && this.ownerId) {
              const mergedBlock = mergeCalendarBlockRecords(
                op.payload as unknown as Block,
                stripRevision(result.remotePayload ?? {}) as unknown as Block,
              );
              await runWithoutSyncEcho(async () => {
                await applyRemoteCalendarBlock(mergedBlock.id, mergedBlock);
              });
              await this.syncStore.setRevision(key, remoteRev);
              await this.syncStore.enqueue({
                ownerId: this.ownerId,
                deviceId: this.deviceId,
                entityType: "calendar_block",
                entityId: mergedBlock.id,
                action: "upsert",
                baseRevision: remoteRev,
                payload: mergedBlock as unknown as Record<string, unknown>,
                workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
                coalesce: true,
              });
              this.rerunRequested = true;
            } else if (op.entityType === "profile" && this.ownerId) {
              const remotePayload = result.remotePayload ?? {};
              const remotePrefs =
                remotePayload.preferences && typeof remotePayload.preferences === "object"
                  ? (remotePayload.preferences as Record<string, unknown>)
                  : {};
              this.knownProfilePreferences = { ...this.knownProfilePreferences, ...remotePrefs };
              const store = getDefaultStore();
              const localFitness = store.get(fitnessAtom);
              const mergedFitness =
                remotePrefs.fitness && typeof remotePrefs.fitness === "object"
                  ? mergeFitnessData(localFitness, normalizeFitnessData(remotePrefs.fitness))
                  : localFitness;
              await runWithoutSyncEcho(async () => {
                this.previousFitness = mergedFitness;
                store.set(fitnessAtom, mergedFitness);
              });
              await this.syncStore.setRevision(key, remoteRev);
              await this.syncStore.enqueue({
                ownerId: this.ownerId,
                deviceId: this.deviceId,
                entityType: "profile",
                entityId: this.ownerId,
                action: "upsert",
                baseRevision: remoteRev,
                payload: this.buildProfilePayload(),
                workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
                coalesce: true,
              });
              this.rerunRequested = true;
            } else {
              await this.syncStore.setRevision(key, remoteRev);
            }
          } else {
            doneIds.push(result.operationId);
          }
        }

        await this.syncStore.removeOperations(doneIds);
      } catch (error) {
        if (error instanceof SyncGenerationMismatchError || error instanceof SyncAuthError) {
          await this.syncStore.markInFlight(ids, false);
          throw error;
        }
        const message = error instanceof Error ? error.message : "Network error";
        await this.syncStore.scheduleRetry(ids, message);
        throw error;
      }
    }
  }

  private async pullIncrementalChanges(gen: number): Promise<void> {
    if (!this.transport || !this.started || gen !== this.sessionGeneration) return;
    let cursor = await this.syncStore.getCursor();

    while (this.started && gen === this.sessionGeneration) {
      const response = await this.transport.pullChanges(cursor, 100);
      if (!this.started || gen !== this.sessionGeneration) return;
      if (typeof response.workspaceGeneration === "number") {
        const knownGen = this.serverWorkspaceGeneration;
        if (knownGen !== null && response.workspaceGeneration > knownGen) {
          throw new SyncGenerationMismatchError(
            `Workspace generation changed on server (local=${knownGen}, server=${response.workspaceGeneration})`,
            response.workspaceGeneration,
          );
        }
        if (knownGen === null && this.ownerId) {
          const pending = await this.syncStore.getAllOperations();
          if (response.workspaceGeneration > 1 && (cursor > 0 || pending.length > 0)) {
            throw new SyncGenerationMismatchError(
              `Pre-reset local state detected against server generation ${response.workspaceGeneration}`,
              response.workspaceGeneration,
            );
          }
          this.serverWorkspaceGeneration = response.workspaceGeneration;
          await this.syncStore.setWorkspaceGeneration(response.workspaceGeneration);
          setStoredWorkspaceGeneration(this.ownerId, response.workspaceGeneration);
        }
      }
      if (response.changes.length > 0) {
        this.lastActivityAt = Date.now();
        await this.applyChanges(response.changes);
      }
      if (!this.started || gen !== this.sessionGeneration) return;
      if (response.nextSeq > cursor) {
        cursor = response.nextSeq;
        await this.syncStore.setCursor(cursor);
      }
      if (!response.hasMore || response.changes.length === 0) break;
    }
  }

  private async applyBootstrap(data: BootstrapResponse): Promise<void> {
    const store = getDefaultStore();
    const [pendingOps, dirtyMarkers] = await Promise.all([
      this.syncStore.getAllOperations(),
      readDirtySyncMarkers(this.workspaceId),
    ]);
    const pendingKeys = new Set(pendingOps.map((op) => op.entityKey));
    for (const key of Object.keys(dirtyMarkers)) {
      pendingKeys.add(key);
    }
    const protectedDocIds = new Set<string>();
    for (const key of pendingKeys) {
      if (key.startsWith("document:")) {
        protectedDocIds.add(key.slice("document:".length));
      }
    }

    // Persist server revisions and tombstones
    const mergedRevs = { ...(await this.syncStore.getRevisions()), ...data.revisions };
    const mergedTombs = { ...(await this.syncStore.getTombstones()), ...data.tombstones };
    await this.syncStore.setRevisions(mergedRevs);
    await this.syncStore.setTombstones(mergedTombs);
    if (data.latestSeq > 0) {
      await this.syncStore.setCursor(data.latestSeq);
    }

    await runWithoutSyncEcho(async () => {
      // 1. Profile, Single mode content, and Superlog Fitness CRDT merge
      let shouldPushMergedFitness = false;
      const profileKey = entityKeyOf("profile", this.ownerId ?? "");
      const hasPendingProfile = pendingKeys.has(profileKey);
      if (data.profile) {
        if (data.profile.preferences && typeof data.profile.preferences === "object") {
          this.knownProfilePreferences = {
            ...this.knownProfilePreferences,
            ...(data.profile.preferences as Record<string, unknown>),
          };
        }
        if (!hasPendingProfile) {
          if (typeof data.profile.singleContent === "string") {
            store.set(editorContentAtom, data.profile.singleContent);
            this.previousSingleContent = data.profile.singleContent;
          }
          if (data.profile.startedDate && typeof localStorage !== "undefined") {
            localStorage.setItem(scoped("sp:guest:started"), data.profile.startedDate);
          }
        }
        const rawRemoteFitness =
          data.profile.preferences && typeof data.profile.preferences === "object"
            ? (data.profile.preferences as Record<string, unknown>).fitness
            : undefined;
        const localFitness = store.get(fitnessAtom);
        if (rawRemoteFitness && typeof rawRemoteFitness === "object") {
          const remoteFitness = normalizeFitnessData(rawRemoteFitness);
          const mergedFitness = mergeFitnessData(localFitness, remoteFitness);
          this.previousFitness = mergedFitness;
          store.set(fitnessAtom, mergedFitness);
          if (JSON.stringify(mergedFitness) !== JSON.stringify(remoteFitness)) {
            shouldPushMergedFitness = true;
          }
        } else if (hasFitnessRecords(localFitness) && !hasPendingProfile) {
          shouldPushMergedFitness = true;
        }
        const rawRemotePrayer =
          data.profile.preferences && typeof data.profile.preferences === "object"
            ? (data.profile.preferences as Record<string, unknown>).prayerPrefs
            : undefined;
        if (rawRemotePrayer && typeof rawRemotePrayer === "object" && !hasPendingProfile) {
          const remotePrayer = normalizePrayerPrefs(rawRemotePrayer);
          this.previousPrayerPrefs = remotePrayer;
          store.set(prayerPrefsAtom, remotePrayer);
        }
      } else if (hasFitnessRecords(store.get(fitnessAtom)) && !hasPendingProfile) {
        shouldPushMergedFitness = true;
      }
      if (shouldPushMergedFitness && this.ownerId) {
        await this.syncStore.enqueue({
          ownerId: this.ownerId,
          deviceId: this.deviceId,
          entityType: "profile",
          entityId: this.ownerId,
          action: "upsert",
          baseRevision: mergedRevs[profileKey] ?? null,
          payload: this.buildProfilePayload(),
          workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
          coalesce: true,
        });
      }

      // 2. Goals (categories, goals, entries)
      const categoriesToImportColor: Category[] = [];
      if (data.goalCategories.length || data.goals.length || data.goalEntries.length) {
        const localGoals = store.get(goalsAtom);
        const localColors = store.get(categoryColorsAtom);
        const nextColors: Record<string, CategoryColor> = { ...localColors };
        const categoriesMap = new Map<string, Category>(localGoals.categories.map((c) => [c.id, c]));
        for (const raw of data.goalCategories) {
          const cat = stripRevision(raw) as unknown as Category;
          if (!pendingKeys.has(entityKeyOf("goal_category", cat.id))) {
            const hasColorField = Object.hasOwn(raw, "color");
            const rec = reconcileRemoteCategoryColor(
              { color: raw.color, hasColorField },
              localColors[cat.id],
            );
            const normalized: Category = rec.color
              ? { id: cat.id, name: cat.name, alias: cat.alias, color: rec.color }
              : { id: cat.id, name: cat.name, alias: cat.alias };
            categoriesMap.set(cat.id, normalized);
            if (normalized.color && normalized.color !== "Jade") nextColors[cat.id] = normalized.color;
            else delete nextColors[cat.id];
            if (data.supportsCategoryColors === true && rec.shouldImportLocal) {
              categoriesToImportColor.push(normalized);
            }
          }
        }
        if (JSON.stringify(nextColors) !== JSON.stringify(localColors)) {
          store.set(categoryColorsAtom, nextColors);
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
      // Import local-only category color choices to server ONLY when server has no color yet
      if (categoriesToImportColor.length > 0) {
        queueMicrotask(() => {
          for (const cat of categoriesToImportColor) {
            void this.handleLocalChange({
              entityType: "goal_category",
              entityId: cat.id,
              action: "upsert",
              payload: cat as unknown as Record<string, unknown>,
            });
          }
        });
      }

      // 3. Documents & order (never overwrite dirty local documents!)
      if (data.documents.length > 0) {
        const remoteDocs = data.documents.map(toClientDocument);
        const remoteById = new Map(remoteDocs.map((d) => [d.id, d]));
        const docBaseUpdates: Record<string, string> = {};
        for (const doc of remoteDocs) {
          if (!pendingKeys.has(entityKeyOf("document", doc.id))) {
            docBaseUpdates[doc.id] = doc.content;
          }
        }
        await this.syncStore.setDocumentBases(docBaseUpdates);

        await applyRemoteDocuments(
          (localDocs, localTrashed) => {
            const allLocal = [...localDocs, ...localTrashed];
            const hasAnyPendingDocs = allLocal.some((d) => pendingKeys.has(entityKeyOf("document", d.id)));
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

            // Otherwise merge carefully without overwriting dirty local documents (active or trashed).
            const merged = new Map<string, Document>();
            for (const localDoc of allLocal) {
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
                  typeof remoteDoc.trashedAt !== "number" &&
                  [...merged.values()].find(
                    (d) => typeof d.trashedAt !== "number" && d.dateKey === remoteDoc.dateKey && d.id !== remoteDoc.id,
                  );
                if (!dateCollision) {
                  merged.set(remoteDoc.id, remoteDoc);
                }
              }
            }
            return [...merged.values()];
          },
          { protectedIds: protectedDocIds },
        );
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

      // 7. Minimal privacy-safe historical activity preserved across permanent page deletions
      if (Array.isArray(data.historicalActivity) && data.historicalActivity.length > 0) {
        const incoming = data.historicalActivity
          .map((raw) => stripRevision(raw) as unknown as DurableCompletionRecord)
          .filter((item) => !pendingKeys.has(entityKeyOf("historical_activity", item.id)));
        await mergeRemoteHistoricalActivity(incoming);
      }
    });
  }

  private async applyChanges(changes: PullChangeItem[]): Promise<void> {
    const store = getDefaultStore();
    const [revisions, tombstones, dirtyMarkers, docBases] = await Promise.all([
      this.syncStore.getRevisions(),
      this.syncStore.getTombstones(),
      readDirtySyncMarkers(this.workspaceId),
      this.syncStore.getDocumentBases(),
    ]);

    for (const change of changes) {
      // Skip our own echoed changes (we already recorded their revision in pushBatch)
      if (change.deviceId && change.deviceId === this.deviceId) {
        continue;
      }

      const key = entityKeyOf(change.entityType, change.entityId);
      // CRITICAL INVARIANT: Never let an older/already-superseded remote revision roll back
      // a newer revision we already reconciled and pushed!
      const knownRev = revisions[key];
      if (typeof knownRev === "number" && change.revision <= knownRev) {
        continue;
      }

      const tombstoneRev = tombstones[key];
      if (change.action === "upsert" && tombstoneRev && change.revision <= tombstoneRev) {
        // Never resurrect a deleted record from a stale change event
        continue;
      }

      const hasDirtyMarker = Boolean(dirtyMarkers[key]);
      const hasPending = (await this.syncStore.hasPendingForEntity(key)) || hasDirtyMarker;

      const resolveLocalDocPayload = async (pendingOps: OutboxOperation[]): Promise<Record<string, unknown>> => {
        if (hasDirtyMarker && change.entityType === "document") {
          const { active, trashed } = await readWorkspacePages(this.workspaceId);
          const committed = [...active, ...trashed].find((d) => d.id === change.entityId);
          if (committed) return committed as unknown as Record<string, unknown>;
        }
        return pendingOps.at(-1)?.payload ?? {};
      };

      if (change.action === "delete") {
        if (hasPending && change.entityType === "document") {
          const pendingOps = await this.syncStore.getPendingForEntity(key);
          const localPayload = await resolveLocalDocPayload(pendingOps);
          // Preserve local edits into Recovery History BEFORE recording tombstone/revision
          // so storage quota errors leave the delete retryable without losing local text.
          await this.reconcileConflictingDocument({
            entityId: change.entityId,
            localPayload,
            remotePayload: { id: change.entityId, deleted: true },
            remoteRevision: change.revision,
            kind: "delete_conflict",
          });
          tombstones[key] = change.revision;
          revisions[key] = change.revision;
          delete docBases[change.entityId];
          continue;
        }
        await this.syncStore.setTombstone(key, change.revision);
        tombstones[key] = change.revision;
        revisions[key] = change.revision;
        if (change.entityType === "document") {
          await this.syncStore.deleteDocumentBase(change.entityId);
          delete docBases[change.entityId];
        }
        await this.applyRemoteDeleteLocally(change.entityType, change.entityId);
        continue;
      }

      // A pending goal edit will resolve against the server revision on push.
      if (hasPending && change.entityType === "goal") continue;
      // Upsert change
      const payload = change.payload ?? {};
      if (hasPending && change.entityType === "document") {
        const pendingOps = await this.syncStore.getPendingForEntity(key);
        const localPayload = await resolveLocalDocPayload(pendingOps);
        await this.reconcileConflictingDocument({
          entityId: change.entityId,
          localPayload,
          remotePayload: payload,
          remoteRevision: change.revision,
          kind: "edit_conflict",
        });
        revisions[key] = change.revision;
        continue;
      }
      if (hasPending && change.entityType === "calendar_block" && this.ownerId) {
        const pendingOps = await this.syncStore.getPendingForEntity(key);
        const localBlock = (pendingOps.at(-1)?.payload ?? {}) as unknown as Block;
        const remoteBlock = stripRevision(payload) as unknown as Block;
        const mergedBlock = mergeCalendarBlockRecords(localBlock, remoteBlock);
        await this.syncStore.removeOperationsForEntity(key);
        await this.syncStore.setRevision(key, change.revision);
        revisions[key] = change.revision;
        await runWithoutSyncEcho(async () => {
          await applyRemoteCalendarBlock(mergedBlock.id, mergedBlock);
        });
        await this.syncStore.enqueue({
          ownerId: this.ownerId,
          deviceId: this.deviceId,
          entityType: "calendar_block",
          entityId: mergedBlock.id,
          action: "upsert",
          baseRevision: change.revision,
          payload: mergedBlock as unknown as Record<string, unknown>,
          workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
          coalesce: true,
        });
        this.rerunRequested = true;
        continue;
      }

      if (hasPending && change.entityType === "profile" && this.ownerId) {
        const remotePrefs =
          payload.preferences && typeof payload.preferences === "object"
            ? (payload.preferences as Record<string, unknown>)
            : {};
        this.knownProfilePreferences = { ...this.knownProfilePreferences, ...remotePrefs };
        const localFitness = store.get(fitnessAtom);
        const mergedFitness =
          remotePrefs.fitness && typeof remotePrefs.fitness === "object"
            ? mergeFitnessData(localFitness, normalizeFitnessData(remotePrefs.fitness))
            : localFitness;
        await this.syncStore.removeOperationsForEntity(key);
        await this.syncStore.setRevision(key, change.revision);
        revisions[key] = change.revision;
        await runWithoutSyncEcho(async () => {
          this.previousFitness = mergedFitness;
          store.set(fitnessAtom, mergedFitness);
          if (typeof payload.startedDate === "string" && typeof localStorage !== "undefined") {
            const existingStart = localStorage.getItem(scoped("sp:guest:started"));
            if (!existingStart) localStorage.setItem(scoped("sp:guest:started"), payload.startedDate);
          }
        });
        await this.syncStore.enqueue({
          ownerId: this.ownerId,
          deviceId: this.deviceId,
          entityType: "profile",
          entityId: this.ownerId,
          action: "upsert",
          baseRevision: change.revision,
          payload: this.buildProfilePayload(),
          workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
          coalesce: true,
        });
        this.rerunRequested = true;
        continue;
      }

      // Even if outbox enqueue hasn't settled yet (e.g. mid-keystroke race), never blindly
      // overwrite a document whose local content diverges from its last acknowledged base!
      if (change.entityType === "document") {
        const incomingDoc = toClientDocument(payload);
        const currentDocs = store.get(documentsAtom);
        const existingLocal = currentDocs.find((d) => d.id === incomingDoc.id);
        const knownBase = docBases[incomingDoc.id];
        if (
          existingLocal &&
          typeof knownBase === "string" &&
          existingLocal.content !== knownBase &&
          existingLocal.content !== incomingDoc.content
        ) {
          await this.reconcileConflictingDocument({
            entityId: incomingDoc.id,
            localPayload: existingLocal as unknown as Record<string, unknown>,
            remotePayload: payload,
            remoteRevision: change.revision,
            kind: "edit_conflict",
          });
          revisions[key] = change.revision;
          continue;
        }
      }

      await this.syncStore.setRevision(key, change.revision);
      revisions[key] = change.revision;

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
            if (payload.preferences && typeof payload.preferences === "object") {
              const prefs = payload.preferences as Record<string, unknown>;
              this.knownProfilePreferences = { ...this.knownProfilePreferences, ...prefs };
              if (prefs.prayerPrefs && typeof prefs.prayerPrefs === "object") {
                const remotePrayer = normalizePrayerPrefs(prefs.prayerPrefs);
                this.previousPrayerPrefs = remotePrayer;
                store.set(prayerPrefsAtom, remotePrayer);
              }
              if (prefs.fitness && typeof prefs.fitness === "object") {
                const remoteFitness = normalizeFitnessData(prefs.fitness);
                const mergedFitness = mergeFitnessData(store.get(fitnessAtom), remoteFitness);
                this.previousFitness = mergedFitness;
                store.set(fitnessAtom, mergedFitness);
                if (JSON.stringify(mergedFitness) !== JSON.stringify(remoteFitness) && this.ownerId) {
                  const owner = this.ownerId;
                  queueMicrotask(() => {
                    void this.handleLocalChange({
                      entityType: "profile",
                      entityId: owner,
                      action: "upsert",
                      payload: this.buildProfilePayload(),
                      debounced: false,
                    });
                  });
                }
              }
            }
            break;
          }
          case "document": {
            const incoming = toClientDocument(payload);
            const currentDocs = store.get(documentsAtom);
            await this.syncStore.setDocumentBase(incoming.id, incoming.content);
            docBases[incoming.id] = incoming.content;
            if (typeof incoming.trashedAt === "number") {
              await applyRemoteDocuments((docs, trashed) => ({
                active: docs.filter((d) => d.id !== incoming.id),
                trashed: [incoming, ...trashed.filter((d) => d.id !== incoming.id)],
              }));
              break;
            }
            // Check for daily-page date collision against a DIFFERENT local document ID
            const colliding = incoming.dateKey
              ? currentDocs.find((d) => d.dateKey === incoming.dateKey && d.id !== incoming.id)
              : undefined;
            if (colliding) {
              const collidingDirty = await this.syncStore.hasPendingForEntity(
                entityKeyOf("document", colliding.id),
              );
              if (collidingDirty || colliding.content.trim().length > 0) {
                await this.reconcileConflictingDocument({
                  entityId: colliding.id,
                  localPayload: colliding as unknown as Record<string, unknown>,
                  remotePayload: payload,
                  remoteRevision: change.revision,
                  kind: "date_collision",
                  removeSourceId: colliding.id,
                });
                return;
              }
              // Replace untouched empty placeholder daily page with the real cloud daily page
              await applyRemoteDocuments((docs, trashed) => ({
                active: docs.map((d) => (d.id === colliding.id ? incoming : d)),
                trashed: trashed.filter((d) => d.id !== incoming.id),
              }));
              return;
            }
            await applyRemoteDocuments((docs, trashed) => {
              const idx = docs.findIndex((d) => d.id === incoming.id);
              const nextActive =
                idx >= 0 ? docs.map((d, i) => (i === idx ? incoming : d)) : [...docs, incoming];
              return {
                active: nextActive,
                trashed: trashed.filter((d) => d.id !== incoming.id),
              };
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
            const rawCat = stripRevision(payload) as unknown as Category;
            const curColors = store.get(categoryColorsAtom);
            const { color: validColor } = reconcileRemoteCategoryColor(
              { color: rawCat.color, hasColorField: Object.hasOwn(payload, "color") },
              curColors[rawCat.id],
            );
            const cat: Category = validColor
              ? { id: rawCat.id, name: rawCat.name, alias: rawCat.alias, color: validColor }
              : { id: rawCat.id, name: rawCat.name, alias: rawCat.alias };
            const current = store.get(goalsAtom);
            const next: Goals = {
              ...current,
              categories: current.categories.some((c) => c.id === cat.id)
                ? current.categories.map((c) => (c.id === cat.id ? cat : c))
                : [...current.categories, cat],
            };
            this.previousGoals = next;
            store.set(goalsAtom, next);
            const nextColors = { ...curColors };
            if (cat.color && cat.color !== "Jade") nextColors[cat.id] = cat.color;
            else delete nextColors[cat.id];
            if (JSON.stringify(nextColors) !== JSON.stringify(curColors)) {
              store.set(categoryColorsAtom, nextColors);
            }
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
          case "historical_activity": {
            const rec = stripRevision(payload) as unknown as DurableCompletionRecord;
            await mergeRemoteHistoricalActivity([rec]);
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
          await applyRemoteDocuments((docs, trashed) => ({
            active: docs.filter((d) => d.id !== entityId),
            trashed: trashed.filter((d) => d.id !== entityId),
          }));
          break;
        }
        case "goal_category": {
          const current = store.get(goalsAtom);
          const next = { ...current, categories: current.categories.filter((c) => c.id !== entityId) };
          this.previousGoals = next;
          store.set(goalsAtom, next);
          const curColors = store.get(categoryColorsAtom);
          if (Object.hasOwn(curColors, entityId)) {
            const nextColors = { ...curColors };
            delete nextColors[entityId];
            store.set(categoryColorsAtom, nextColors);
          }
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
        case "historical_activity": {
          await removeRemoteHistoricalActivity(entityId);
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
      await acknowledgeDirtySyncMarkers([{ key }], this.workspaceId);
      await this.syncStore.setRevision(key, conflict.remoteRevision);
      if (conflict.kind === "delete_conflict") {
        await this.applyRemoteDeleteLocally(conflict.entityType, conflict.entityId);
      } else if (conflict.entityType === "document") {
        const remoteDoc = toClientDocument(conflict.remotePayload);
        await applyRemoteDocuments(
          (docs) => {
            const filtered = docs.filter((d) => d.id !== conflict.entityId && d.id !== remoteDoc.id);
            return [...filtered, remoteDoc];
          },
          { forceOverwriteIds: new Set([conflict.entityId, remoteDoc.id]) },
        );
      } else if (conflict.entityType === "goal") {
        const remote = stripRevision(conflict.remotePayload) as unknown as Goal;
        await runWithoutSyncEcho(async () => {
          const store = getDefaultStore();
          const current = store.get(goalsAtom);
          const goals = current.goals.map(g => g.id === remote.id ? remote : g);
          if (!goals.some(g => g.id === remote.id)) goals.push(remote);
          this.previousGoals = { ...current, goals };
          store.set(goalsAtom, this.previousGoals);
        });
      } else if (conflict.entityType === "calendar_block") {
        await applyRemoteCalendarBlock(conflict.entityId, stripRevision(conflict.remotePayload) as unknown as Block);
      }
      await this.syncStore.deleteConflict(conflictId);
      await this.refreshState();
      return;
    }

    if (resolution === "keep_local") {
      if (conflict.entityType === "goal") {
        const store = getDefaultStore();
        const current = store.get(goalsAtom);
        const local = conflict.localPayload as unknown as Goal;
        const goals = current.goals.map(g => g.id === local.id ? local : g);
        if (!goals.some(g => g.id === local.id)) goals.push(local);
        await runWithoutSyncEcho(async () => {
          this.previousGoals = { ...current, goals };
          store.set(goalsAtom, this.previousGoals);
        });
      }
      await this.syncStore.removeOperationsForEntity(key);
      await acknowledgeDirtySyncMarkers([{ key }], this.workspaceId);
      await this.syncStore.setRevision(key, conflict.remoteRevision);
      await this.syncStore.enqueue({
        ownerId: this.ownerId,
        deviceId: this.deviceId,
        entityType: conflict.entityType,
        entityId: conflict.entityId,
        action: "upsert",
        baseRevision: conflict.remoteRevision,
        payload: conflict.localPayload,
        workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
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
      await acknowledgeDirtySyncMarkers([{ key }], this.workspaceId);
      await this.syncStore.setRevision(entityKeyOf("document", remoteDoc.id), conflict.remoteRevision);

      await applyRemoteDocuments(
        (docs) => {
          const rest = docs.filter((d) => d.id !== conflict.entityId && d.id !== remoteDoc.id);
          return [...rest, remoteDoc, copyDoc];
        },
        { forceOverwriteIds: new Set([conflict.entityId, remoteDoc.id]) },
      );

      await this.syncStore.enqueue({
        ownerId: this.ownerId,
        deviceId: this.deviceId,
        entityType: "document",
        entityId: copyDoc.id,
        action: "upsert",
        baseRevision: null,
        payload: copyDoc as unknown as Record<string, unknown>,
        workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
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
      await acknowledgeDirtySyncMarkers([{ key }], this.workspaceId);
      await this.syncStore.setRevision(entityKeyOf("document", mergedDoc.id), conflict.remoteRevision);

      await applyRemoteDocuments(
        (docs) => {
          const rest = docs.filter((d) => d.id !== conflict.entityId && d.id !== mergedDoc.id);
          return [...rest, mergedDoc];
        },
        { forceOverwriteIds: new Set([conflict.entityId, mergedDoc.id]) },
      );

      await this.syncStore.enqueue({
        ownerId: this.ownerId,
        deviceId: this.deviceId,
        entityType: "document",
        entityId: mergedDoc.id,
        action: "upsert",
        baseRevision: conflict.remoteRevision,
        payload: mergedDoc as unknown as Record<string, unknown>,
        workspaceGeneration: this.serverWorkspaceGeneration ?? undefined,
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
