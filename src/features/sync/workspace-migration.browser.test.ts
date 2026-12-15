import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadWorkspace, saveStatusAtom, type Document } from "../../utils/atoms/multi-document";
import { storage as openCalendarDB } from "../calendar/storage";
import {
  HISTORICAL_ACTIVITY_KEY,
  preserveHistoricalActivityForPermanentDelete,
  readHistoricalActivity,
  writeHistoricalActivity,
} from "../goals/historical-activity";
import { openPages, readWorkspacePages } from "../pages/repository";
import { buildBackupData, checksum, preview, restore, validateBackup } from "./backup";
import { importWorkspaceToAccount, inspectWorkspaceSummary } from "./migration";
import { createSyncStore } from "./outbox";
import { guest, purgeAccountWorkspace, scoped, userScope } from "./scope";

function makeDoc(overrides: Partial<Document> & { id: string }): Document {
  return {
    content: "",
    lastModified: Date.now(),
    version: crypto.randomUUID(),
    ...overrides,
  };
}

async function seedWorkspacePages(workspaceId: string, active: Document[], trashed: Document[] = []): Promise<void> {
  const db = await openPages(workspaceId);
  try {
    const tx = db.transaction(["pages", "settings"], "readwrite");
    await tx.objectStore("pages").clear();
    await tx.objectStore("settings").clear();
    await Promise.all([
      ...trashed.map((doc) => tx.objectStore("pages").put(doc)),
      ...active.map((doc) => tx.objectStore("pages").put(doc)),
      tx.objectStore("settings").put(
        active.map((d) => d.id),
        "order",
      ),
      tx.done,
    ]);
  } finally {
    db.close();
  }
}

describe("Phase 6.5.1B & 6.5.1C — Complete workspace migration, backup validation, and trash isolation", () => {
  const createdAccountIds: string[] = [];
  const createdBackupIds: string[] = [];

  function allocAccount(): string {
    const id = `acct-${crypto.randomUUID()}`;
    createdAccountIds.push(id);
    return id;
  }

  beforeEach(async () => {
    localStorage.clear();
    const cal = await openCalendarDB(guest);
    try {
      await cal.clear("blocks");
    } finally {
      cal.close();
    }
    await loadWorkspace();
    getDefaultStore().set(saveStatusAtom, "saved");
  });

  afterEach(async () => {
    for (const userId of createdAccountIds.splice(0)) {
      await purgeAccountWorkspace(userId);
    }
    for (const copyId of createdBackupIds.splice(0)) {
      await new Promise<void>((resolve) => {
        const r1 = indexedDB.deleteDatabase(`super-productivity-${copyId}`);
        r1.onsuccess = r1.onerror = r1.onblocked = () => resolve();
      });
      await new Promise<void>((resolve) => {
        const r2 = indexedDB.deleteDatabase(`super-productivity-calendar-${copyId}`);
        r2.onsuccess = r2.onerror = r2.onblocked = () => resolve();
      });
    }
  });

  it("1. Guest import preserves both active and trashed pages, exact ordering, metadata, cloud ops, and guest workspace", async () => {
    const active1 = makeDoc({ id: "g-active-1", content: "Active First", dateKey: "2026-12-14", pinned: true });
    const active2 = makeDoc({ id: "g-active-2", content: "Active Second", title: "Scratch" });
    const trashed1 = makeDoc({
      id: "g-trashed-1",
      content: "Trashed page body",
      title: "United",
      pinned: false,
      trashedAt: 1765700001000,
      trashedDateKey: "2026-12-11",
    });

    await seedWorkspacePages(guest, [active2, active1], [trashed1]);

    const summary = await inspectWorkspaceSummary(guest);
    expect(summary.pages).toBe(2);
    expect(summary.trashedPages).toBe(1);
    expect(summary.hasMeaningfulData).toBe(true);

    const accountId = allocAccount();
    const res = await importWorkspaceToAccount({ userId: accountId, sourceScope: guest, reload: false });
    expect(res.imported).toBe(true);

    // Account workspace has exact active ordering and separate recoverable trash
    const targetScope = userScope(accountId);
    const { active, trashed } = await readWorkspacePages(targetScope);
    expect(active.map((d) => d.id)).toEqual(["g-active-2", "g-active-1"]);
    expect(trashed).toHaveLength(1);
    expect(trashed[0].id).toBe("g-trashed-1");
    expect(trashed[0].trashedAt).toBe(1765700001000);
    expect(trashed[0].trashedDateKey).toBe("2026-12-11");
    expect(trashed[0].content).toBe("Trashed page body");
    expect(active.some((d) => d.id === "g-trashed-1")).toBe(false);

    // Cloud outbox has queued upsert operations for active docs, trashed doc, and active order
    const store = createSyncStore(targetScope);
    try {
      const ops = await store.getAllOperations();
      const trashedOp = ops.find((o) => o.entityType === "document" && o.entityId === "g-trashed-1");
      expect(trashedOp).toBeDefined();
      expect(trashedOp?.action).toBe("upsert");
      expect(trashedOp?.payload.trashedAt).toBe(1765700001000);
      expect(trashedOp?.payload.trashedDateKey).toBe("2026-12-11");

      const orderOp = ops.find((o) => o.entityType === "document_order");
      expect(orderOp?.payload.orderedIds).toEqual(["g-active-2", "g-active-1"]);
    } finally {
      store.close();
    }

    // Original guest workspace remains completely intact
    const guestAfter = await readWorkspacePages(guest);
    expect(guestAfter.active.map((d) => d.id)).toEqual(["g-active-2", "g-active-1"]);
    expect(guestAfter.trashed.map((d) => d.id)).toEqual(["g-trashed-1"]);
  });

  it("2. Imports trashed daily page alongside a newly created active page for the exact same dateKey", async () => {
    const activeToday = makeDoc({ id: "today-new", content: "Fresh Dec 14", dateKey: "2026-12-14" });
    const trashedToday = makeDoc({
      id: "today-old-trashed",
      content: "Earlier Dec 14 draft",
      trashedAt: 1765700050000,
      trashedDateKey: "2026-12-14",
    });

    await seedWorkspacePages(guest, [activeToday], [trashedToday]);

    const accountId = allocAccount();
    const res = await importWorkspaceToAccount({ userId: accountId, sourceScope: guest, reload: false });
    expect(res.imported).toBe(true);

    const { active, trashed } = await readWorkspacePages(userScope(accountId));
    expect(active).toHaveLength(1);
    expect(active[0].id).toBe("today-new");
    expect(active[0].dateKey).toBe("2026-12-14");
    expect(trashed).toHaveLength(1);
    expect(trashed[0].id).toBe("today-old-trashed");
    expect(trashed[0].trashedDateKey).toBe("2026-12-14");
    expect(trashed[0].dateKey).toBeUndefined();
  });

  it("3. Imports trashed document with completed tasks, task IDs, and linked calendar references intact", async () => {
    const active = makeDoc({ id: "keep-a", content: "Main paper" });
    const trashedWithTasks = makeDoc({
      id: "trashed-tasks",
      content: "- [x] 10k run #gym @6am - @7am",
      trashedAt: 1765700099000,
      tasks: [{ id: "task-stable-1", from: 0, title: "10k run #gym @6am - @7am", checked: true, categoryId: "gym" }],
      completed: {
        "task-stable-1": { date: "2026-12-14", categoryId: "gym", title: "10k run" },
      },
      retainedBlocks: {
        "task-stable-1": { id: "blk-1", title: "10k run", date: "2026-12-14", start: 360, end: 420 },
      },
    });

    await seedWorkspacePages(guest, [active], [trashedWithTasks]);

    const cal = await openCalendarDB(guest);
    try {
      await cal.put("blocks", {
        id: "blk-1",
        taskId: "task-stable-1",
        docId: "trashed-tasks",
        title: "10k run",
        date: "2026-12-14",
        start: 360,
        end: 420,
        done: true,
      });
    } finally {
      cal.close();
    }

    const accountId = allocAccount();
    await importWorkspaceToAccount({ userId: accountId, sourceScope: guest, reload: false });

    const { trashed } = await readWorkspacePages(userScope(accountId));
    expect(trashed[0].tasks?.[0].id).toBe("task-stable-1");
    expect(trashed[0].completed?.["task-stable-1"]?.date).toBe("2026-12-14");
    expect(trashed[0].retainedBlocks?.["task-stable-1"]?.id).toBe("blk-1");

    const targetCal = await openCalendarDB(userScope(accountId));
    try {
      const blocks = await targetCal.getAll("blocks");
      expect(blocks.find((b) => b.id === "blk-1")?.taskId).toBe("task-stable-1");
    } finally {
      targetCal.close();
    }
  });

  it("4. Imports trashed document containing inline modules without losing module metadata", async () => {
    const active = makeDoc({ id: "active-mod", content: "Paper" });
    const trashedWithModules = makeDoc({
      id: "trashed-mod",
      content: "<!-- sp:module:mod-heat-1 -->",
      trashedAt: 1765700123000,
      modules: [{ id: "mod-heat-1", at: 0, kind: "heatmap", categoryId: "gym", pinned: true }],
    });

    await seedWorkspacePages(guest, [active], [trashedWithModules]);

    const accountId = allocAccount();
    await importWorkspaceToAccount({ userId: accountId, sourceScope: guest, reload: false });

    const { trashed } = await readWorkspacePages(userScope(accountId));
    expect(trashed[0].modules).toEqual([{ id: "mod-heat-1", at: 0, kind: "heatmap", categoryId: "gym", pinned: true }]);
  });

  it("5. Prevents silently overwriting an already initialized account workspace on re-import", async () => {
    const accountId = allocAccount();
    const targetScope = userScope(accountId);

    // Pre-populate account workspace as already initialized
    await seedWorkspacePages(targetScope, [makeDoc({ id: "cloud-existing", content: "Existing cloud note" })], []);

    // Populate guest workspace with different content
    await seedWorkspacePages(guest, [makeDoc({ id: "guest-new", content: "Guest note" })], []);

    // Attempting import without forceOverwrite must refuse cleanly
    const blocked = await importWorkspaceToAccount({ userId: accountId, sourceScope: guest, reload: false });
    expect(blocked.imported).toBe(false);
    expect(blocked.reason).toBe("already_initialized");

    const { active } = await readWorkspacePages(targetScope);
    expect(active.map((d) => d.id)).toEqual(["cloud-existing"]);
    expect(active[0].content).toBe("Existing cloud note");
  });

  it("6. Account A trash is strictly isolated from Account B", async () => {
    const acctA = allocAccount();
    const acctB = allocAccount();

    await seedWorkspacePages(
      userScope(acctA),
      [makeDoc({ id: "a-active", content: "Account A active" })],
      [makeDoc({ id: "a-secret-trash", content: "Account A private trash", trashedAt: 1765700200000 })],
    );

    await seedWorkspacePages(userScope(acctB), [makeDoc({ id: "b-active", content: "Account B active" })], []);

    const pagesA = await readWorkspacePages(userScope(acctA));
    const pagesB = await readWorkspacePages(userScope(acctB));

    expect(pagesA.trashed.map((d) => d.id)).toEqual(["a-secret-trash"]);
    expect(pagesB.trashed).toHaveLength(0);
    expect(pagesB.active.some((d) => d.id === "a-secret-trash")).toBe(false);
  });

  it("7. Backup export, preview, and restore preserve active pages, trashed pages, and historical activity, while rejecting malformed backups", async () => {
    const activeDoc = makeDoc({ id: "bk-active", content: "Backed up active", dateKey: "2026-12-14" });
    const trashedDoc = makeDoc({
      id: "bk-trashed",
      content: "Backed up trash",
      trashedAt: 1765700300000,
      trashedDateKey: "2026-12-10",
    });
    await seedWorkspacePages(guest, [activeDoc], [trashedDoc]);
    writeHistoricalActivity([{ id: "hist-task-1", date: "2026-12-09", categoryId: "gym" }], guest);
    await loadWorkspace();
    getDefaultStore().set(saveStatusAtom, "saved");

    const backup = await buildBackupData(guest);
    expect(backup.pages).toHaveLength(1);
    expect(backup.trashedPages).toHaveLength(1);
    expect(backup.fields[HISTORICAL_ACTIVITY_KEY]).toContain("hist-task-1");

    // Roundtrip preview(File) + checksum verification
    const filePayload = JSON.stringify({ data: backup, checksum: await checksum(backup) });
    const file = new File([filePayload], "backup.json", { type: "application/json" });
    const previewRes = await preview(file);
    expect(previewRes.trashedPages).toBe(1);

    // Restore into isolated copy workspace and compare exact stored data
    const restoredId = await restore(backup);
    createdBackupIds.push(restoredId);

    const restoredPages = await readWorkspacePages(restoredId);
    expect(restoredPages.active).toEqual(backup.pages);
    expect(restoredPages.active[0]).toMatchObject({
      id: activeDoc.id,
      content: activeDoc.content,
      dateKey: activeDoc.dateKey,
    });
    expect(restoredPages.trashed).toEqual(backup.trashedPages);
    expect(restoredPages.trashed[0]).toMatchObject({
      id: trashedDoc.id,
      content: trashedDoc.content,
      trashedAt: trashedDoc.trashedAt,
      trashedDateKey: trashedDoc.trashedDateKey,
    });
    expect(readHistoricalActivity(restoredId)).toEqual([{ id: "hist-task-1", date: "2026-12-09", categoryId: "gym" }]);

    // Malformed backup structures must throw cleanly before spreading/iterating
    expect(() => validateBackup(null)).toThrow("Invalid backup");
    expect(() => validateBackup({ format: "super-productivity", version: 1, pages: "bad", blocks: [], fields: {} })).toThrow(
      "Invalid backup",
    );
    expect(() =>
      validateBackup({
        ...backup,
        trashedPages: "not-an-array" as unknown as Document[],
      }),
    ).toThrow("Invalid backup");
    expect(() =>
      validateBackup({
        ...backup,
        trashedPages: [{ ...trashedDoc, dateKey: "2026-12-10" }],
      }),
    ).toThrow("Invalid backup");
    expect(() =>
      validateBackup({
        ...backup,
        fields: { ...backup.fields, [HISTORICAL_ACTIVITY_KEY]: JSON.stringify([{ bad: true }]) },
      }),
    ).toThrow("Invalid backup");
  });

  it("8. Repeated import with identical fingerprint produces zero duplicates, and modifying trash changes fingerprint", async () => {
    const active = makeDoc({ id: "idem-active", content: "Idempotent" });
    const trashed1 = makeDoc({ id: "idem-trash", content: "Trash v1", trashedAt: 1765700400000 });
    await seedWorkspacePages(guest, [active], [trashed1]);

    const sum1 = await inspectWorkspaceSummary(guest);
    const accountId = allocAccount();

    const first = await importWorkspaceToAccount({ userId: accountId, sourceScope: guest, reload: false });
    expect(first.imported).toBe(true);

    // Exact same guest state -> idempotent skip with reason "already_imported"
    const second = await importWorkspaceToAccount({ userId: accountId, sourceScope: guest, reload: false });
    expect(second.imported).toBe(false);
    expect(second.reason).toBe("already_imported");

    // Mutate only trashed pages -> fingerprint MUST change!
    const trashed2 = makeDoc({ id: "idem-trash-2", content: "Another trashed note", trashedAt: 1765700500000 });
    await seedWorkspacePages(guest, [active], [trashed1, trashed2]);

    const sum2 = await inspectWorkspaceSummary(guest);
    expect(sum2.trashedPages).toBe(2);
    expect(sum2.fingerprint).not.toBe(sum1.fingerprint);

    // Verify no duplicate records were created on target during the skipped import
    const store = createSyncStore(userScope(accountId));
    try {
      const ops = await store.getAllOperations();
      const docIds = ops.filter((o) => o.entityType === "document").map((o) => o.entityId);
      expect(new Set(docIds).size).toBe(docIds.length);
    } finally {
      store.close();
    }
  });

  it("9. Preserving historical activity on permanent deletion strips private note text and titles completely", () => {
    const privateDoc = makeDoc({
      id: "priv-doc",
      title: "Private Journal Title",
      content: "Highly confidential personal notes\n- [x] Secret therapy session #health",
      trashedAt: 1765700600000,
      completed: {
        "secret-task-1": {
          date: "2026-12-14",
          categoryId: "health",
          goalId: "goal-wellness",
          title: "Secret therapy session",
        },
      },
    });

    const added = preserveHistoricalActivityForPermanentDelete(privateDoc.completed);
    expect(added).toEqual([
      {
        id: "secret-task-1",
        date: "2026-12-14",
        categoryId: "health",
        goalId: "goal-wellness",
      },
    ]);

    const rawStored = localStorage.getItem(scoped(HISTORICAL_ACTIVITY_KEY, guest)) ?? "";
    expect(rawStored).toContain("secret-task-1");
    expect(rawStored).not.toContain("Secret therapy session");
    expect(rawStored).not.toContain("Private Journal Title");
    expect(rawStored).not.toContain("confidential");
  });
});
