import { expect, it } from "vitest";
import { parseTasks } from "../goals/parse";
import { timeRange } from "../calendar/schedule";
import { taskLine } from "./mew-context";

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
