import type { Document } from "../../utils/atoms/multi-document";
import { scheduledBlocks } from "../calendar/schedule";
import { storage as openCalendarDB } from "../calendar/storage";
import type { Block } from "../calendar/timeline";
import type { CompletedTask } from "../editor/tasks/task-storage";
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
] as const;

export type WorkspacePreviewSummary = {
  sourceScope: string;
  pages: number;
  goals: number;
  categories: number;
  entries: number;
  blocks: number;
  snapshots: number;
  completedTasks: number;
  hasMeaningfulData: boolean;
  fingerprint: string;
};

type WorkspaceSnapshot = {
  pages: Document[];
  order: string[];
  blocks: Block[];
  goals: Goals;
  snapshots: Snapshot[];
  completedTasks: CompletedTask[];
  fields: Partial<Record<(typeof MIGRATION_KEYS)[number], string>>;
};

async function computeFingerprint(data: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function readWorkspaceSnapshot(sourceScope: string): Promise<WorkspaceSnapshot> {
  const pageDb = await openPages(sourceScope);
  const calDb = await openCalendarDB(sourceScope);
  try {
    const order = (await pageDb.get("settings", "order")) ?? [];
    let pages: Document[];
    if (order.length > 0) {
      const loaded = await Promise.all(order.map((id) => pageDb.get("pages", id)));
      pages = loaded.filter((p): p is Document => Boolean(p));
    } else {
      pages = await pageDb.getAll("pages");
    }
    const blocks = await calDb.getAll("blocks");
    const fields: WorkspaceSnapshot["fields"] = {};
    for (const key of MIGRATION_KEYS) {
      const raw = localStorage.getItem(scoped(key, sourceScope));
      if (raw !== null) fields[key] = raw;
    }

    const goals: Goals = JSON.parse(fields["sp:guest:goals"] ?? '{"categories":[],"goals":[],"entries":[]}');
    const snapshots: Snapshot[] = JSON.parse(fields["ephe:snapshots"] ?? "[]");
    const completedTasks: CompletedTask[] = JSON.parse(fields["ephe:completed-tasks"] ?? "[]");

    return {
      pages,
      order: pages.map((p) => p.id),
      blocks,
      goals,
      snapshots,
      completedTasks,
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
    snap.pages.some((p) => p.content.trim().length > 0 || Boolean(p.title?.trim()) || (p.modules?.length ?? 0) > 0);
  const hasMeaningfulData =
    hasPageContent ||
    singleContent.trim().length > 0 ||
    snap.goals.categories.length > 0 ||
    snap.goals.goals.length > 0 ||
    snap.goals.entries.length > 0 ||
    snap.blocks.length > 0 ||
    snap.snapshots.length > 0 ||
    snap.completedTasks.length > 0;

  const fingerprint = await computeFingerprint({
    pages: snap.pages.map((p) => ({ id: p.id, dateKey: p.dateKey, title: p.title, content: p.content })),
    blocks: snap.blocks.map((b) => ({ id: b.id, date: b.date, start: b.start, end: b.end })),
    goals: snap.goals,
    snapshots: snap.snapshots.map((s) => s.id),
    completedTasks: snap.completedTasks.map((c) => c.id),
    singleContent,
  });

  return {
    sourceScope,
    pages: snap.pages.length,
    goals: snap.goals.goals.length,
    categories: snap.goals.categories.length,
    entries: snap.goals.entries.length,
    blocks: snap.blocks.length + derivedBlocks.length,
    snapshots: snap.snapshots.length,
    completedTasks: snap.completedTasks.length,
    hasMeaningfulData,
    fingerprint,
  };
}

/**
 * Copies existing local workspace data into the authenticated account's isolated workspace
 * and queues idempotent upload operations.
 * - Never deletes or modifies the original guest workspace.
 * - Prevents duplicate imports on retry using deterministic operation IDs and an import ledger.
 */
export async function importWorkspaceToAccount(options: {
  userId: string;
  email?: string;
  sourceScope?: string;
  reload?: boolean;
}): Promise<{ imported: boolean; fingerprint: string; queuedOperations: number }> {
  const sourceScope = options.sourceScope ?? guest;
  const targetScope = userScope(options.userId);
  const snap = await readWorkspaceSnapshot(sourceScope);
  const summary = await inspectWorkspaceSummary(sourceScope);
  const syncStore = createSyncStore(targetScope);

  try {
    const existingLedger = await syncStore.getImportLedger();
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
      return { imported: false, fingerprint: summary.fingerprint, queuedOperations: 0 };
    }

    // Copy pages and blocks into the isolated account IndexedDB databases
    const targetPages = await openPages(targetScope);
    const targetCal = await openCalendarDB(targetScope);
    try {
      const pageTx = targetPages.transaction(["pages", "settings"], "readwrite");
      await pageTx.objectStore("pages").clear();
      for (const page of snap.pages) {
        await pageTx.objectStore("pages").put(page);
      }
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
        preferences: {},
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
