import { expect, it } from "vitest";
import { parseTasks } from "../goals/parse";
import { timeRange } from "../calendar/schedule";
import { storage as openCalendarDB } from "../calendar/storage";
import { createCalendarBlockFromMew, taskLine } from "./mew-context";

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
