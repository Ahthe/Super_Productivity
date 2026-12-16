import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { documentsAtom, loadWorkspace } from "../../utils/atoms/multi-document";
import { categoryColorsAtom } from "../goals/category-colors";
import { goalsAtom } from "../goals/model";
import { SyncEngine } from "./engine";
import { createSyncStore } from "./outbox";
import { readRecoveryHistory } from "./recovery-history";
import {
  clearQuarantinedGenerationEdits,
  readQuarantinedGenerationEdits,
} from "./reset";
import {
  SyncGenerationMismatchError,
  type BootstrapResponse,
  type PullChangesResponse,
  type PushBatchResponse,
  type SyncTransport,
} from "./transport";

describe("Phase 9.1 — SyncEngine workspace generation fencing, quarantine & category color startup idempotency", () => {
  const ownerId = "acct-gen-test";
  const workspaceId = `user-${ownerId}`;

  beforeEach(async () => {
    localStorage.clear();
    clearQuarantinedGenerationEdits(ownerId);
    const store = getDefaultStore();
    store.set(goalsAtom, { categories: [], goals: [], entries: [] });
    store.set(categoryColorsAtom, {});
    await loadWorkspace();
  });

  afterEach(async () => {
    clearQuarantinedGenerationEdits(ownerId);
    localStorage.clear();
  });

  it("carries workspaceGeneration through outbox/transport, NEVER relabels pre-reset edits, quarantines them recoverably, and loads fresh gen=2 state", async () => {
    const syncStore = createSyncStore(workspaceId);
    let serverGen = 1;
    const pushedBatches: Array<{ expectedGeneration?: number; opIds: string[]; docIds: string[] }> = [];

    const transport: SyncTransport = {
      async bootstrap(): Promise<BootstrapResponse> {
        if (serverGen === 1) {
          return {
            profile: { email: "a@example.test", timezone: "UTC", singleContent: "", revision: 1 },
            documents: [
              { id: "old-doc", title: "Old Note", content: "Original v1", lastModified: 1000, revision: 1 },
            ],
            documentOrder: ["old-doc"],
            supportsCategoryColors: true,
            goalCategories: [{ id: "cat-1", name: "Gym", alias: "gym", color: "Ocean", revision: 1 }],
            goals: [],
            goalEntries: [],
            calendarBlocks: [],
            snapshots: [],
            completedTasks: [],
            revisions: { "document:old-doc": 1, "goal_category:cat-1": 1 },
            tombstones: {},
            latestSeq: 1,
            workspaceGeneration: 1,
            serverTime: new Date().toISOString(),
          };
        }
        return {
          profile: { email: "a@example.test", timezone: "UTC", singleContent: "", revision: 2 },
          documents: [
            { id: "fresh-doc", title: "Fresh Note", content: "Clean start at gen 2", lastModified: 5000, revision: 1 },
          ],
          documentOrder: ["fresh-doc"],
          supportsCategoryColors: true,
          goalCategories: [],
          goals: [],
          goalEntries: [],
          calendarBlocks: [],
          snapshots: [],
          completedTasks: [],
          revisions: { "document:fresh-doc": 1 },
          tombstones: {},
          latestSeq: 1,
          workspaceGeneration: 2,
          serverTime: new Date().toISOString(),
        };
      },
      async pullChanges(afterSeq): Promise<PullChangesResponse> {
        return {
          changes: [],
          nextSeq: afterSeq,
          hasMore: false,
          latestSeq: afterSeq,
          workspaceGeneration: serverGen,
          serverTime: new Date().toISOString(),
        };
      },
      async pushBatch(_deviceId, ops, expectedGeneration): Promise<PushBatchResponse> {
        pushedBatches.push({
          expectedGeneration,
          opIds: ops.map((o) => o.operationId),
          docIds: ops.map((o) => o.entityId),
        });
        if (expectedGeneration !== serverGen) {
          throw new SyncGenerationMismatchError(
            `generation_mismatch: stale workspace generation (client=${expectedGeneration}, server=${serverGen})`,
            serverGen,
          );
        }
        return {
          serverTime: new Date().toISOString(),
          latestSeq: 2,
          workspaceGeneration: serverGen,
          results: ops.map((o) => ({
            operationId: o.operationId,
            entityType: o.entityType,
            entityId: o.entityId,
            status: "applied" as const,
            revision: (o.baseRevision ?? 0) + 1,
          })),
        };
      },
      subscribe: () => () => undefined,
    };

    // Preserve unrelated Account B & Guest keys to verify isolation
    localStorage.setItem("ephe:documents", '[{"id":"guest-doc"}]');
    localStorage.setItem("sp:user-other-acct:ephe:documents", '[{"id":"other-doc"}]');

    const engine = new SyncEngine({ syncStore, transport, deviceId: "dev-B", workspaceId });
    await engine.start(ownerId, transport);
    expect(await syncStore.getWorkspaceGeneration()).toBe(1);

    // Queue an offline edit stamped at generation 1
    await engine.pause("Offline");
    await engine.handleLocalChange({
      entityType: "document",
      entityId: "old-doc",
      action: "upsert",
      payload: { id: "old-doc", title: "Old Note", content: "Offline pre-reset draft on Device B", lastModified: 2000 },
    });

    const queuedBeforeReset = await syncStore.getAllOperations();
    expect(queuedBeforeReset).toHaveLength(1);
    expect(queuedBeforeReset[0].workspaceGeneration).toBe(1);

    // Meanwhile Device A resets Account A to generation 2 and writes fresh-doc
    serverGen = 2;

    // Device B reconnects -> must detect generation 2, quarantine gen-1 edit, NEVER push it at gen=2, and load fresh-doc!
    await engine.start(ownerId, transport);

    // Verify old edit was NEVER pushed with expectedGeneration=2 (never relabeled!)
    expect(pushedBatches.some((b) => b.expectedGeneration === 2 && b.docIds.includes("old-doc"))).toBe(false);

    // Verify generation advanced cleanly and outbox is empty
    expect(await syncStore.getWorkspaceGeneration()).toBe(2);
    expect(await syncStore.getAllOperations()).toHaveLength(0);

    // Verify pre-reset edit is separately recoverable in BOTH quarantine archive AND Recovery History
    const quarantined = readQuarantinedGenerationEdits(ownerId);
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0].fromGeneration).toBe(1);
    expect(quarantined[0].toGeneration).toBe(2);
    expect(quarantined[0].operations[0].entityId).toBe("old-doc");
    expect(quarantined[0].operations[0].workspaceGeneration).toBe(1);

    const recovery = readRecoveryHistory(workspaceId);
    expect(recovery.some((r) => r.content.includes("Offline pre-reset draft on Device B"))).toBe(true);

    // Verify fresh gen=2 document is loaded and old pre-reset doc is gone from working state
    const docs = getDefaultStore().get(documentsAtom);
    expect(docs.map((d) => d.id)).toEqual(["fresh-doc"]);
    expect(docs[0].content).toBe("Clean start at gen 2");

    // Verify Guest and other accounts were untouched
    expect(localStorage.getItem("ephe:documents")).toBe('[{"id":"guest-doc"}]');
    expect(localStorage.getItem("sp:user-other-acct:ephe:documents")).toBe('[{"id":"other-doc"}]');

    // Subsequent edit at generation 2 pushes cleanly with expectedGeneration=2!
    await engine.handleLocalChange({
      entityType: "document",
      entityId: "fresh-doc",
      action: "upsert",
      payload: { id: "fresh-doc", title: "Fresh Note", content: "Clean start at gen 2 + edit", lastModified: 6000 },
    });
    await engine.syncNow();
    expect(pushedBatches.some((b) => b.expectedGeneration === 2 && b.docIds.includes("fresh-doc"))).toBe(true);

    await engine.stop();
  });

  it("imports local category color at most ONCE for legacy unset rows and performs ZERO uploads on subsequent startups, while preserving explicit Jade and resolving conflicts without overwriting newer server color", async () => {
    const syncStore = createSyncStore(`${workspaceId}-colors`);
    const pushSpy = vi.fn();
    let serverCategories: Array<Record<string, unknown>> = [
      { id: "cat-legacy", name: "Gym", alias: "gym", revision: 1 }, // legacy unset (no color key)
      { id: "cat-jade", name: "Study", alias: "study", color: "Jade", revision: 1 }, // explicit Jade
    ];

    const transport: SyncTransport = {
      async bootstrap(): Promise<BootstrapResponse> {
        return {
          profile: { email: "a@example.test", timezone: "UTC", singleContent: "", revision: 1 },
          documents: [],
          documentOrder: [],
          supportsCategoryColors: true,
          goalCategories: serverCategories,
          goals: [],
          goalEntries: [],
          calendarBlocks: [],
          snapshots: [],
          completedTasks: [],
          revisions: { "goal_category:cat-legacy": 1, "goal_category:cat-jade": 1 },
          tombstones: {},
          latestSeq: 1,
          workspaceGeneration: 1,
          serverTime: new Date().toISOString(),
        };
      },
      async pullChanges(afterSeq): Promise<PullChangesResponse> {
        return {
          changes: [],
          nextSeq: afterSeq,
          hasMore: false,
          latestSeq: afterSeq,
          workspaceGeneration: 1,
          serverTime: new Date().toISOString(),
        };
      },
      async pushBatch(_deviceId, ops): Promise<PushBatchResponse> {
        pushSpy(ops);
        return {
          serverTime: new Date().toISOString(),
          latestSeq: 2,
          workspaceGeneration: 1,
          results: ops.map((op) => {
            if (op.entityId === "cat-conflict") {
              return {
                operationId: op.operationId,
                entityType: op.entityType,
                entityId: op.entityId,
                status: "conflict" as const,
                conflictKind: "edit_conflict" as const,
                remoteRevision: 3,
                remotePayload: { id: "cat-conflict", name: "Work", alias: "work", color: "Rose", revision: 3 },
              };
            }
            if (op.entityType === "goal_category" && op.entityId === "cat-legacy") {
              serverCategories = serverCategories.map((c) =>
                c.id === "cat-legacy" ? { ...c, color: op.payload.color, revision: 2 } : c,
              );
            }
            return {
              operationId: op.operationId,
              entityType: op.entityType,
              entityId: op.entityId,
              status: "applied" as const,
              revision: (op.baseRevision ?? 0) + 1,
            };
          }),
        };
      },
      subscribe: () => () => undefined,
    };

    // Pre-existing local device preference for legacy unset category AND stale local override for explicit Jade
    getDefaultStore().set(categoryColorsAtom, { "cat-legacy": "Iris", "cat-jade": "Ember" });

    const engine1 = new SyncEngine({ syncStore, transport, deviceId: "dev-1", workspaceId: `${workspaceId}-colors` });
    await engine1.start(ownerId, transport);
    // Allow queued microtask local-color import to flush
    await new Promise((r) => setTimeout(r, 300));
    await engine1.syncNow();

    // Only cat-legacy (unset on server) was imported once; cat-jade (explicit Jade on server) was NOT imported and cleared local Ember!
    expect(pushSpy).toHaveBeenCalledTimes(1);
    const firstBatchOps = pushSpy.mock.calls[0][0] as Array<{ entityId: string; payload: { color?: string } }>;
    expect(firstBatchOps.map((o) => o.entityId)).toEqual(["cat-legacy"]);
    expect(firstBatchOps[0].payload.color).toBe("Iris");

    const goalsAfterFirst = getDefaultStore().get(goalsAtom);
    expect(goalsAfterFirst.categories.find((c) => c.id === "cat-jade")?.color).toBe("Jade");
    expect(getDefaultStore().get(categoryColorsAtom)["cat-jade"]).toBeUndefined();
    await engine1.stop();

    // Second startup (fresh bootstrap simulation) -> ZERO repeated uploads!
    pushSpy.mockClear();
    const syncStore2 = createSyncStore(`${workspaceId}-colors-2`);
    const engine2 = new SyncEngine({ syncStore: syncStore2, transport, deviceId: "dev-1", workspaceId: `${workspaceId}-colors-2` });
    await engine2.start(ownerId, transport);
    await new Promise((r) => setTimeout(r, 300));
    await engine2.syncNow();
    expect(pushSpy).not.toHaveBeenCalled();

    // Revision conflict on goal_category -> canonical server Rose wins deterministically without re-uploading stale Ember
    await engine2.handleLocalChange({
      entityType: "goal_category",
      entityId: "cat-conflict",
      action: "upsert",
      payload: { id: "cat-conflict", name: "Work", alias: "work", color: "Ember" },
    });
    await engine2.syncNow();
    expect(getDefaultStore().get(goalsAtom).categories.find((c) => c.id === "cat-conflict")?.color).toBe("Rose");
    expect(getDefaultStore().get(categoryColorsAtom)["cat-conflict"]).toBe("Rose");
    expect(await syncStore2.getAllOperations()).toHaveLength(0);

    await engine2.stop();
  });
});
