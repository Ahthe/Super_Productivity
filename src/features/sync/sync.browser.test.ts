import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { documentsAtom, loadWorkspace, type Document } from "../../utils/atoms/multi-document";
import { goalsAtom } from "../goals/model";
import {
  fitnessAtom,
  FITNESS_STORAGE_KEY,
  logBodyWeightEntry,
  logCalorieEntry,
  logWorkoutEntry,
} from "../fitness/model";
import { DEFAULT_FITNESS_DATA } from "../fitness/types";
import { openPages } from "../pages/repository";
import { storage as openCalendarDB } from "../calendar/storage";
import { SyncEngine } from "./engine";
import { readRecoveryHistory } from "./recovery-history";
import { importWorkspaceToAccount, inspectWorkspaceSummary } from "./migration";
import { computeBackoffMs, createSyncStore, entityKeyOf, type OutboxOperation } from "./outbox";
import { guest, purgeAccountWorkspace, scoped, userScope } from "./scope";
import {
  SyncAuthError,
  type BootstrapResponse,
  type PullChangeItem,
  type PushOperationResult,
  type SyncTransport,
} from "./transport";

/**
 * In-memory multi-user server simulator enforcing owner-scoped isolation,
 * optimistic revisions, idempotent operation IDs, and deletion tombstones.
 */
class MockSyncServer {
  private seq = 0;
  private users = new Map<
    string,
    {
      entities: Map<string, { revision: number; deleted: boolean; payload: Record<string, unknown> }>;
      ops: Map<string, PushOperationResult>;
      changes: PullChangeItem[];
    }
  >();
  private subscribers = new Map<string, Set<(deviceId?: string) => void>>();
  public expiredUsers = new Set<string>();
  public failNextPush = false;
  public pushCount = 0;

  private bucket(ownerId: string) {
    let b = this.users.get(ownerId);
    if (!b) {
      b = { entities: new Map(), ops: new Map(), changes: [] };
      this.users.set(ownerId, b);
    }
    return b;
  }

  public transportFor(ownerId: string): SyncTransport {
    return {
      pushBatch: async (deviceId: string, operations: OutboxOperation[]) => {
        if (this.expiredUsers.has(ownerId)) {
          throw new SyncAuthError("JWT expired");
        }
        if (this.failNextPush) {
          this.failNextPush = false;
          throw new Error("Simulated network failure");
        }
        this.pushCount++;
        const b = this.bucket(ownerId);
        const results: PushOperationResult[] = [];

        for (const op of operations) {
          const prevOp = b.ops.get(op.operationId);
          if (prevOp) {
            results.push({ ...prevOp, deduplicated: true });
            continue;
          }

          const key = entityKeyOf(op.entityType, op.entityId);
          const existing = b.entities.get(key);

          // Anti-resurrection check for deleted tombstones
          if (op.action === "upsert" && existing?.deleted && (op.baseRevision === null || op.baseRevision < existing.revision)) {
            const rejected: PushOperationResult = {
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              status: "rejected",
              revision: existing.revision,
              reason: "deleted_tombstone",
            };
            b.ops.set(op.operationId, rejected);
            results.push(rejected);
            continue;
          }

          // Optimistic concurrency conflict check
          if (existing && op.baseRevision !== null && existing.revision > op.baseRevision) {
            const conflict: PushOperationResult = {
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              status: "conflict",
              revision: existing.revision,
              conflictKind: existing.deleted ? "delete_conflict" : "edit_conflict",
              remoteRevision: existing.revision,
              remotePayload: existing.payload,
            };
            b.ops.set(op.operationId, conflict);
            results.push(conflict);
            continue;
          }

          const nextRev = (existing?.revision ?? 0) + 1;
          b.entities.set(key, {
            revision: nextRev,
            deleted: op.action === "delete",
            payload: op.payload,
          });
          const seq = ++this.seq;
          b.changes.push({
            seq,
            entityType: op.entityType,
            entityId: op.entityId,
            action: op.action,
            revision: nextRev,
            payload: op.action === "delete" ? null : op.payload,
            operationId: op.operationId,
            deviceId,
            createdAt: new Date().toISOString(),
          });
          const applied: PushOperationResult = {
            operationId: op.operationId,
            entityType: op.entityType,
            entityId: op.entityId,
            status: "applied",
            revision: nextRev,
          };
          b.ops.set(op.operationId, applied);
          results.push(applied);
        }

        for (const cb of this.subscribers.get(ownerId) ?? []) cb(deviceId);
        return { serverTime: new Date().toISOString(), latestSeq: this.seq, results };
      },

      pullChanges: async (afterSeq: number, limit = 100) => {
        if (this.expiredUsers.has(ownerId)) throw new SyncAuthError("JWT expired");
        const b = this.bucket(ownerId);
        const filtered = b.changes.filter((c) => c.seq > afterSeq);
        const page = filtered.slice(0, limit);
        const nextSeq = page.length ? page[page.length - 1].seq : afterSeq;
        return {
          changes: page,
          nextSeq,
          hasMore: filtered.length > limit,
          latestSeq: b.changes.at(-1)?.seq ?? 0,
          serverTime: new Date().toISOString(),
        };
      },

      bootstrap: async (): Promise<BootstrapResponse> => {
        if (this.expiredUsers.has(ownerId)) throw new SyncAuthError("JWT expired");
        const b = this.bucket(ownerId);
        const docs: Record<string, unknown>[] = [];
        const cats: Record<string, unknown>[] = [];
        const goals: Record<string, unknown>[] = [];
        const entries: Record<string, unknown>[] = [];
        const blocks: Record<string, unknown>[] = [];
        const revisions: Record<string, number> = {};
        const tombstones: Record<string, number> = {};
        let profile: BootstrapResponse["profile"] = null;

        for (const [key, val] of b.entities.entries()) {
          if (val.deleted) {
            tombstones[key] = val.revision;
            continue;
          }
          revisions[key] = val.revision;
          if (key.startsWith("profile:")) profile = { ...val.payload, revision: val.revision } as BootstrapResponse["profile"];
          else if (key.startsWith("document:")) docs.push({ ...val.payload, revision: val.revision });
          else if (key.startsWith("goal_category:")) cats.push({ ...val.payload, revision: val.revision });
          else if (key.startsWith("goal:")) goals.push({ ...val.payload, revision: val.revision });
          else if (key.startsWith("goal_entry:")) entries.push({ ...val.payload, revision: val.revision });
          else if (key.startsWith("calendar_block:")) blocks.push({ ...val.payload, revision: val.revision });
        }

        return {
          profile,
          documents: docs,
          documentOrder: docs.map((d) => String(d.id)),
          goalCategories: cats,
          goals,
          goalEntries: entries,
          calendarBlocks: blocks,
          snapshots: [],
          completedTasks: [],
          revisions,
          tombstones,
          latestSeq: b.changes.at(-1)?.seq ?? 0,
          serverTime: new Date().toISOString(),
        };
      },

      subscribe: (_owner: string, cb: (deviceId?: string) => void) => {
        let set = this.subscribers.get(ownerId);
        if (!set) {
          set = new Set();
          this.subscribers.set(ownerId, set);
        }
        set.add(cb);
        return () => {
          set?.delete(cb);
        };
      },
    };
  }

  public getEntityCount(ownerId: string, prefix: string): number {
    const b = this.users.get(ownerId);
    if (!b) return 0;
    let count = 0;
    for (const [k, v] of b.entities.entries()) {
      if (k.startsWith(prefix) && !v.deleted) count++;
    }
    return count;
  }
}

describe("Phase 6 offline-first sync engine, outbox & migration", () => {
  const createdWorkspaces: string[] = [];

  beforeEach(async () => {
    localStorage.clear();
    await loadWorkspace();
  });

  afterEach(async () => {
    for (const userId of createdWorkspaces.splice(0)) {
      await purgeAccountWorkspace(userId);
    }
  });

  it("coalesces rapid unsent edits without mutating in-flight operations and computes exponential backoff", async () => {
    const ws = "test-coalesce-" + crypto.randomUUID();
    createdWorkspaces.push(ws);
    const store = createSyncStore(userScope(ws));
    try {
      const op1 = await store.enqueue({
        ownerId: ws,
        deviceId: "dev-1",
        entityType: "document",
        entityId: "doc-1",
        action: "upsert",
        baseRevision: 1,
        payload: { id: "doc-1", content: "H" },
      });
      const op2 = await store.enqueue({
        ownerId: ws,
        deviceId: "dev-1",
        entityType: "document",
        entityId: "doc-1",
        action: "upsert",
        baseRevision: 1,
        payload: { id: "doc-1", content: "Hello world" },
      });

      expect(op2.operationId).toBe(op1.operationId);
      expect(op2.payload.content).toBe("Hello world");
      expect((await store.getAllOperations()).length).toBe(1);

      // Mark op1 in-flight; a newer edit must create a separate queued op instead of mutating in-flight
      await store.markInFlight([op1.operationId], true);
      const op3 = await store.enqueue({
        ownerId: ws,
        deviceId: "dev-1",
        entityType: "document",
        entityId: "doc-1",
        action: "upsert",
        baseRevision: 1,
        payload: { id: "doc-1", content: "Hello world!" },
      });
      expect(op3.operationId).not.toBe(op1.operationId);
      expect((await store.getAllOperations()).length).toBe(2);

      // Exponential backoff grows cleanly and stays bounded
      const b1 = computeBackoffMs(1, 1000, 60000);
      const b3 = computeBackoffMs(3, 1000, 60000);
      const b20 = computeBackoffMs(20, 1000, 60000);
      expect(b1).toBeGreaterThanOrEqual(2000);
      expect(b3).toBeGreaterThanOrEqual(8000);
      expect(b20).toBeLessThanOrEqual(60000);
    } finally {
      await store.close();
    }
  });

  it("deduplicates repeated pushes via idempotent operation IDs and enforces deletion tombstones", async () => {
    const userId = "user-idem-" + crypto.randomUUID();
    createdWorkspaces.push(userId);
    const server = new MockSyncServer();
    const transport = server.transportFor(userId);

    const op: OutboxOperation = {
      operationId: "op-fixed-1",
      ownerId: userId,
      deviceId: "dev-a",
      entityType: "document",
      entityId: "doc-1",
      entityKey: "document:doc-1",
      action: "upsert",
      baseRevision: null,
      payload: { id: "doc-1", content: "Created once", lastModified: Date.now() },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      attempts: 0,
      nextRetryAt: 0,
    };

    const first = await transport.pushBatch("dev-a", [op]);
    const second = await transport.pushBatch("dev-a", [op]);

    expect(first.results[0].status).toBe("applied");
    expect(first.results[0].revision).toBe(1);
    expect(second.results[0].status).toBe("applied");
    expect(second.results[0].deduplicated).toBe(true);
    expect(second.results[0].revision).toBe(1);
    expect(server.getEntityCount(userId, "document:")).toBe(1);

    // Delete the document (rev 2 tombstone)
    const delOp: OutboxOperation = {
      ...op,
      operationId: "op-delete-1",
      action: "delete",
      baseRevision: 1,
      payload: { id: "doc-1" },
    };
    const delRes = await transport.pushBatch("dev-a", [delOp]);
    expect(delRes.results[0].status).toBe("applied");
    expect(delRes.results[0].revision).toBe(2);

    // Stale retry with baseRevision 1 cannot resurrect deleted document!
    const staleRes = await transport.pushBatch("dev-b", [
      { ...op, operationId: "op-stale-resurrect", baseRevision: 1, payload: { id: "doc-1", content: "Zombie" } },
    ]);
    expect(staleRes.results[0].status).toBe("rejected");
    expect(staleRes.results[0].reason).toBe("deleted_tombstone");
    expect(server.getEntityCount(userId, "document:")).toBe(0);
  });

  it("never overwrites unsynchronized local documents, preserves both versions on conflict, and retains pending edits on session expiry", async () => {
    const userId = "user-conflict-" + crypto.randomUUID();
    createdWorkspaces.push(userId);
    const server = new MockSyncServer();
    const syncStore = createSyncStore(userScope(userId));
    const engine = new SyncEngine({ syncStore, transport: server.transportFor(userId), deviceId: "dev-laptop" });

    try {
      // Seed revision 1 on server from phone
      const phoneTransport = server.transportFor(userId);
      const docId = crypto.randomUUID();
      await phoneTransport.pushBatch("dev-phone", [
        {
          operationId: "phone-init",
          ownerId: userId,
          deviceId: "dev-phone",
          entityType: "document",
          entityId: docId,
          entityKey: `document:${docId}`,
          action: "upsert",
          baseRevision: null,
          payload: { id: docId, title: "Notes", content: "Initial text", lastModified: Date.now() },
          createdAt: Date.now(),
          updatedAt: Date.now(),
          attempts: 0,
          nextRetryAt: 0,
        },
      ]);

      await engine.start(userId);
      expect(getDefaultStore().get(documentsAtom).some((d) => d.id === docId && d.content === "Initial text")).toBe(true);

      // Pause laptop transport (simulate offline) and queue a local edit at baseRevision 1
      await engine.pause("offline");
      await engine.handleLocalChange({
        entityType: "document",
        entityId: docId,
        action: "upsert",
        payload: { id: docId, title: "Notes", content: "Laptop offline edit", lastModified: Date.now() },
      });

      // Meanwhile phone edits the same document to rev 2
      await phoneTransport.pushBatch("dev-phone", [
        {
          operationId: "phone-rev2",
          ownerId: userId,
          deviceId: "dev-phone",
          entityType: "document",
          entityId: docId,
          entityKey: `document:${docId}`,
          action: "upsert",
          baseRevision: 1,
          payload: { id: docId, title: "Notes", content: "Phone cloud edit", lastModified: Date.now() },
          createdAt: Date.now(),
          updatedAt: Date.now(),
          attempts: 0,
          nextRetryAt: 0,
        },
      ]);

      // Simulate expired session: pending outbox edits must survive untouched!
      server.expiredUsers.add(userId);
      await engine.start(userId);
      expect((await syncStore.getAllOperations()).length).toBe(1);

      // Re-authenticate: sync runs, automatically reconciles without manual conflict modals, and preserves alternate in Recovery History!
      server.expiredUsers.delete(userId);
      await engine.start(userId);
      await engine.syncNow();

      expect((await syncStore.getConflicts()).length).toBe(0);
      const finalDocs = getDefaultStore().get(documentsAtom);
      const doc = finalDocs.find((d) => d.id === docId);
      expect(doc).toBeDefined();
      const recovery = readRecoveryHistory();
      const allPreservedText = [doc?.content ?? "", ...recovery.map((r) => r.content)].join("\n");
      expect(allPreservedText).toContain("Phone cloud edit");
      expect(allPreservedText).toContain("Laptop offline edit");
      expect(recovery.length).toBeGreaterThanOrEqual(1);
    } finally {
      await engine.stop();
    }
  });

  it("imports guest workspace without deleting guest data, prevents duplicate imports on retry, and isolates accounts", async () => {
    const userA = "user-a-" + crypto.randomUUID();
    const userB = "user-b-" + crypto.randomUUID();
    createdWorkspaces.push(userA, userB);

    // Populate guest workspace with a page, goal, and calendar block
    const guestDoc: Document = {
      id: "guest-doc-1",
      title: "Guest journal",
      content: "- [ ] Morning walk",
      lastModified: Date.now(),
    };
    const guestPages = await openPages(guest);
    const ptx = guestPages.transaction(["pages", "settings"], "readwrite");
    await ptx.objectStore("pages").clear();
    await ptx.objectStore("pages").put(guestDoc);
    await ptx.objectStore("settings").put([guestDoc.id], "order");
    await ptx.done;
    guestPages.close();

    const guestCal = await openCalendarDB(guest);
    await guestCal.put("blocks", {
      id: "blk-1",
      title: "Morning walk",
      date: "2026-12-14",
      start: 480,
      end: 510,
    });
    guestCal.close();

    getDefaultStore().set(goalsAtom, {
      categories: [{ id: "cat-1", name: "Gym", alias: "gym" }],
      goals: [{ id: "goal-1", categoryId: "cat-1", name: "Walking", alias: "walking", method: "Quantity", unit: "steps", weekly: 35000 }],
      entries: [{ id: "entry-1", goalId: "goal-1", date: "2026-12-14", amount: 5000 }],
    });

    const summary = await inspectWorkspaceSummary(guest);
    expect(summary.pages).toBe(1);
    expect(summary.goals).toBe(1);
    expect(summary.blocks).toBe(1);
    expect(summary.hasMeaningfulData).toBe(true);

    // Import into Account A (without reload in test)
    const firstImport = await importWorkspaceToAccount({
      userId: userA,
      email: "a@example.com",
      sourceScope: guest,
      reload: false,
    });
    expect(firstImport.imported).toBe(true);
    expect(firstImport.queuedOperations).toBeGreaterThanOrEqual(6);

    // Retrying the same import must NOT duplicate records or operations
    const retryImport = await importWorkspaceToAccount({
      userId: userA,
      email: "a@example.com",
      sourceScope: guest,
      reload: false,
    });
    expect(retryImport.imported).toBe(false);
    expect(retryImport.queuedOperations).toBe(0);

    // Guest workspace remains completely intact
    const guestVerify = await openPages(guest);
    expect((await guestVerify.get("pages", "guest-doc-1"))?.content).toBe("- [ ] Morning walk");
    guestVerify.close();

    // Account B has zero access to Account A's local storage or IndexedDB
    expect(localStorage.getItem(scoped("sp:guest:goals", userScope(userB)))).toBeNull();
    const bPages = await openPages(userScope(userB));
    expect(await bPages.get("pages", "guest-doc-1")).toBeUndefined();
    bPages.close();

    // Purging Account A on sign-out removes Account A's private data (including Mew memory & chat) while leaving Guest untouched
    localStorage.setItem(`sp:mew:memory:v2:${userA}`, JSON.stringify([{ slot: 1, note: "Secret pref", revision: "r1" }]));
    localStorage.setItem(`sp:mew:session:v1:${userA}`, JSON.stringify({ date: "2026-12-17", turns: [] }));
    await purgeAccountWorkspace(userA);
    expect(localStorage.getItem(scoped("sp:guest:goals", userScope(userA)))).toBeNull();
    expect(localStorage.getItem(`sp:mew:memory:v2:${userA}`)).toBeNull();
    expect(localStorage.getItem(`sp:mew:session:v1:${userA}`)).toBeNull();
    expect(localStorage.getItem(scoped("sp:guest:goals", guest))).not.toBeNull();
  });

  it("syncs Superlog fitness records to cloud, survives sign-out purge, and merges concurrent offline devices", async () => {
    const userId = "user-fitness-" + crypto.randomUUID();
    createdWorkspaces.push(userId);
    const server = new MockSyncServer();
    const store = getDefaultStore();
    store.set(fitnessAtom, { ...DEFAULT_FITNESS_DATA });

    // Device 1 signs in, records body weight + workout + calories, syncs to cloud, then signs out!
    const syncStore1 = createSyncStore(userScope(userId));
    const engine1 = new SyncEngine({
      syncStore: syncStore1,
      transport: server.transportFor(userId),
      deviceId: "dev-phone",
      workspaceId: userScope(userId),
    });

    try {
      await engine1.start(userId);
      const bw = logBodyWeightEntry({ weightLbs: 176.4, date: "2026-12-17" });
      const wo = logWorkoutEntry({ exercise: "Bench Press", weightLbs: 185, sets: 3, reps: 8, date: "2026-12-17" });
      const cal = logCalorieEntry({ calories: 1850, proteinG: 160, label: "All day", date: "2026-12-17" });

      // Wait briefly for microtask subscriber enqueue, then flush to cloud
      await new Promise((r) => setTimeout(r, 25));
      await engine1.syncNow();
      expect((await syncStore1.getAllOperations()).length).toBe(0);
      expect(server.getEntityCount(userId, "profile:")).toBe(1);

      // Sign out cleanly: purge account local storage + reset in-memory atom to empty
      await engine1.stop();
      await purgeAccountWorkspace(userId);
      store.set(fitnessAtom, { ...DEFAULT_FITNESS_DATA });
      expect(localStorage.getItem(scoped(FITNESS_STORAGE_KEY, userScope(userId)))).toBeNull();
      expect(store.get(fitnessAtom).bodyWeights).toHaveLength(0);

      // Device 2 (fresh sign-in) starts up and bootstraps from cloud -> all fitness records are restored!
      const syncStore2 = createSyncStore(userScope(userId));
      const engine2 = new SyncEngine({
        syncStore: syncStore2,
        transport: server.transportFor(userId),
        deviceId: "dev-laptop",
        workspaceId: userScope(userId),
      });
      try {
        await engine2.start(userId);
        const restored = store.get(fitnessAtom);
        expect(restored.bodyWeights.map((b) => b.id)).toEqual([bw.entry.id]);
        expect(restored.workouts.map((w) => w.id)).toEqual([wo.entry.id]);
        expect(restored.calories.map((c) => c.id)).toEqual([cal.entry.id]);

        // Now go offline on laptop, log Squat locally while phone pushes Deadlift to cloud concurrently
        await engine2.pause("offline");
        const laptopSquat = logWorkoutEntry({ exercise: "Squat", weightLbs: 225, sets: 4, reps: 5, date: "2026-12-17" });
        await new Promise((r) => setTimeout(r, 25));
        expect((await syncStore2.getAllOperations()).length).toBeGreaterThanOrEqual(1);

        const phoneDeadlift = {
          id: "w-phone-deadlift",
          date: "2026-12-17",
          exercise: "Deadlift",
          weightLbs: 315,
          sets: 3,
          reps: 5,
          createdAt: Date.now() + 50,
        };
        await server.transportFor(userId).pushBatch("dev-phone", [
          {
            operationId: "phone-fitness-concurrent",
            ownerId: userId,
            deviceId: "dev-phone",
            entityType: "profile",
            entityId: userId,
            entityKey: `profile:${userId}`,
            action: "upsert",
            baseRevision: 1,
            payload: {
              preferences: {
                fitness: {
                  ...restored,
                  workouts: [...restored.workouts, phoneDeadlift],
                },
              },
            },
            createdAt: Date.now(),
            updatedAt: Date.now(),
            attempts: 0,
            nextRetryAt: 0,
          },
        ]);

        // Reconnect laptop -> pulls remote change, CRDT-merges BOTH Squat & Deadlift, and pushes merged state!
        await engine2.start(userId);
        await engine2.syncNow();
        const merged = store.get(fitnessAtom);
        expect(merged.workouts.map((w) => w.id)).toContain(wo.entry.id);
        expect(merged.workouts.map((w) => w.id)).toContain(laptopSquat.entry.id);
        expect(merged.workouts.map((w) => w.id)).toContain(phoneDeadlift.id);
        expect(merged.bodyWeights.map((b) => b.id)).toEqual([bw.entry.id]);
      } finally {
        await engine2.stop();
      }
    } finally {
      await engine1.stop();
    }
  });
});
