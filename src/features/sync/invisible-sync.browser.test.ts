import { getDefaultStore } from "jotai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { documentsAtom, type Document } from "../../utils/atoms/multi-document";
import { openPages, persistWorkspacePages } from "../pages/repository";
import { SyncEngine } from "./engine";
import { createSyncStore, entityKeyOf, type OutboxOperation } from "./outbox";
import { readRecoveryHistory } from "./recovery-history";
import { purgeAccountWorkspace, userScope } from "./scope";
import {
  SyncAuthError,
  type BootstrapResponse,
  type PullChangeItem,
  type PushOperationResult,
  type SyncTransport,
} from "./transport";

class MultiDeviceServer {
  private seq = 0;
  public entities = new Map<string, { revision: number; deleted: boolean; payload: Record<string, unknown> }>();
  public ops = new Map<string, PushOperationResult>();
  public changes: PullChangeItem[] = [];
  public bootstrapCalls = 0;
  public pullCalls = 0;
  public pushCalls = 0;
  public failNextPushes = 0;
  public failAuthOnce = false;
  public refreshCalls = 0;
  public refreshSucceeds = true;
  private subscribers = new Set<(deviceId?: string) => void>();

  public transport(): SyncTransport {
    return {
      pushBatch: async (deviceId: string, operations: OutboxOperation[]) => {
        this.pushCalls++;
        if (this.failAuthOnce) {
          this.failAuthOnce = false;
          throw new SyncAuthError("JWT expired");
        }
        if (this.failNextPushes > 0) {
          this.failNextPushes--;
          throw new Error("Simulated temporary Supabase outage");
        }
        const results: PushOperationResult[] = [];
        for (const op of operations) {
          const prev = this.ops.get(op.operationId);
          if (prev) {
            results.push({ ...prev, deduplicated: true });
            continue;
          }
          const key = entityKeyOf(op.entityType, op.entityId);
          const existing = this.entities.get(key);
          if (op.action === "upsert" && existing?.deleted && (op.baseRevision === null || op.baseRevision < existing.revision)) {
            const rejected: PushOperationResult = {
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              status: "rejected",
              revision: existing.revision,
              reason: "deleted_tombstone",
            };
            this.ops.set(op.operationId, rejected);
            results.push(rejected);
            continue;
          }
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
            this.ops.set(op.operationId, conflict);
            results.push(conflict);
            continue;
          }
          const nextRev = (existing?.revision ?? 0) + 1;
          this.entities.set(key, {
            revision: nextRev,
            deleted: op.action === "delete",
            payload: op.action === "delete" ? {} : { ...op.payload },
          });
          const seq = ++this.seq;
          this.changes.push({
            seq,
            entityType: op.entityType,
            entityId: op.entityId,
            action: op.action,
            revision: nextRev,
            payload: op.action === "delete" ? null : { ...op.payload },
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
          this.ops.set(op.operationId, applied);
          results.push(applied);
        }
        for (const cb of this.subscribers) cb(deviceId);
        return { serverTime: new Date().toISOString(), latestSeq: this.seq, results };
      },

      pullChanges: async (afterSeq: number, limit = 100) => {
        this.pullCalls++;
        if (this.failAuthOnce) {
          this.failAuthOnce = false;
          throw new SyncAuthError("JWT expired");
        }
        const filtered = this.changes.filter((c) => c.seq > afterSeq);
        const page = filtered.slice(0, limit);
        return {
          changes: page,
          nextSeq: page.length ? page[page.length - 1].seq : afterSeq,
          hasMore: filtered.length > limit,
          latestSeq: this.changes.at(-1)?.seq ?? 0,
          serverTime: new Date().toISOString(),
        };
      },

      bootstrap: async (): Promise<BootstrapResponse> => {
        this.bootstrapCalls++;
        const docs: Record<string, unknown>[] = [];
        const revisions: Record<string, number> = {};
        const tombstones: Record<string, number> = {};
        for (const [key, val] of this.entities.entries()) {
          if (val.deleted) {
            tombstones[key] = val.revision;
            continue;
          }
          revisions[key] = val.revision;
          if (key.startsWith("document:")) docs.push({ ...val.payload, revision: val.revision });
        }
        return {
          profile: null,
          documents: docs,
          documentOrder: docs.map((d) => String(d.id)),
          goalCategories: [],
          goals: [],
          goalEntries: [],
          calendarBlocks: [],
          snapshots: [],
          completedTasks: [],
          historicalActivity: [],
          revisions,
          tombstones,
          latestSeq: this.changes.at(-1)?.seq ?? 0,
          serverTime: new Date().toISOString(),
        };
      },

      refreshSession: async () => {
        this.refreshCalls++;
        return this.refreshSucceeds;
      },

      subscribe: (_ownerId, cb, onStatus) => {
        this.subscribers.add(cb);
        queueMicrotask(() => onStatus?.("SUBSCRIBED"));
        return () => {
          this.subscribers.delete(cb);
        };
      },
    };
  }
}

function makeDoc(overrides: Partial<Document> & { id: string }): Document {
  return {
    content: "",
    lastModified: Date.now(),
    version: crypto.randomUUID(),
    ...overrides,
  };
}

async function seedOrder(workspaceId: string): Promise<void> {
  const db = await openPages(workspaceId);
  try {
    if ((await db.get("settings", "order")) === undefined) {
      await db.put("settings", [], "order");
    }
  } finally {
    db.close();
  }
}

describe("Phase 6.6B & 6.6C — Invisible sync scheduler, automatic reconciliation & recovery", () => {
  const workspaces: string[] = [];
  const engines: SyncEngine[] = [];

  function alloc(): { ownerId: string; workspaceId: string } {
    const ownerId = `u66-${crypto.randomUUID()}`;
    workspaces.push(ownerId);
    return { ownerId, workspaceId: userScope(ownerId) };
  }

  afterEach(async () => {
    for (const eng of engines.splice(0)) {
      await eng.stop();
    }
    for (const ownerId of workspaces.splice(0)) {
      await purgeAccountWorkspace(ownerId);
    }
  });

  it("coalesces 10 concurrent syncNow() triggers into a bounded single follow-up cycle (no unbounded promise queue)", async () => {
    const { ownerId, workspaceId } = alloc();
    const server = new MultiDeviceServer();
    const syncStore = createSyncStore(workspaceId);
    await syncStore.setBootstrapped(true);

    const eng = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-1", workspaceId });
    engines.push(eng);
    await eng.start(ownerId);
    server.pullCalls = 0;

    // Fire 10 simultaneous triggers
    await Promise.all(Array.from({ length: 10 }, () => eng.syncNow()));
    // At most 2 cycles (active + 1 coalesced rerun), never 10!
    expect(server.pullCalls).toBeLessThanOrEqual(2);
  });

  it("TEST 04: non-overlapping edits on separate lines auto-merge with zero manual conflicts", async () => {
    const { ownerId, workspaceId } = alloc();
    const server = new MultiDeviceServer();
    const syncStore = createSyncStore(workspaceId);
    await seedOrder(workspaceId);

    // Common base revision 1 on server and local
    const base = "- Buy milk\n- Read book";
    const baseDoc = makeDoc({ id: "doc-merge", content: base });
    await persistWorkspacePages([], [baseDoc], [], [], { workspaceId });
    const eng = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-laptop", workspaceId });
    engines.push(eng);
    await eng.start(ownerId);
    expect(server.entities.get("document:doc-merge")?.revision).toBe(1);

    // Phone independently edits line 2 on server (rev 2)
    await server.transport().pushBatch("dev-phone", [
      {
        operationId: "phone-op-1",
        ownerId,
        deviceId: "dev-phone",
        entityType: "document",
        entityId: "doc-merge",
        entityKey: "document:doc-merge",
        action: "upsert",
        baseRevision: 1,
        payload: { id: "doc-merge", content: "- Buy milk\n- Finish reading book", lastModified: Date.now() },
        createdAt: Date.now(),
        updatedAt: Date.now(),
        attempts: 0,
        nextRetryAt: 0,
      },
    ]);

    // Laptop independently adds line 3 locally (still based on rev 1)
    const laptopDoc = makeDoc({ id: "doc-merge", content: "- Buy milk\n- Read book\n- Go to gym" });
    await persistWorkspacePages([baseDoc], [laptopDoc], [], [], { workspaceId });

    await eng.syncNow();
    await eng.syncNow();

    // ZERO manual conflicts created, and BOTH server AND laptop local state hold BOTH edits merged cleanly!
    expect(await syncStore.getConflicts()).toHaveLength(0);
    expect(server.entities.get("document:doc-merge")?.payload.content).toBe(
      "- Buy milk\n- Finish reading book\n- Go to gym",
    );
    const localAfter = getDefaultStore()
      .get(documentsAtom)
      .find((d) => d.id === "doc-merge");
    expect(localAfter?.content).toBe("- Buy milk\n- Finish reading book\n- Go to gym");
    expect((await syncStore.getRevisions())["document:doc-merge"]).toBe(3);
  });

  it("P0 regression: offline laptop edit + online phone edit never rolls back laptop on reconnect, and legacy SyncDB conflicts are auto-drained", async () => {
    const { ownerId, workspaceId } = alloc();
    const server = new MultiDeviceServer();
    const syncStore = createSyncStore(workspaceId);
    await seedOrder(workspaceId);

    // 1. Seed a legacy Phase 6.5.2 manual SyncConflict record in IndexedDB
    await syncStore.putConflict({
      id: "legacy-conflict-1",
      entityType: "document",
      entityId: "doc-legacy",
      kind: "edit_conflict",
      detectedAt: new Date().toISOString(),
      localPayload: { id: "doc-legacy", title: "Old", content: "Legacy local text", lastModified: Date.now() },
      remotePayload: { id: "doc-legacy", title: "Old", content: "Legacy remote text", lastModified: Date.now() },
      localRevision: 3,
      remoteRevision: 4,
    });
    expect(await syncStore.getConflicts()).toHaveLength(1);

    // 2. Shared single-line base doc synced at rev 1
    const baseDoc = makeDoc({ id: "doc-p0", content: "Today:" });
    await persistWorkspacePages([], [baseDoc], [], [], { workspaceId });
    const eng = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-laptop", workspaceId });
    engines.push(eng);
    await eng.start(ownerId);

    // Legacy conflict is drained automatically on startup!
    expect(await syncStore.getConflicts()).toHaveLength(0);

    // 3. Laptop goes offline (pause/local edit) and appends text on the same line
    const laptopDoc = makeDoc({ id: "doc-p0", content: "Today: laptop offline words" });
    await persistWorkspacePages([baseDoc], [laptopDoc], [], [], { workspaceId });

    // 4. Phone is online and appends text on the same line -> advances server to rev 2
    await server.transport().pushBatch("dev-phone", [
      {
        operationId: "phone-p0-op",
        ownerId,
        deviceId: "dev-phone",
        entityType: "document",
        entityId: "doc-p0",
        entityKey: "document:doc-p0",
        action: "upsert",
        baseRevision: 1,
        payload: { id: "doc-p0", content: "Today: phone online words", lastModified: Date.now() },
        createdAt: Date.now(),
        updatedAt: Date.now(),
        attempts: 0,
        nextRetryAt: 0,
      },
    ]);

    // 5. Laptop reconnects and runs multiple sync cycles (including stale-pull verification!)
    await eng.syncNow();
    await eng.syncNow();
    await eng.syncNow();

    const serverText = String(server.entities.get("document:doc-p0")?.payload.content ?? "");
    const laptopLocalText =
      getDefaultStore()
        .get(documentsAtom)
        .find((d) => d.id === "doc-p0")?.content ?? "";

    // BOTH Laptop AND Server (Phone) MUST contain BOTH Laptop's offline words AND Phone's online words!
    expect(serverText).toContain("laptop offline words");
    expect(serverText).toContain("phone online words");
    expect(laptopLocalText).toBe(serverText);
    expect((await syncStore.getRevisions())["document:doc-p0"]).toBe(3);
    expect(await syncStore.getConflicts()).toHaveLength(0);
  });

  it.each([false, true])("overlap preserves edits when recovery storage fails = %s", async (storageFull) => {
    const { ownerId, workspaceId } = alloc();
    const server = new MultiDeviceServer();
    const syncStore = createSyncStore(workspaceId);
    await seedOrder(workspaceId);

    const baseDoc = makeDoc({ id: "doc-overlap", title: "Travel", content: "- Plan trip to Paris" });
    await persistWorkspacePages([], [baseDoc], [], [], { workspaceId });
    const eng = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-laptop", workspaceId });
    engines.push(eng);
    await eng.start(ownerId);

    // Phone changes Paris -> Kyoto on server (rev 2)
    await server.transport().pushBatch("dev-phone", [
      {
        operationId: "phone-overlap-1",
        ownerId,
        deviceId: "dev-phone",
        entityType: "document",
        entityId: "doc-overlap",
        entityKey: "document:doc-overlap",
        action: "upsert",
        baseRevision: 1,
        payload: { id: "doc-overlap", title: "Travel", content: "- Plan trip to Kyoto", lastModified: Date.now() },
        createdAt: Date.now(),
        updatedAt: Date.now(),
        attempts: 0,
        nextRetryAt: 0,
      },
    ]);

    // Laptop changes Paris -> Tokyo locally (based on rev 1)
    const laptopDoc = makeDoc({ id: "doc-overlap", title: "Travel", content: "- Plan trip to Tokyo" });
    await persistWorkspacePages([baseDoc], [laptopDoc], [], [], { workspaceId });

    if (storageFull) {
      const original = Storage.prototype.setItem;
      const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
        if (key.includes("sp:recovery-history")) throw new DOMException("Full", "QuotaExceededError");
        original.call(this, key, value);
      });
      try {
        await eng.syncNow();
        expect(readRecoveryHistory(workspaceId)).toHaveLength(0);
        expect((await syncStore.getAllOperations()).some((op) => op.payload.content === laptopDoc.content)).toBe(true);
        expect(await syncStore.getDocumentBases()).toMatchObject({ "doc-overlap": baseDoc.content });
      } finally {
        spy.mockRestore();
      }
      // Once device storage recovers, subsequent sync cycles reconcile cleanly,
      // durably record the alternate in Recovery History, and clear the pending outbox.
      await eng.syncNow();
      await eng.syncNow();
      const recoveredAfterQuota = readRecoveryHistory(workspaceId);
      expect(recoveredAfterQuota.length).toBeGreaterThanOrEqual(1);
      expect(recoveredAfterQuota[0].kind).toBe("overlapping_edit");
      const finalCloudText = String(server.entities.get("document:doc-overlap")?.payload.content ?? "");
      expect(new Set([finalCloudText, recoveredAfterQuota[0].content])).toEqual(
        new Set(["- Plan trip to Tokyo", "- Plan trip to Kyoto"]),
      );
      expect(await syncStore.getAllOperations()).toHaveLength(0);
      return;
    }

    await eng.syncNow();
    await eng.syncNow();

    expect(await syncStore.getConflicts()).toHaveLength(0);
    const cloudText = String(server.entities.get("document:doc-overlap")?.payload.content ?? "");
    expect(cloudText).not.toContain("<<<<<<<");
    expect(cloudText).not.toContain("Cloud version");

    // Non-winning version is durably stored in account-scoped Recovery History!
    const recovered = readRecoveryHistory(workspaceId);
    expect(recovered.length).toBeGreaterThanOrEqual(1);
    expect(recovered[0].kind).toBe("overlapping_edit");
    expect(new Set([cloudText, recovered[0].content])).toEqual(
      new Set(["- Plan trip to Tokyo", "- Plan trip to Kyoto"]),
    );
  });

  it("Case 6: page deleted on remote while edited locally respects deletion and preserves edited content in Recovery History", async () => {
    const { ownerId, workspaceId } = alloc();
    const server = new MultiDeviceServer();
    const syncStore = createSyncStore(workspaceId);
    await seedOrder(workspaceId);

    const baseDoc = makeDoc({ id: "doc-del-edit", title: "Draft", content: "Original draft" });
    await persistWorkspacePages([], [baseDoc], [], [], { workspaceId });
    const eng = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-laptop", workspaceId });
    engines.push(eng);
    await eng.start(ownerId);

    // Phone permanently deletes doc-del-edit (rev 2 tombstone)
    await server.transport().pushBatch("dev-phone", [
      {
        operationId: "phone-del-1",
        ownerId,
        deviceId: "dev-phone",
        entityType: "document",
        entityId: "doc-del-edit",
        entityKey: "document:doc-del-edit",
        action: "delete",
        baseRevision: 1,
        payload: { id: "doc-del-edit" },
        createdAt: Date.now(),
        updatedAt: Date.now(),
        attempts: 0,
        nextRetryAt: 0,
      },
    ]);

    // Laptop edits the deleted page while offline
    const editedDoc = makeDoc({ id: "doc-del-edit", title: "Draft", content: "Important offline paragraph" });
    await persistWorkspacePages([baseDoc], [editedDoc], [], [], { workspaceId });

    await eng.syncNow();

    // Server tombstone is respected (never resurrected!) AND edits are safely in Recovery History!
    expect(server.entities.get("document:doc-del-edit")?.deleted).toBe(true);
    const recovered = readRecoveryHistory(workspaceId);
    expect(recovered.some((r) => r.content === "Important offline paragraph" && r.kind === "deleted_while_edited")).toBe(
      true,
    );
  });

  it("TEST 12 & TEST 21 & TEST 23: auto-refreshes expired token, recovers after temporary server failure, and never re-bootstraps when idle", async () => {
    const { ownerId, workspaceId } = alloc();
    const server = new MultiDeviceServer();
    const syncStore = createSyncStore(workspaceId);
    await seedOrder(workspaceId);

    const doc = makeDoc({ id: "doc-resilient", content: "Resilient note" });
    await persistWorkspacePages([], [doc], [], [], { workspaceId });

    const eng = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-1", workspaceId });
    engines.push(eng);
    await eng.start(ownerId);
    expect(server.bootstrapCalls).toBe(1);

    // TEST 12: Auth expires -> transport.refreshSession() succeeds -> sync auto-recovers without pausing!
    server.failAuthOnce = true;
    const doc2 = makeDoc({ id: "doc-resilient", content: "Note after token refresh" });
    await persistWorkspacePages([doc], [doc2], [], [], { workspaceId });
    await eng.syncNow();
    await eng.syncNow();
    expect(server.refreshCalls).toBe(1);
    expect(server.entities.get("document:doc-resilient")?.payload.content).toBe("Note after token refresh");

    // TEST 21: Temporary server failure schedules retry and recovers cleanly when service returns
    server.failNextPushes = 1;
    const doc3 = makeDoc({ id: "doc-resilient", content: "Note after outage" });
    await persistWorkspacePages([doc2], [doc3], [], [], { workspaceId });
    await eng.syncNow();
    // Outbox retains op cleanly after outage; once service returns, next cycle succeeds
    const opsAfterOutage = await syncStore.getAllOperations();
    expect(opsAfterOutage.length).toBeGreaterThanOrEqual(1);
    // Reset retry timer timestamp to simulate backoff elapsed
    await syncStore.enqueue({
      ownerId,
      deviceId: "dev-1",
      entityType: "document",
      entityId: "doc-resilient",
      action: "upsert",
      baseRevision: 2,
      payload: doc3 as unknown as Record<string, unknown>,
      coalesce: true,
    });
    await eng.syncNow();
    expect(server.entities.get("document:doc-resilient")?.payload.content).toBe("Note after outage");

    // TEST 23: Idle sync cycles NEVER re-run full bootstrap!
    await eng.syncNow();
    await eng.syncNow();
    await eng.syncNow();
    expect(server.bootstrapCalls).toBe(1);
  });

  it("Phase 7B edge cases #5 & #7: editing while earlier push is in-flight advances baseRevision cleanly without rollback", async () => {
    const { ownerId, workspaceId } = alloc();
    const server = new MultiDeviceServer();
    const syncStore = createSyncStore(workspaceId);
    await seedOrder(workspaceId);

    const v1 = makeDoc({ id: "doc-inflight", title: "Draft", content: "Version 1" });
    await persistWorkspacePages([], [v1], [], [], { workspaceId });

    let releasePush: (() => void) | null = null;
    const baseTransport = server.transport();
    let holdNextPush = false;
    const delayedTransport = {
      ...baseTransport,
      async pushBatch(deviceId: string, operations: Parameters<typeof baseTransport.pushBatch>[1]) {
        if (holdNextPush) {
          holdNextPush = false;
          await new Promise<void>((resolve) => {
            releasePush = resolve;
          });
        }
        return baseTransport.pushBatch(deviceId, operations);
      },
    };

    const eng = new SyncEngine({ syncStore, transport: delayedTransport, deviceId: "dev-laptop", workspaceId });
    engines.push(eng);
    await eng.start(ownerId);
    expect(server.entities.get("document:doc-inflight")?.revision).toBe(1);

    // Queue v2 via real handleLocalChange and start pushing it while holding the network response
    const v2 = makeDoc({ id: "doc-inflight", title: "Draft", content: "Version 2" });
    const res2 = await persistWorkspacePages([v1], [v2], [], [], { workspaceId });
    await eng.handleLocalChange({
      entityType: "document",
      entityId: "doc-inflight",
      action: "upsert",
      payload: v2 as unknown as Record<string, unknown>,
      localVersion: res2?.markerVersions["document:doc-inflight"] ?? v2.version,
      localGeneration: res2?.generation,
      debounced: true,
    });
    holdNextPush = true;
    const inflightCycle = eng.syncNow();
    // Wait until pushBatch is paused in-flight
    await vi.waitFor(() => expect(releasePush).not.toBeNull());

    // While v2 is in-flight, user edits locally to v3 via real handleLocalChange (seeing rev 1 while v2 is in-flight)
    const v3 = makeDoc({ id: "doc-inflight", title: "Draft", content: "Version 3 newer local" });
    const res3 = await persistWorkspacePages([v2], [v3], [], [], { workspaceId });
    await eng.handleLocalChange({
      entityType: "document",
      entityId: "doc-inflight",
      action: "upsert",
      payload: v3 as unknown as Record<string, unknown>,
      localVersion: res3?.markerVersions["document:doc-inflight"] ?? v3.version,
      localGeneration: res3?.generation,
      debounced: true,
    });

    // Release v2 ack -> server commits rev 2, follow-up v3 advances to baseRevision 2 and pushes cleanly to rev 3!
    const release = releasePush as (() => void) | null;
    if (release) release();
    await inflightCycle;
    await eng.syncNow();

    expect(server.entities.get("document:doc-inflight")?.revision).toBe(3);
    expect(server.entities.get("document:doc-inflight")?.payload.content).toBe("Version 3 newer local");
    expect(await syncStore.getAllOperations()).toHaveLength(0);
    expect(await syncStore.getDocumentBases()).toMatchObject({ "doc-inflight": "Version 3 newer local" });
  });

  it("Phase 7B edge case #6 (delete conflict quota): delete conflict retries cleanly after recovery storage frees up", async () => {
    const { ownerId, workspaceId } = alloc();
    const server = new MultiDeviceServer();
    const syncStore = createSyncStore(workspaceId);
    await seedOrder(workspaceId);

    const baseDoc = makeDoc({ id: "doc-del-quota", title: "Important", content: "Original text" });
    await persistWorkspacePages([], [baseDoc], [], [], { workspaceId });
    const eng = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-laptop", workspaceId });
    engines.push(eng);
    await eng.start(ownerId);

    // Phone deletes page on server (rev 2)
    await server.transport().pushBatch("dev-phone", [
      {
        operationId: "phone-del-quota",
        ownerId,
        deviceId: "dev-phone",
        entityType: "document",
        entityId: "doc-del-quota",
        entityKey: "document:doc-del-quota",
        action: "delete",
        baseRevision: 1,
        payload: { id: "doc-del-quota" },
        createdAt: Date.now(),
        updatedAt: Date.now(),
        attempts: 0,
        nextRetryAt: 0,
      },
    ]);

    // Laptop edits the page locally before pulling the delete
    const edited = makeDoc({ id: "doc-del-quota", title: "Important", content: "Unsaved critical draft" });
    await persistWorkspacePages([baseDoc], [edited], [], [], { workspaceId });

    const original = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key.includes("sp:recovery-history")) throw new DOMException("Full", "QuotaExceededError");
      original.call(this, key, value);
    });
    try {
      await eng.syncNow();
      expect(readRecoveryHistory(workspaceId)).toHaveLength(0);
      // Tombstone must NOT have been prematurely written before recovery history succeeded
      expect((await syncStore.getTombstones())["document:doc-del-quota"]).toBeUndefined();
    } finally {
      spy.mockRestore();
    }

    // Once storage frees up, retry succeeds: recovery saved + tombstone honored
    await eng.syncNow();
    const recovered = readRecoveryHistory(workspaceId);
    expect(recovered.some((r) => r.documentId === "doc-del-quota" && r.content === "Unsaved critical draft")).toBe(true);
    expect((await syncStore.getTombstones())["document:doc-del-quota"]).toBe(2);
  });

  it("Phase 7B edge case #9: Realtime disconnect while online schedules automatic resubscription", async () => {
    const { ownerId, workspaceId } = alloc();
    const server = new MultiDeviceServer();
    const syncStore = createSyncStore(workspaceId);
    await seedOrder(workspaceId);

    let subscribeCount = 0;
    let triggerStatus: ((status: "SUBSCRIBED" | "CHANNEL_ERROR" | "TIMED_OUT" | "CLOSED") => void) | null = null;
    const baseTransport = server.transport();
    const rtTransport = {
      ...baseTransport,
      subscribe(
        _owner: string,
        _onChange: (deviceId?: string) => void,
        onStatus?: (status: "SUBSCRIBED" | "CHANNEL_ERROR" | "TIMED_OUT" | "CLOSED") => void,
      ) {
        subscribeCount++;
        triggerStatus = onStatus ?? null;
        return () => {
          triggerStatus = null;
        };
      },
    };

    const eng = new SyncEngine({ syncStore, transport: rtTransport, deviceId: "dev-rt", workspaceId });
    engines.push(eng);
    await eng.start(ownerId);
    expect(subscribeCount).toBe(1);

    // Simulate Realtime dropping while browser remains online
    const emit = triggerStatus as ((status: "SUBSCRIBED" | "CHANNEL_ERROR" | "TIMED_OUT" | "CLOSED") => void) | null;
    emit?.("CHANNEL_ERROR");
    // Reconnect timer fires at ~2s backoff and automatically resubscribes
    await vi.waitFor(() => expect(subscribeCount).toBeGreaterThanOrEqual(2), { timeout: 5000 });
  });
});
