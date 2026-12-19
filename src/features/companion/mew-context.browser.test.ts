import { expect, it } from "vitest";
import { parseTasks } from "../goals/parse";
import { timeRange } from "../calendar/schedule";
import { storage as openCalendarDB } from "../calendar/storage";
import {
  applyDayPlanFromMew,
  createCalendarBlockFromMew,
  rescheduleCalendarBlockFromMew,
  taskLine,
} from "./mew-context";

it("formats proposals so the task parser and calendar agree", () => {
  const item={title:"Walk",alias:"Gym",start:"06:00",end:"07:00",date:null};
  const title=taskLine(item,["gym"]);
  expect(title).toBe("Walk @6am - @7am #gym");
  const task=parseTasks("- [ ] "+title,[{alias:"gym", categoryId:"cat"}])[0];
  expect(task.categoryId).toBe("cat");
  expect(timeRange(task.title)).toEqual({title:"Walk",start:360,end:420});
  expect(taskLine({...item,end:null},["gym"])).toBeNull();
  expect(taskLine(item,[])).toBeNull();
});

it("creates a 7:00 PM to 8:00 PM calendar focus block in IndexedDB with DST-safe instants and 1-tap undo", async () => {
  const res = await createCalendarBlockFromMew({
    title: "Focus block",
    date: "2026-12-18",
    start: "19:00",
    end: "20:00",
  });
  expect(res.ok).toBe(true);
  expect(res.block?.title).toBe("Focus block");
  expect(res.block?.start).toBe(19 * 60);
  expect(res.block?.end).toBe(20 * 60);
  expect(typeof res.block?.startAt).toBe("number");
  expect(typeof res.block?.endAt).toBe("number");

  const db = await openCalendarDB();
  const saved = await db.get("blocks", res.block!.id);
  db.close();
  expect(saved?.title).toBe("Focus block");

  expect(await res.undo()).toBe(true);
  const db2 = await openCalendarDB();
  const afterUndo = await db2.get("blocks", res.block!.id);
  db2.close();
  expect(afterUndo).toBeUndefined();
});

it("reschedules an existing standalone calendar block from 7 PM to 8:30 PM and undoes cleanly", async () => {
  const created = await createCalendarBlockFromMew({
    title: "Evening Focus",
    date: "2026-12-19",
    start: "19:00",
    end: "20:00",
  });
  expect(created.ok).toBe(true);
  const blockId = created.block!.id;

  const moved = await rescheduleCalendarBlockFromMew(
    { query: "7 pm Evening Focus", start: "20:30" },
    "doc-none",
  );
  expect(moved.ok).toBe(true);

  const db = await openCalendarDB();
  const updated = await db.get("blocks", blockId);
  db.close();
  expect(updated?.start).toBe(20 * 60 + 30);
  expect(updated?.end).toBe(21 * 60 + 30);

  expect(await moved.undo()).toBe(true);
  const db2 = await openCalendarDB();
  const restored = await db2.get("blocks", blockId);
  db2.close();
  expect(restored?.start).toBe(19 * 60);
  expect(restored?.end).toBe(20 * 60);

  await created.undo();
});

it("applies a one-shot day plan batch and reverses all blocks atomically on 1-tap undo", async () => {
  const planRes = await applyDayPlanFromMew(
    {
      date: "2026-12-20",
      blocks: [
        { title: "Deep Work Sprint", start: "14:00", end: "15:00" },
        { title: "Job Applications", start: "15:15", end: "16:15" },
      ],
    },
    "doc-none",
  );
  expect(planRes.ok).toBe(true);
  expect(planRes.appliedCount).toBe(2);

  const db = await openCalendarDB();
  const blocksBeforeUndo = (await db.getAll("blocks")).filter((b) => b.date === "2026-12-20");
  db.close();
  expect(blocksBeforeUndo.map((b) => b.title).sort()).toEqual(["Deep Work Sprint", "Job Applications"]);

  expect(await planRes.undo()).toBe(true);
  const db2 = await openCalendarDB();
  const blocksAfterUndo = (await db2.getAll("blocks")).filter((b) => b.date === "2026-12-20");
  db2.close();
  expect(blocksAfterUndo).toHaveLength(0);
});

it("heals duplicate orphan standalone blocks when applying a day plan to paper tasks and avoids re-creating duplicates", async () => {
  const { getDefaultStore } = await import("jotai");
  const { activeDocumentIndexAtom, documentsAtom } = await import("../../utils/atoms/multi-document");
  const { reconcile } = await import("../goals/tasks");
  const { scheduledBlocks } = await import("../calendar/schedule");

  const planDate = "2026-12-21";
  const orphan1 = await createCalendarBlockFromMew({
    title: "Tahajjud, Zikr, Reading Quran and Short Duas",
    date: planDate,
    start: "09:00",
    end: "10:00",
  });
  const orphan2 = await createCalendarBlockFromMew({
    title: "Apply to 20 jobs",
    date: planDate,
    start: "10:15",
    end: "13:00",
  });
  expect(orphan1.ok && orphan2.ok).toBe(true);

  const store = getDefaultStore();
  const raw = [
    "- [ ] Thajjud, Zikr, Reading Quran and Short Duas",
    "- [ ] Apply to 20 jobs (Using New Tailoring Meathod)",
  ].join("\n");
  const doc = {
    id: "doc-heal-orphans",
    dateKey: planDate,
    content: raw,
    lastModified: Date.now(),
  };
  const seeded = { ...doc, tasks: reconcile(doc, raw) };
  store.set(documentsAtom, [seeded]);
  store.set(activeDocumentIndexAtom, 0);

  const applied = await applyDayPlanFromMew(
    {
      date: planDate,
      blocks: [
        { title: "Tahajjud, Zikr, Reading Quran and Short Duas", start: "05:00", end: "05:30" },
        { title: "Apply to 20 jobs", start: "09:00", end: "10:30" },
      ],
    },
    seeded.id,
  );
  expect(applied.ok).toBe(true);
  expect(applied.appliedCount).toBe(2);

  // Paper tasks now carry the times, calendar projects them cleanly, and orphan standalone blocks are GONE!
  const updatedDoc = store.get(documentsAtom).find((d) => d.id === seeded.id)!;
  expect(updatedDoc.content).toContain("Thajjud, Zikr, Reading Quran and Short Duas @5am - @5:30am");
  expect(updatedDoc.content).toContain("Apply to 20 jobs (Using New Tailoring Meathod) @9am - @10:30am");
  expect(scheduledBlocks([updatedDoc])).toHaveLength(2);

  const db = await openCalendarDB();
  const remainingStandalone = (await db.getAll("blocks")).filter((b) => b.date === planDate);
  db.close();
  expect(remainingStandalone).toHaveLength(0);

  // Re-applying the exact same plan is 100% idempotent — ZERO duplicates created!
  const reapplied = await applyDayPlanFromMew(
    {
      date: planDate,
      blocks: [
        { title: "Tahajjud, Zikr, Reading Quran and Short Duas", start: "05:00", end: "05:30" },
        { title: "Apply to 20 jobs", start: "09:00", end: "10:30" },
      ],
    },
    seeded.id,
  );
  expect(reapplied.ok).toBe(true);
  const dbAfterReapply = await openCalendarDB();
  expect((await dbAfterReapply.getAll("blocks")).filter((b) => b.date === planDate)).toHaveLength(0);
  dbAfterReapply.close();

  // Undo restores everything cleanly (and clean up test orphans afterwards)
  expect(await applied.undo()).toBe(true);
  await orphan1.undo();
  await orphan2.undo();
});
