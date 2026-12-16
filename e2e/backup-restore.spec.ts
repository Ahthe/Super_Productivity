import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { RuntimeGuard } from "./runtime-guard";

test.describe("Phase 7J — Non-destructive backup export and clean-profile restoration", () => {
  test("exports a full synthetic workspace and restores into a clean profile without duplicating records or activity", async ({
    browser,
  }) => {
    const guard = new RuntimeGuard();
    const sourceCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    guard.attachContext(sourceCtx);
    const sourcePage = await sourceCtx.newPage();

    const cleanCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    guard.attachContext(cleanCtx);
    const cleanPage = await cleanCtx.newPage();

    try {
      // 1. Seed a comprehensive synthetic workspace (categories, weekly+monthly goals, progress,
      //    snapshots, completed tasks, regular + daily + trashed pages, pinned inline module, calendar block)
      await sourcePage.addInitScript(() => {
        localStorage.setItem("sp:guest:started", "2026-12-01");
        localStorage.setItem(
          "sp:guest:goals",
          JSON.stringify({
            categories: [
              { id: "cat-gym", name: "Gym", alias: "gym" },
              { id: "cat-study", name: "Study", alias: "study" },
            ],
            goals: [
              {
                id: "goal-walk",
                categoryId: "cat-gym",
                name: "Walking",
                alias: "walking",
                method: "Quantity",
                unit: "steps",
                weekly: 35000,
                monthly: 140000,
                targetHistory: [
                  { id: "tv-w", goalId: "goal-walk", period: "weekly", amount: 35000, from: "2026-12-14" },
                  { id: "tv-m", goalId: "goal-walk", period: "monthly", amount: 140000, from: "2026-12-01" },
                ],
              },
              {
                id: "goal-read",
                categoryId: "cat-study",
                name: "Reading",
                alias: "reading",
                method: "Consistency",
                unit: "days",
                weekly: 5,
              },
            ],
            entries: [
              { id: "entry-1", goalId: "goal-walk", categoryId: "cat-gym", amount: 6500, date: "2026-12-15", createdAt: 1765800000000 },
              { id: "entry-2", goalId: "goal-read", categoryId: "cat-study", amount: 1, date: "2026-12-15", createdAt: 1765800001000 },
            ],
          }),
        );
        localStorage.setItem(
          "ephe:snapshots",
          JSON.stringify([
            {
              id: "snap-1",
              content: "Snapshot baseline content",
              timestamp: "2026-12-15T10:00:00.000Z",
              characterCount: 25,
            },
          ]),
        );
        localStorage.setItem(
          "ephe:completed-tasks",
          JSON.stringify([
            {
              id: "task-done-1",
              taskIdentifier: "task-done-1",
              originalLine: "- [x] Morning walk #walking",
              content: "Morning walk #walking",
              completedAt: "2026-12-15T08:00:00.000Z",
            },
          ]),
        );
      });

      await sourcePage.goto("/");
      await sourcePage.locator(".cm-content").waitFor();

      // Seed active daily + regular pages, trashed page, pinned module, completed task metadata, and calendar block
      await sourcePage.evaluate(async () => {
        const open = (name: string) =>
          new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open(name);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });

        const pagesDb = await open("super-productivity-guest");
        const ptx = pagesDb.transaction(["pages", "settings"], "readwrite");
        ptx.objectStore("pages").clear();

        const dailyDoc = {
          id: "doc-daily-1",
          dateKey: "2026-12-15",
          content: "#gym\n  #walking\n    - [x] Morning walk @6am - @7am\n    - [ ] Evening stretch",
          lastModified: 1765800100000,
          version: "v-daily-1",
          tasks: [
            { id: "task-done-1", title: "Morning walk @6am - @7am", checked: true, from: 19, categoryId: "cat-gym", goalId: "goal-walk" },
            { id: "task-open-2", title: "Evening stretch", checked: false, from: 54, categoryId: "cat-gym", goalId: "goal-walk" },
          ],
          completed: {
            "task-done-1": { date: "2026-12-15", categoryId: "cat-gym", goalId: "goal-walk", title: "Morning walk @6am - @7am" },
          },
          modules: [{ id: "mod-pin-1", kind: "heatmap", pinned: true, at: 0, categoryId: "cat-gym" }],
        };
        const regDoc1 = {
          id: "doc-reg-1",
          title: "Project Plan",
          pinned: true,
          content: "- [ ] Ship Phase 7 release",
          lastModified: 1765800200000,
          version: "v-reg-1",
          tasks: [{ id: "task-reg-1", title: "Ship Phase 7 release", checked: false, from: 0 }],
        };
        const regDoc2 = {
          id: "doc-reg-2",
          title: "Reading Notes",
          content: "Notes from chapter 4",
          lastModified: 1765800300000,
          version: "v-reg-2",
        };
        const trashedDoc = {
          id: "doc-trashed-1",
          title: "Old Scratchpad",
          trashedAt: 1765800400000,
          content: "Recoverable trashed content",
          lastModified: 1765800400000,
          version: "v-trashed-1",
        };
        ptx.objectStore("pages").put(dailyDoc);
        ptx.objectStore("pages").put(regDoc1);
        ptx.objectStore("pages").put(regDoc2);
        ptx.objectStore("pages").put(trashedDoc);
        ptx.objectStore("settings").put(["doc-daily-1", "doc-reg-1", "doc-reg-2"], "order");
        await new Promise<void>((res, rej) => {
          ptx.oncomplete = () => res();
          ptx.onerror = () => rej(ptx.error);
        });
        pagesDb.close();

        const calDb = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open("super-productivity-calendar-guest", 1);
          req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains("blocks")) {
              req.result.createObjectStore("blocks", { keyPath: "id" });
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const ctxTx = calDb.transaction("blocks", "readwrite");
        ctxTx.objectStore("blocks").put({
          id: "blk-manual-1",
          title: "Deep work block",
          date: "2026-12-15",
          start: 540,
          end: 630,
          zone: "UTC",
        });
        await new Promise<void>((res, rej) => {
          ctxTx.oncomplete = () => res();
          ctxTx.onerror = () => rej(ctxTx.error);
        });
        calDb.close();
      });

      await sourcePage.reload();
      await sourcePage.locator(".cm-content").waitFor();

      // 2. Export backup via System -> Account & sync -> Export backup
      await sourcePage.getByRole("button", { name: "System", exact: true }).click();
      await sourcePage.getByText("Account & sync", { exact: true }).click();
      const [download] = await Promise.all([
        sourcePage.waitForEvent("download"),
        sourcePage.getByRole("button", { name: "Export backup" }).click(),
      ]);
      const backupPath = await download.path();
      expect(backupPath).not.toBeNull();
      const exportedRaw = fs.readFileSync(backupPath!, "utf8");
      const exported = JSON.parse(exportedRaw) as {
        checksum: string;
        data: { pages: Array<{ id: string }>; trashedPages: Array<{ id: string }>; blocks: Array<{ id: string }> };
      };
      expect(exported.data.pages).toHaveLength(3);
      expect(exported.data.trashedPages).toHaveLength(1);
      expect(exported.data.blocks).toHaveLength(1);

      // 3. Restore into a completely clean isolated browser profile
      await cleanPage.goto("/");
      await cleanPage.locator(".cm-content").waitFor();
      await cleanPage.getByRole("button", { name: "System", exact: true }).click();
      await cleanPage.getByText("Account & sync", { exact: true }).click();
      await cleanPage.locator('input[type="file"]').setInputFiles(backupPath!);
      await expect(cleanPage.getByText(/3 pages · 1 deleted page · 2 goals · 2 blocks · 1 snapshot/)).toBeVisible();

      await Promise.all([
        cleanPage.waitForEvent("load"),
        cleanPage.getByRole("button", { name: "Restore as copy" }).click(),
      ]);
      await cleanPage.locator(".cm-content").waitFor();

      // 4. Compare restored workspace state against original: exact parity, zero duplicates!
      const restoredSummary = await cleanPage.evaluate(async () => {
        const scope = localStorage.getItem("sp:workspace") || "guest";
        const scopedKey = (k: string) => (scope === "guest" ? k : `sp:${scope}:${k}`);
        const goals = JSON.parse(localStorage.getItem(scopedKey("sp:guest:goals")) ?? "{}");
        const snaps = JSON.parse(localStorage.getItem(scopedKey("ephe:snapshots")) ?? "[]");
        const done = JSON.parse(localStorage.getItem(scopedKey("ephe:completed-tasks")) ?? "[]");

        const open = (name: string) =>
          new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open(name);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
        const pagesDb = await open(`super-productivity-${scope}`);
        const allPages = await new Promise<Array<{ id: string; trashedAt?: number; completed?: Record<string, unknown>; modules?: unknown[] }>>((res) => {
          const r = pagesDb.transaction("pages").objectStore("pages").getAll();
          r.onsuccess = () => res(r.result);
        });
        pagesDb.close();

        const calDb = await open(`super-productivity-calendar-${scope}`);
        const blocks = await new Promise<Array<{ id: string }>>((res) => {
          const r = calDb.transaction("blocks").objectStore("blocks").getAll();
          r.onsuccess = () => res(r.result);
        });
        calDb.close();

        const active = allPages.filter((p) => typeof p.trashedAt !== "number");
        const trashed = allPages.filter((p) => typeof p.trashedAt === "number");
        const daily = active.find((p) => p.id === "doc-daily-1");
        return {
          scope,
          activeCount: active.length,
          trashedCount: trashed.length,
          blockCount: blocks.length,
          categoryCount: goals.categories?.length ?? 0,
          goalCount: goals.goals?.length ?? 0,
          entryCount: goals.entries?.length ?? 0,
          snapshotCount: snaps.length,
          completedTaskCount: done.length,
          dailyCompletedCount: Object.keys(daily?.completed ?? {}).length,
          dailyModuleCount: daily?.modules?.length ?? 0,
        };
      });

      expect(restoredSummary.scope).not.toBe("guest");
      expect(restoredSummary.activeCount).toBe(3);
      expect(restoredSummary.trashedCount).toBe(1);
      expect(restoredSummary.blockCount).toBe(1);
      expect(restoredSummary.categoryCount).toBe(2);
      expect(restoredSummary.goalCount).toBe(2);
      expect(restoredSummary.entryCount).toBe(2);
      expect(restoredSummary.snapshotCount).toBe(1);
      expect(restoredSummary.completedTaskCount).toBe(1);
      expect(restoredSummary.dailyCompletedCount).toBe(1);
      expect(restoredSummary.dailyModuleCount).toBe(1);

      // Verify Dashboard renders restored streak & goal totals cleanly with zero duplication
      await cleanPage.getByRole("button", { name: "System", exact: true }).click();
      await cleanPage.getByRole("button", { name: "Dashboard" }).click();
      await expect(cleanPage.getByRole("button", { name: /Gym/ })).toBeVisible();
      await expect(cleanPage.getByRole("button", { name: /Study/ })).toBeVisible();
      await cleanPage.getByRole("button", { name: /Gym/ }).click();
      await expect(cleanPage.getByRole("button", { name: "Open Walking" })).toContainText("6,500 / 35,000");
      await expect(cleanPage.getByRole("button", { name: "Open Walking" })).toContainText("6,500 / 140,000");

      guard.assertClean("backup-restore.spec.ts");
    } finally {
      await sourceCtx.close();
      await cleanCtx.close();
    }
  });
});
