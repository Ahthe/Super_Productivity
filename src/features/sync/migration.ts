import type { Document } from "../../utils/atoms/multi-document";
import { scheduledBlocks } from "../calendar/schedule";
import { storage as openCalendarDB } from "../calendar/storage";
import type { Block } from "../calendar/timeline";
import type { CompletedTask } from "../editor/tasks/task-storage";
import {
  HISTORICAL_ACTIVITY_KEY,
  readHistoricalActivity,
  type DurableCompletionRecord,
} from "../goals/historical-activity";
import {
  FITNESS_STORAGE_KEY,
  countFitnessRecords,
  hasFitnessRecords,
  normalizeFitnessData,
} from "../fitness/model";
import type { FitnessData } from "../fitness/types";
import type { Goals } from "../goals/model";
import { openPages } from "../pages/repository";
import type { Snapshot } from "../snapshots/snapshot-storage";
import { getOrCreateDeviceId } from "./engine";
import { createSyncStore } from "./outbox";
import { guest, saveAccountWorkspaceMeta, scoped, switchWorkspace, userScope } from "./scope";

const MIGRATION_KEYS = [
  "sp:guest:started",
  "sp:guest:goals",
  "ephe:completed-tasks",
  "ephe:snapshots",
  "ephe:editor-content",
  "sp:active-page",
  HISTORICAL_ACTIVITY_KEY,
  FITNESS_STORAGE_KEY,
] as const;

export type WorkspacePreviewSummary = {
  sourceScope: string;
  pages: number;
  trashedPages: number;
  goals: number;
  categories: number;
  entries: number;
  blocks: number;
  snapshots: number;
  completedTasks: number;
  historicalActivity: number;
  fitnessRecords: number;
  hasMeaningfulData: boolean;
  fingerprint: string;
};

type WorkspaceSnapshot = {
  pages: Document[];
  trashedPages: Document[];
  order: string[];
  blocks: Block[];
  goals: Goals;
  fitness: FitnessData;
  snapshots: Snapshot[];
  completedTasks: CompletedTask[];
  historicalActivity: DurableCompletionRecord[];
  fields: Partial<Record<(typeof MIGRATION_KEYS)[number], string>>;
};

async function computeFingerprint(data: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Reads active pages (in exact active ordering) and trashed pages independently
 * from the source workspace without ever inserting trashed pages into active ordering.
 */
async function readWorkspaceSnapshot(sourceScope: string): Promise<WorkspaceSnapshot> {
  const pageDb = await openPages(sourceScope);
  const calDb = await openCalendarDB(sourceScope);
  try {
    const rawOrder = await pageDb.get("settings", "order");
    const orderSetting = Array.isArray(rawOrder) ? rawOrder : [];
    const allStored = await pageDb.getAll("pages");
    const byId = new Map(allStored.map((p) => [p.id, p]));

    const activePages: Document[] = [];
    const activeIds = new Set<string>();
    if (orderSetting.length > 0) {
      for (const id of orderSetting) {
        const doc = byId.get(id);
        if (doc && typeof doc.trashedAt !== "number" && !activeIds.has(doc.id)) {
          activePages.push(doc);
          activeIds.add(doc.id);
        }
      }
      // Recover any live non-trashed pages missing from order
      for (const doc of allStored) {
        if (typeof doc.trashedAt !== "number" && !activeIds.has(doc.id)) {
          activePages.push(doc);
          activeIds.add(doc.id);
        }
      }
    } else {
      for (const doc of allStored) {
        if (typeof doc.trashedAt !== "number") {
          activePages.push(doc);
          activeIds.add(doc.id);
        }
      }
    }

    const trashedPages = allStored
      .filter((doc) => typeof doc.trashedAt === "number" && !activeIds.has(doc.id))
      .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));

    const blocks = await calDb.getAll("blocks");
    const fields: WorkspaceSnapshot["fields"] = {};
    for (const key of MIGRATION_KEYS) {
      const raw = localStorage.getItem(scoped(key, sourceScope));
      if (raw !== null) fields[key] = raw;
    }

    const goals: Goals = JSON.parse(fields["sp:guest:goals"] ?? '{"categories":[],"goals":[],"entries":[]}');
    let fitness: FitnessData = normalizeFitnessData(null);
    if (fields[FITNESS_STORAGE_KEY]) {
      try {
        fitness = normalizeFitnessData(JSON.parse(fields[FITNESS_STORAGE_KEY]));
      } catch {
        fitness = normalizeFitnessData(null);
      }
    }
    const snapshots: Snapshot[] = JSON.parse(fields["ephe:snapshots"] ?? "[]");
    const completedTasks: CompletedTask[] = JSON.parse(fields["ephe:completed-tasks"] ?? "[]");
    const historicalActivity = readHistoricalActivity(sourceScope);

    return {
      pages: activePages,
      trashedPages,
      order: activePages.map((p) => p.id),
      blocks,
      goals,
      fitness,
      snapshots,
      completedTasks,
      historicalActivity,
      fields,
    };
  } finally {
    pageDb.close();
    calDb.close();
  }
}

export async function inspectWorkspaceSummary(sourceScope = guest): Promise<WorkspacePreviewSummary> {
  const snap = await readWorkspaceSnapshot(sourceScope);
  const derivedBlocks = scheduledBlocks(snap.pages);
  const singleContent = snap.fields["ephe:editor-content"]
    ? String(JSON.parse(snap.fields["ephe:editor-content"]) ?? "")
    : "";
  const hasPageContent =
    snap.pages.length > 1 ||
    snap.trashedPages.length > 0 ||
    snap.pages.some((p) => p.content.trim().length > 0 || Boolean(p.title?.trim()) || (p.modules?.length ?? 0) > 0);
  const hasMeaningfulData =
    hasPageContent ||
    singleContent.trim().length > 0 ||
    snap.goals.categories.length > 0 ||
    snap.goals.goals.length > 0 ||
    snap.goals.entries.length > 0 ||
    snap.blocks.length > 0 ||
    snap.snapshots.length > 0 ||
    snap.completedTasks.length > 0 ||
    snap.historicalActivity.length > 0 ||
    hasFitnessRecords(snap.fitness);

  const fingerprint = await computeFingerprint({
    pages: snap.pages.map((p) => ({
      id: p.id,
      dateKey: p.dateKey,
      title: p.title,
      content: p.content,
      pinned: Boolean(p.pinned),
      completed: Object.keys(p.completed ?? {}).sort(),
      modules: (p.modules ?? []).map((m) => m.id),
    })),
    order: snap.order,
    trashedPages: snap.trashedPages.map((p) => ({
      id: p.id,
      trashedAt: p.trashedAt,
      trashedDateKey: p.trashedDateKey,
      title: p.title,
      content: p.content,
      completed: Object.keys(p.completed ?? {}).sort(),
      modules: (p.modules ?? []).map((m) => m.id),
    })),
    blocks: snap.blocks.map((b) => ({ id: b.id, taskId: b.taskId, date: b.date, start: b.start, end: b.end })),
    goals: snap.goals,
    fitness: snap.fitness,
    snapshots: snap.snapshots.map((s) => s.id),
    completedTasks: snap.completedTasks.map((c) => c.id),
    historicalActivity: snap.historicalActivity.map((h) => ({ id: h.id, date: h.date })),
    singleContent,
  });

  return {
    sourceScope,
    pages: snap.pages.length,
    trashedPages: snap.trashedPages.length,
    goals: snap.goals.goals.length,
    categories: snap.goals.categories.length,
    entries: snap.goals.entries.length,
    blocks: snap.blocks.length + derivedBlocks.length,
    snapshots: snap.snapshots.length,
    completedTasks: snap.completedTasks.length,
    historicalActivity: snap.historicalActivity.length,
    fitnessRecords: countFitnessRecords(snap.fitness),
    hasMeaningfulData,
    fingerprint,
  };
}

/**
 * Checks whether an account's target workspace already holds initialized user data so
 * re-import never silently wipes out existing account notes or trash.
 */
async function hasExistingInitializedAccountData(targetScope: string): Promise<boolean> {
  const pageDb = await openPages(targetScope);
  const calDb = await openCalendarDB(targetScope);
  try {
    const existingPages = await pageDb.getAll("pages");
    const existingBlocks = await calDb.getAll("blocks");
    if (existingBlocks.length > 0) return true;
    if (existingPages.length > 1) return true;
    if (
      existingPages.some(
        (p) =>
          p.content.trim().length > 0 ||
          Boolean(p.title?.trim()) ||
          typeof p.trashedAt === "number" ||
          (p.modules?.length ?? 0) > 0 ||
          Object.keys(p.completed ?? {}).length > 0,
      )
    ) {
      return true;
    }
    if (typeof localStorage !== "undefined") {
      const rawFitness = localStorage.getItem(scoped(FITNESS_STORAGE_KEY, targetScope));
      if (rawFitness) {
        try {
          if (hasFitnessRecords(normalizeFitnessData(JSON.parse(rawFitness)))) return true;
        } catch {
          // Ignore malformed storage
        }
      }
    }
    return false;
  } finally {
    pageDb.close();
    calDb.close();
  }
}

export type ImportWorkspaceResult = {
  imported: boolean;
  reason?: "already_imported" | "already_initialized";
  fingerprint: string;
  queuedOperations: number;
};

/**
 * Copies existing local workspace data (active pages, trashed pages, ordering, blocks,
 * goals, snapshots, completed history, and durable historical activity) into the
 * authenticated account's isolated workspace and queues idempotent upload operations.
 * - Never deletes or modifies the original guest workspace.
 * - Never silently overwrites a previously initialized account workspace.
 * - Prevents duplicate imports on retry using deterministic operation IDs and an import ledger.
 */
export async function importWorkspaceToAccount(options: {
  userId: string;
  email?: string;
  sourceScope?: string;
  reload?: boolean;
  forceOverwrite?: boolean;
}): Promise<ImportWorkspaceResult> {
  const sourceScope = options.sourceScope ?? guest;
  const targetScope = userScope(options.userId);
  const snap = await readWorkspaceSnapshot(sourceScope);
  const summary = await inspectWorkspaceSummary(sourceScope);
  const syncStore = createSyncStore(targetScope);

  try {
    const [existingLedger, bootstrapped, existingTargetData] = await Promise.all([
      syncStore.getImportLedger(),
      syncStore.isBootstrapped(),
      hasExistingInitializedAccountData(targetScope),
    ]);

    if (existingLedger && existingLedger.fingerprint === summary.fingerprint) {
      saveAccountWorkspaceMeta({
        userId: options.userId,
        email: options.email,
        mode: "imported",
        initializedAt: existingLedger.importedAt,
        importFingerprint: existingLedger.fingerprint,
      });
      if (options.reload !== false) {
        switchWorkspace(targetScope);
      }
      return {
        imported: false,
        reason: "already_imported",
        fingerprint: summary.fingerprint,
        queuedOperations: 0,
      };
    }

    // Protect previously initialized account workspaces from silent overwrite on re-import
    if (!options.forceOverwrite && (existingLedger !== null || bootstrapped || existingTargetData)) {
      return {
        imported: false,
        reason: "already_initialized",
        fingerprint: summary.fingerprint,
        queuedOperations: 0,
      };
    }

    // Copy active pages, trashed pages (preserving trashedAt/trashedDateKey), active order,
    // and blocks into the isolated account IndexedDB databases.
    const targetPages = await openPages(targetScope);
    const targetCal = await openCalendarDB(targetScope);
    try {
      const pageTx = targetPages.transaction(["pages", "settings"], "readwrite");
      await pageTx.objectStore("pages").clear();
      // Insert trashed pages first (dateKey is undefined, so live unique date index stays free)
      for (const trashed of snap.trashedPages) {
        const sanitizedTrashed: Document = {
          ...trashed,
          dateKey: undefined,
          pinned: false,
        };
        await pageTx.objectStore("pages").put(sanitizedTrashed);
      }
      for (const page of snap.pages) {
        await pageTx.objectStore("pages").put(page);
      }
      // Active ordering contains strictly active page IDs (never trashed IDs!)
      await pageTx.objectStore("settings").put(snap.order, "order");
      await pageTx.done;

      const calTx = targetCal.transaction("blocks", "readwrite");
      await calTx.store.clear();
      for (const block of snap.blocks) {
        await calTx.store.put(block);
      }
      await calTx.done;
    } finally {
      targetPages.close();
      targetCal.close();
    }

    // Copy scoped localStorage fields into account namespace (original guest keys stay untouched!)
    for (const key of MIGRATION_KEYS) {
      const value = snap.fields[key];
      if (value !== undefined) {
        localStorage.setItem(scoped(key, targetScope), value);
      }
    }

    // Queue deterministic idempotent outbox operations so retries never duplicate records
    const deviceId = getOrCreateDeviceId();
    const prefix = `import:${summary.fingerprint.slice(0, 16)}:`;
    let queued = 0;

    const singleContent = snap.fields["ephe:editor-content"]
      ? String(JSON.parse(snap.fields["ephe:editor-content"]) ?? "")
      : "";

    await syncStore.enqueue({
      operationId: `${prefix}profile:${options.userId}`,
      ownerId: options.userId,
      deviceId,
      entityType: "profile",
      entityId: options.userId,
      action: "upsert",
      baseRevision: null,
      payload: {
        email: options.email,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        startedDate: snap.fields["sp:guest:started"],
        singleContent,
        preferences: hasFitnessRecords(snap.fitness) ? { fitness: snap.fitness } : {},
      },
      coalesce: false,
    });
    queued++;

    for (const cat of snap.goals.categories) {
      await syncStore.enqueue({
        operationId: `${prefix}goal_category:${cat.id}`,
        ownerId: options.userId,
        deviceId,
        entityType: "goal_category",
        entityId: cat.id,
        action: "upsert",
        baseRevision: null,
        payload: cat as unknown as Record<string, unknown>,
        coalesce: false,
      });
      queued++;
    }

    for (const goal of snap.goals.goals) {
      await syncStore.enqueue({
        operationId: `${prefix}goal:${goal.id}`,
        ownerId: options.userId,
        deviceId,
        entityType: "goal",
        entityId: goal.id,
        action: "upsert",
        baseRevision: null,
        payload: goal as unknown as Record<string, unknown>,
        coalesce: false,
      });
      queued++;
    }

    // Queue trashed documents before active documents so daily date slots never collide on server
    for (const trashed of snap.trashedPages) {
      const sanitizedTrashed: Document = {
        ...trashed,
        dateKey: undefined,
        pinned: false,
      };
      await syncStore.enqueue({
        operationId: `${prefix}document:${trashed.id}`,
        ownerId: options.userId,
        deviceId,
        entityType: "document",
        entityId: trashed.id,
        action: "upsert",
        baseRevision: null,
        payload: sanitizedTrashed as unknown as Record<string, unknown>,
        localVersion: sanitizedTrashed.version,
        coalesce: false,
      });
      queued++;
    }

    for (const page of snap.pages) {
      await syncStore.enqueue({
        operationId: `${prefix}document:${page.id}`,
        ownerId: options.userId,
        deviceId,
        entityType: "document",
        entityId: page.id,
        action: "upsert",
        baseRevision: null,
        payload: page as unknown as Record<string, unknown>,
        localVersion: page.version,
        coalesce: false,
      });
      queued++;
    }

    if (snap.order.length > 0) {
      await syncStore.enqueue({
        operationId: `${prefix}document_order:order`,
        ownerId: options.userId,
        deviceId,
        entityType: "document_order",
        entityId: "order",
        action: "upsert",
        baseRevision: null,
        payload: { orderedIds: snap.order },
        coalesce: false,
      });
      queued++;
    }

    for (const entry of snap.goals.entries) {
      await syncStore.enqueue({
        operationId: `${prefix}goal_entry:${entry.id}`,
        ownerId: options.userId,
        deviceId,
        entityType: "goal_entry",
        entityId: entry.id,
        action: "upsert",
        baseRevision: null,
        payload: entry as unknown as Record<string, unknown>,
        coalesce: false,
      });
      queued++;
    }

    for (const block of snap.blocks) {
      await syncStore.enqueue({
        operationId: `${prefix}calendar_block:${block.id}`,
        ownerId: options.userId,
        deviceId,
        entityType: "calendar_block",
        entityId: block.id,
        action: "upsert",
        baseRevision: null,
        payload: block as unknown as Record<string, unknown>,
        coalesce: false,
      });
      queued++;
    }

    for (const snapshot of snap.snapshots) {
      await syncStore.enqueue({
        operationId: `${prefix}snapshot:${snapshot.id}`,
        ownerId: options.userId,
        deviceId,
        entityType: "snapshot",
        entityId: snapshot.id,
        action: "upsert",
        baseRevision: null,
        payload: snapshot as unknown as Record<string, unknown>,
        coalesce: false,
      });
      queued++;
    }

    for (const task of snap.completedTasks) {
      await syncStore.enqueue({
        operationId: `${prefix}completed_task:${task.id}`,
        ownerId: options.userId,
        deviceId,
        entityType: "completed_task",
        entityId: task.id,
        action: "upsert",
        baseRevision: null,
        payload: task as unknown as Record<string, unknown>,
        coalesce: false,
      });
      queued++;
    }

    for (const rec of snap.historicalActivity) {
      await syncStore.enqueue({
        operationId: `${prefix}historical_activity:${rec.id}`,
        ownerId: options.userId,
        deviceId,
        entityType: "historical_activity",
        entityId: rec.id,
        action: "upsert",
        baseRevision: null,
        payload: rec as unknown as Record<string, unknown>,
        coalesce: false,
      });
      queued++;
    }

    await syncStore.setImportLedger(summary.fingerprint);
    saveAccountWorkspaceMeta({
      userId: options.userId,
      email: options.email,
      mode: "imported",
      initializedAt: new Date().toISOString(),
      importFingerprint: summary.fingerprint,
    });

    if (options.reload !== false) {
      switchWorkspace(targetScope);
    }

    return { imported: true, fingerprint: summary.fingerprint, queuedOperations: queued };
  } finally {
    await syncStore.close();
  }
}

export function openCloudWorkspaceForAccount(options: { userId: string; email?: string; reload?: boolean }): void {
  saveAccountWorkspaceMeta({
    userId: options.userId,
    email: options.email,
    mode: "cloud",
    initializedAt: new Date().toISOString(),
  });
  if (options.reload !== false) {
    switchWorkspace(userScope(options.userId));
  }
}

export function continueLocallyForAccount(options: { userId: string; email?: string }): void {
  saveAccountWorkspaceMeta({
    userId: options.userId,
    email: options.email,
    mode: "local",
    initializedAt: new Date().toISOString(),
  });
}
