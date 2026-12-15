import { afterEach, describe, expect, it } from "vitest";
import type { Document } from "../../utils/atoms/multi-document";
import {
  acknowledgeDirtySyncMarkers,
  openPages,
  persistWorkspacePages,
  readDirtySyncMarkers,
  readWorkspacePages,
  replaceSyncedPages,
  type PersistResult,
} from "../pages/repository";
import { SyncEngine } from "./engine";
import { createSyncStore, entityKeyOf, type OutboxOperation } from "./outbox";
import { purgeAccountWorkspace, userScope } from "./scope";
import type {
  BootstrapResponse,
  PullChangeItem,
  PushOperationResult,
  SyncTransport,
} from "./transport";

class ControlledSyncServer {
  private seq = 0;
  public entities = new Map<string, { revision: number; deleted: boolean; payload: Record<string, unknown> }>();
  public ops = new Map<string, PushOperationResult>();
  public changes: PullChangeItem[] = [];
  public pushLog: OutboxOperation[][] = [];
  private gateResolve: (() => void) | null = null;
  private gatePromise: Promise<void> | null = null;
  public onPushEntered: (() => void) | null = null;

  public pauseNextPush(): { entered: Promise<void>; release: () => void } {
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    this.onPushEntered = markEntered;
    this.gatePromise = new Promise<void>((resolve) => {
      this.gateResolve = resolve;
    });
    return {
      entered,
      release: () => {
        const fn = this.gateResolve;
        this.gateResolve = null;
        this.gatePromise = null;
        this.onPushEntered = null;
        fn?.();
      },
    };
  }

  public transport(): SyncTransport {
    return {
      pushBatch: async (deviceId: string, operations: OutboxOperation[]) => {
        if (this.gatePromise) {
          this.onPushEntered?.();
          await this.gatePromise;
        }
        this.pushLog.push(operations.map((o) => ({ ...o, payload: { ...o.payload } })));
        const results: PushOperationResult[] = [];
        for (const op of operations) {
          const prev = this.ops.get(op.operationId);
          if (prev) {
            results.push({ ...prev, deduplicated: true });
            continue;
          }
          const key = entityKeyOf(op.entityType, op.entityId);
          const existing = this.entities.get(key);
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
        return { serverTime: new Date().toISOString(), latestSeq: this.seq, results };
      },

      pullChanges: async (afterSeq: number, limit = 100) => {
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
        const docs: Record<string, unknown>[] = [];
        const revisions: Record<string, number> = {};
        const tombstones: Record<string, number> = {};
        let documentOrder: string[] = [];
        for (const [key, val] of this.entities.entries()) {
          if (val.deleted) {
            tombstones[key] = val.revision;
            continue;
          }
          revisions[key] = val.revision;
          if (key.startsWith("document:")) {
            docs.push({ ...val.payload, revision: val.revision });
          } else if (key === "document_order:order" && Array.isArray(val.payload.orderedIds)) {
            documentOrder = val.payload.orderedIds.map(String);
          }
        }
        if (documentOrder.length === 0) {
          documentOrder = docs.filter((d) => typeof d.trashedAt !== "number").map((d) => String(d.id));
        }
        return {
          profile: null,
          documents: docs,
          documentOrder,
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

      subscribe: () => () => {},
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

describe("Phase 6.5.1A — Version-aware durable offline crash recovery", () => {
  const workspaces: string[] = [];
  const engines: SyncEngine[] = [];
  const trackedState = new Map<string, { active: Document[]; trashed: Document[]; initialized?: boolean }>();

  function allocWorkspace(): { ownerId: string; workspaceId: string } {
    const ownerId = `u-${crypto.randomUUID()}`;
    workspaces.push(ownerId);
    const workspaceId = userScope(ownerId);
    trackedState.set(workspaceId, { active: [], trashed: [], initialized: false });
    return { ownerId, workspaceId };
  }

  async function commitPages(
    workspaceId: string,
    nextActive: Document[],
    nextTrashed: Document[] = [],
    options?: { trackSyncMarkers?: boolean },
  ): Promise<PersistResult | undefined> {
    const prev = trackedState.get(workspaceId) ?? { active: [], trashed: [], initialized: false };
    if (!prev.initialized) {
      const db = await openPages(workspaceId);
      try {
        if ((await db.get("settings", "order")) === undefined) {
          await db.put("settings", [], "order");
        }
      } finally {
        db.close();
      }
      prev.initialized = true;
    }
    const res = await persistWorkspacePages(prev.active, nextActive, prev.trashed, nextTrashed, {
      workspaceId,
      ...options,
    });
    trackedState.set(workspaceId, { active: [...nextActive], trashed: [...nextTrashed], initialized: true });
    return res;
  }

  afterEach(async () => {
    for (const eng of engines.splice(0)) {
      eng.stop();
    }
    trackedState.clear();
    for (const ownerId of workspaces.splice(0)) {
      await purgeAccountWorkspace(ownerId);
    }
  });

  it("1. Older pending operation plus newer committed local edit coalesces outbox to newest state", async () => {
    const { ownerId, workspaceId } = allocWorkspace();
    const server = new ControlledSyncServer();
    const syncStore = createSyncStore(workspaceId);
    await syncStore.setBootstrapped(true);

    const docOld = makeDoc({ id: "doc-repro", content: "older offline edit", version: "ver-1" });
    await commitPages(workspaceId, [docOld]);
    await syncStore.enqueue({
      ownerId,
      deviceId: "dev-a",
      entityType: "document",
      entityId: "doc-repro",
      action: "upsert",
      baseRevision: null,
      localVersion: "ver-1",
      localGeneration: 1,
      payload: { id: "doc-repro", content: "older offline edit", lastModified: docOld.lastModified },
    });

    // Newer local edit commits to IDB, simulating crash before outbox enqueue runs
    const docNew = makeDoc({ id: "doc-repro", content: "newer offline edit", version: "ver-2" });
    await commitPages(workspaceId, [docNew]);

    const engine = new SyncEngine({
      syncStore,
      transport: server.transport(),
      deviceId: "dev-a",
      workspaceId,
    });
    engines.push(engine);
    engine.attachLocalObservers(ownerId);

    await engine.reconcileDirtyLocalDocuments();

    const ops = await syncStore.getAllOperations();
    const docOps = ops.filter((o) => o.entityType === "document" && o.entityId === "doc-repro");
    expect(docOps).toHaveLength(1);
    expect(docOps[0].payload.content).toBe("newer offline edit");
    expect(docOps[0].localVersion).toBe("ver-2");

    const remainingMarkers = await readDirtySyncMarkers(workspaceId);
    expect(Object.keys(remainingMarkers)).toHaveLength(0);

    // Pushing to server must carry the newest committed edit
    await engine.start(ownerId);
    const cloudDoc = server.entities.get("document:doc-repro");
    expect(cloudDoc?.payload.content).toBe("newer offline edit");
  });

  it("2. Older in-flight operation plus newer local edit preserves in-flight and converges with advancing baseRevision", async () => {
    const { ownerId, workspaceId } = allocWorkspace();
    const server = new ControlledSyncServer();
    const syncStore = createSyncStore(workspaceId);
    await syncStore.setBootstrapped(true);

    const docV1 = makeDoc({ id: "doc-inflight", content: "v1 edit", version: "v1" });
    const res1 = await commitPages(workspaceId, [docV1]);
    await syncStore.enqueue({
      ownerId,
      deviceId: "dev-a",
      entityType: "document",
      entityId: "doc-inflight",
      action: "upsert",
      baseRevision: null,
      localVersion: "v1",
      localGeneration: res1?.generation ?? 1,
      payload: { id: "doc-inflight", content: "v1 edit", lastModified: docV1.lastModified },
    });
    await acknowledgeDirtySyncMarkers(
      [{ key: "document:doc-inflight", version: "v1", generation: res1?.generation ?? 1 }],
      workspaceId,
    );

    const engine = new SyncEngine({
      syncStore,
      transport: server.transport(),
      deviceId: "dev-a",
      workspaceId,
    });
    engines.push(engine);
    engine.attachLocalObservers(ownerId);

    // Pause server while v1 is in-flight
    const pause = server.pauseNextPush();
    const syncPromise = engine.start(ownerId);
    await pause.entered;

    // While v1 is in-flight, commit v2 locally and reconcile
    const docV2 = makeDoc({ id: "doc-inflight", content: "v2 edit while in flight", version: "v2" });
    await commitPages(workspaceId, [docV2]);
    await engine.reconcileDirtyLocalDocuments();

    // Verify in-flight op was NOT mutated and a follow-up op was queued
    const midOps = (await syncStore.getAllOperations()).filter((o) => o.entityId === "doc-inflight");
    expect(midOps).toHaveLength(2);
    expect(midOps.find((o) => o.inFlight)?.payload.content).toBe("v1 edit");
    expect(midOps.find((o) => !o.inFlight)?.payload.content).toBe("v2 edit while in flight");

    // Release v1 push; follow-up v2 should advance its baseRevision and commit cleanly
    pause.release();
    await syncPromise;
    await engine.syncNow();

    expect(await syncStore.getAllOperations()).toHaveLength(0);
    expect(await syncStore.getConflicts()).toHaveLength(0);
    expect(server.entities.get("document:doc-inflight")?.payload.content).toBe("v2 edit while in flight");
    expect(server.entities.get("document:doc-inflight")?.revision).toBe(2);
  });

  it("3. Crash after IndexedDB commit before outbox enqueue recovers on startup", async () => {
    const { ownerId, workspaceId } = allocWorkspace();
    const server = new ControlledSyncServer();
    const syncStore = createSyncStore(workspaceId);
    await syncStore.setBootstrapped(true);

    const doc = makeDoc({ id: "doc-crash-idb", content: "committed to IDB before tab died", version: "v-crash" });
    await commitPages(workspaceId, [doc]);

    // Outbox is completely empty simulating crash right after IDB tx.done
    expect(await syncStore.getAllOperations()).toHaveLength(0);
    expect(Object.keys(await readDirtySyncMarkers(workspaceId))).toContain("document:doc-crash-idb");

    const engine = new SyncEngine({
      syncStore,
      transport: server.transport(),
      deviceId: "dev-a",
      workspaceId,
    });
    engines.push(engine);
    await engine.start(ownerId);

    expect(server.entities.get("document:doc-crash-idb")?.payload.content).toBe("committed to IDB before tab died");
    expect(Object.keys(await readDirtySyncMarkers(workspaceId))).toHaveLength(0);
  });

  it("4. Crash during rapid consecutive edits recovers strictly the latest committed state", async () => {
    const { ownerId, workspaceId } = allocWorkspace();
    const server = new ControlledSyncServer();
    const syncStore = createSyncStore(workspaceId);
    await syncStore.setBootstrapped(true);

    for (let i = 1; i <= 12; i++) {
      await commitPages(workspaceId, [makeDoc({ id: "doc-rapid", content: `rapid revision #${i}`, version: `ver-${i}` })]);
      if (i === 4) {
        // Simulate an earlier edit making it into outbox before subsequent edits crashed out
        await syncStore.enqueue({
          ownerId,
          deviceId: "dev-a",
          entityType: "document",
          entityId: "doc-rapid",
          action: "upsert",
          baseRevision: null,
          localVersion: "ver-4",
          localGeneration: 4,
          payload: { id: "doc-rapid", content: "rapid revision #4", lastModified: Date.now() },
        });
      }
    }

    const engine = new SyncEngine({
      syncStore,
      transport: server.transport(),
      deviceId: "dev-a",
      workspaceId,
    });
    engines.push(engine);
    await engine.start(ownerId);

    expect(server.entities.get("document:doc-rapid")?.payload.content).toBe("rapid revision #12");
  });

  it("5. Offline edit followed by simulated browser restart syncs newest edit", async () => {
    const { ownerId, workspaceId } = allocWorkspace();
    const server = new ControlledSyncServer();

    // Session 1: bootstrapped, commits offline edit, then stops before syncing
    const store1 = createSyncStore(workspaceId);
    await store1.setBootstrapped(true);
    await commitPages(workspaceId, [makeDoc({ id: "doc-restart", content: "edited offline before restart" })]);
    store1.close();

    // Session 2 (fresh SyncStore + SyncEngine after restart)
    const store2 = createSyncStore(workspaceId);
    const engine2 = new SyncEngine({
      syncStore: store2,
      transport: server.transport(),
      deviceId: "dev-a",
      workspaceId,
    });
    engines.push(engine2);
    await engine2.start(ownerId);

    expect(server.entities.get("document:doc-restart")?.payload.content).toBe("edited offline before restart");
  });

  it("6. Offline trash followed by restart syncs trashedAt and trashedDateKey", async () => {
    const { ownerId, workspaceId } = allocWorkspace();
    const server = new ControlledSyncServer();
    const syncStore = createSyncStore(workspaceId);
    await syncStore.setBootstrapped(true);

    const active = makeDoc({ id: "doc-keep", content: "active paper", dateKey: "2026-12-14" });
    const trashed = makeDoc({
      id: "doc-trashed",
      content: "moved to trash offline",
      trashedAt: 1765700000000,
      trashedDateKey: "2026-12-13",
      pinned: false,
    });
    await commitPages(workspaceId, [active], [trashed]);

    // Fresh engine after restart
    const engine = new SyncEngine({
      syncStore: createSyncStore(workspaceId),
      transport: server.transport(),
      deviceId: "dev-a",
      workspaceId,
    });
    engines.push(engine);
    await engine.start(ownerId);

    const cloudTrashed = server.entities.get("document:doc-trashed");
    expect(cloudTrashed?.deleted).toBe(false);
    expect(cloudTrashed?.payload.trashedAt).toBe(1765700000000);
    expect(cloudTrashed?.payload.trashedDateKey).toBe("2026-12-13");
    expect(cloudTrashed?.payload.dateKey).toBeUndefined();
  });

  it("7. Offline restore followed by restart clears trashedAt on cloud", async () => {
    const { ownerId, workspaceId } = allocWorkspace();
    const server = new ControlledSyncServer();
    const syncStore = createSyncStore(workspaceId);
    await syncStore.setBootstrapped(true);

    const active = makeDoc({ id: "doc-base", content: "base" });
    const trashed = makeDoc({
      id: "doc-restore-me",
      content: "restored offline",
      trashedAt: 1765700000000,
      trashedDateKey: "2026-12-12",
    });
    await commitPages(workspaceId, [active], [trashed]);

    const eng1 = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-a", workspaceId });
    engines.push(eng1);
    await eng1.start(ownerId);
    expect(server.entities.get("document:doc-restore-me")?.payload.trashedAt).toBe(1765700000000);
    eng1.stop();

    // Restore offline without running sync yet
    const restored = makeDoc({
      id: "doc-restore-me",
      content: "restored offline",
      dateKey: "2026-12-12",
      trashedAt: undefined,
      trashedDateKey: undefined,
    });
    await commitPages(workspaceId, [active, restored], []);

    // Fresh engine after restart
    const eng2 = new SyncEngine({
      syncStore: createSyncStore(workspaceId),
      transport: server.transport(),
      deviceId: "dev-a",
      workspaceId,
    });
    engines.push(eng2);
    await eng2.start(ownerId);

    const cloudDoc = server.entities.get("document:doc-restore-me");
    expect(cloudDoc?.payload.trashedAt).toBeUndefined();
    expect(cloudDoc?.payload.dateKey).toBe("2026-12-12");
  });

  it("8. Permanent deletion while an older upsert is pending supersedes upsert with delete tombstone", async () => {
    const { ownerId, workspaceId } = allocWorkspace();
    const server = new ControlledSyncServer();
    const syncStore = createSyncStore(workspaceId);
    await syncStore.setBootstrapped(true);

    const keep = makeDoc({ id: "doc-stay", content: "stay" });
    const doomed = makeDoc({ id: "doc-doomed", content: "old pending content", version: "v1" });
    await commitPages(workspaceId, [keep, doomed], []);

    await syncStore.enqueue({
      ownerId,
      deviceId: "dev-a",
      entityType: "document",
      entityId: "doc-doomed",
      action: "upsert",
      baseRevision: null,
      localVersion: "v1",
      localGeneration: 1,
      payload: { id: "doc-doomed", content: "old pending content", lastModified: doomed.lastModified },
    });

    // Permanently delete locally (removed from both active and trashed)
    await commitPages(workspaceId, [keep], []);

    const engine = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-a", workspaceId });
    engines.push(engine);
    engine.attachLocalObservers(ownerId);
    await engine.reconcileDirtyLocalDocuments();

    const ops = (await syncStore.getAllOperations()).filter((o) => o.entityId === "doc-doomed");
    expect(ops).toHaveLength(1);
    expect(ops[0].action).toBe("delete");

    await engine.start(ownerId);
    expect(server.entities.get("document:doc-doomed")?.deleted).toBe(true);
  });

  it("9. Document ordering mutation followed by restart recovers exact new order", async () => {
    const { ownerId, workspaceId } = allocWorkspace();
    const server = new ControlledSyncServer();
    const syncStore = createSyncStore(workspaceId);
    await syncStore.setBootstrapped(true);

    const d1 = makeDoc({ id: "doc-1", content: "first" });
    const d2 = makeDoc({ id: "doc-2", content: "second" });
    const d3 = makeDoc({ id: "doc-3", content: "third" });
    await commitPages(workspaceId, [d1, d2, d3], []);

    const eng1 = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-a", workspaceId });
    engines.push(eng1);
    await eng1.start(ownerId);
    eng1.stop();

    // Reorder locally while offline, simulating crash before order op enqueues
    await commitPages(workspaceId, [d3, d1, d2], []);
    const markers = await readDirtySyncMarkers(workspaceId);
    expect(markers["document_order:order"]).toBeDefined();

    // Restart with fresh engine
    const eng2 = new SyncEngine({
      syncStore: createSyncStore(workspaceId),
      transport: server.transport(),
      deviceId: "dev-a",
      workspaceId,
    });
    engines.push(eng2);
    await eng2.start(ownerId);

    expect(server.entities.get("document_order:order")?.payload.orderedIds).toEqual(["doc-3", "doc-1", "doc-2"]);
    expect(Object.keys(await readDirtySyncMarkers(workspaceId))).toHaveLength(0);
  });

  it("10. Initial bootstrap preserves genuine pre-bootstrap local edits while skipping untouched blank placeholders", async () => {
    // Part A: untouched blank placeholder is NOT pushed before bootstrap
    const blankWs = allocWorkspace();
    const serverA = new ControlledSyncServer();
    const storeA = createSyncStore(blankWs.workspaceId);
    await commitPages(blankWs.workspaceId, [makeDoc({ id: "blank-auto", content: "" })]);
    const engA = new SyncEngine({
      syncStore: storeA,
      transport: serverA.transport(),
      deviceId: "dev-a",
      workspaceId: blankWs.workspaceId,
    });
    engines.push(engA);
    engA.attachLocalObservers(blankWs.ownerId);
    await engA.reconcileDirtyLocalDocuments();
    expect(await storeA.getAllOperations()).toHaveLength(0);

    // Part B: genuine local edit before bootstrap IS preserved and pushed!
    const editWs = allocWorkspace();
    const serverB = new ControlledSyncServer();
    const storeB = createSyncStore(editWs.workspaceId);
    await commitPages(editWs.workspaceId, [
      makeDoc({ id: "genuine-pre-bootstrap", content: "important pre-bootstrap note" }),
    ]);
    const engB = new SyncEngine({
      syncStore: storeB,
      transport: serverB.transport(),
      deviceId: "dev-a",
      workspaceId: editWs.workspaceId,
    });
    engines.push(engB);
    engB.attachLocalObservers(editWs.ownerId);
    await engB.reconcileDirtyLocalDocuments();

    const queued = (await storeB.getAllOperations()).filter((o) => o.entityId === "genuine-pre-bootstrap");
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.content).toBe("important pre-bootstrap note");

    await engB.start(editWs.ownerId);
    expect(serverB.entities.get("document:genuine-pre-bootstrap")?.payload.content).toBe(
      "important pre-bootstrap note",
    );
  });

  it("11. Remote update arriving during local persistence does not overwrite dirty local edit", async () => {
    const { workspaceId } = allocWorkspace();
    const localDoc = makeDoc({ id: "doc-race", content: "my uncommitted offline edit", version: "local-v2" });
    await commitPages(workspaceId, [localDoc]);

    // Remote attempts to replaceSyncedPages with stale remote version
    const staleRemoteDoc = makeDoc({ id: "doc-race", content: "stale remote version", version: "remote-v1" });
    await replaceSyncedPages([staleRemoteDoc], [], { workspaceId });

    const { active } = await readWorkspacePages(workspaceId);
    expect(active.find((d) => d.id === "doc-race")?.content).toBe("my uncommitted offline edit");
  });

  it("12. Recovery marker acknowledgement for an outdated version/generation does not clear newer marker", async () => {
    const { workspaceId } = allocWorkspace();
    const d1 = makeDoc({ id: "doc-ack", content: "first", version: "v1" });
    const res1 = await commitPages(workspaceId, [d1]);

    const d2 = makeDoc({ id: "doc-ack", content: "second", version: "v2" });
    const res2 = await commitPages(workspaceId, [d2]);

    // Delayed async enqueue from v1 finishes and tries to ack v1
    await acknowledgeDirtySyncMarkers(
      [{ key: "document:doc-ack", version: "v1", generation: res1?.generation ?? 1 }],
      workspaceId,
    );

    const markersAfterStaleAck = await readDirtySyncMarkers(workspaceId);
    expect(markersAfterStaleAck["document:doc-ack"]).toBeDefined();
    expect(markersAfterStaleAck["document:doc-ack"].version).toBe("v2");
    expect(markersAfterStaleAck["document:doc-ack"].generation).toBe(res2?.generation);

    // Matching ack for v2 clears it cleanly
    await acknowledgeDirtySyncMarkers(
      [{ key: "document:doc-ack", version: "v2", generation: res2?.generation ?? 2 }],
      workspaceId,
    );
    expect((await readDirtySyncMarkers(workspaceId))["document:doc-ack"]).toBeUndefined();
  });

  it("13. Legacy string recovery markers migrate cleanly and repeated recovery creates no duplicates", async () => {
    const { ownerId, workspaceId } = allocWorkspace();
    const server = new ControlledSyncServer();
    const syncStore = createSyncStore(workspaceId);
    await syncStore.setBootstrapped(true);

    // Persist doc without tracking modern markers, then inject legacy Phase 6.5 `sync_dirty_ids` string[]
    const legacyDoc = makeDoc({ id: "doc-legacy", content: "recovered from legacy marker" });
    await commitPages(workspaceId, [legacyDoc], [], { trackSyncMarkers: false });
    const db = await openPages(workspaceId);
    try {
      await db.put("settings", ["doc-legacy"], "sync_dirty_ids");
    } finally {
      db.close();
    }

    const engine = new SyncEngine({ syncStore, transport: server.transport(), deviceId: "dev-a", workspaceId });
    engines.push(engine);
    engine.attachLocalObservers(ownerId);

    await engine.reconcileDirtyLocalDocuments();
    await engine.reconcileDirtyLocalDocuments();
    await engine.reconcileDirtyLocalDocuments();

    const docOps = (await syncStore.getAllOperations()).filter((o) => o.entityId === "doc-legacy");
    expect(docOps).toHaveLength(1);
    expect(docOps[0].payload.content).toBe("recovered from legacy marker");
  });

  it("14. Two-device convergence after reconnection delivers Device A's newest local state to Device B", async () => {
    const wsA = allocWorkspace();
    const wsB = allocWorkspace();
    const server = new ControlledSyncServer();

    // Device A writes v1, syncs, then goes offline, writes v2 (queued) and v3 (committed to IDB only)
    const storeA = createSyncStore(wsA.workspaceId);
    await storeA.setBootstrapped(true);
    const d1 = makeDoc({ id: "doc-shared", content: "initial shared", version: "v1" });
    await commitPages(wsA.workspaceId, [d1]);

    const engA1 = new SyncEngine({
      syncStore: storeA,
      transport: server.transport(),
      deviceId: "dev-a",
      workspaceId: wsA.workspaceId,
    });
    engines.push(engA1);
    await engA1.start(wsA.ownerId);
    engA1.stop();

    // Device A offline: v2 enqueued, v3 committed to IDB only
    const d2 = makeDoc({ id: "doc-shared", content: "offline v2", version: "v2" });
    const res2 = await commitPages(wsA.workspaceId, [d2]);
    await storeA.enqueue({
      ownerId: wsA.ownerId,
      deviceId: "dev-a",
      entityType: "document",
      entityId: "doc-shared",
      action: "upsert",
      baseRevision: 1,
      localVersion: "v2",
      localGeneration: res2?.generation ?? 2,
      payload: { id: "doc-shared", content: "offline v2", lastModified: d2.lastModified },
    });
    const d3 = makeDoc({ id: "doc-shared", content: "newest offline v3", version: "v3" });
    await commitPages(wsA.workspaceId, [d3]);

    // Device A reconnects and syncs
    const engA2 = new SyncEngine({
      syncStore: createSyncStore(wsA.workspaceId),
      transport: server.transport(),
      deviceId: "dev-a",
      workspaceId: wsA.workspaceId,
    });
    engines.push(engA2);
    await engA2.start(wsA.ownerId);

    // Device B bootstraps from cloud and sees newest offline v3
    const storeB = createSyncStore(wsB.workspaceId);
    const engB = new SyncEngine({
      syncStore: storeB,
      transport: server.transport(),
      deviceId: "dev-b",
      workspaceId: wsB.workspaceId,
    });
    engines.push(engB);
    await engB.start(wsA.ownerId);

    expect(server.entities.get("document:doc-shared")?.payload.content).toBe("newest offline v3");
    const bootstrap = await server.transport().bootstrap();
    const pulled = bootstrap.documents.find((d) => d.id === "doc-shared");
    expect(pulled?.content).toBe("newest offline v3");
  });
});
