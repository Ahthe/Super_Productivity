import { expect, test } from "vitest";
import { parseTasks } from "./parse";
import { progress, suggest, type Goal } from "./model";
const tags = [
  { alias: "gym", categoryId: "c" },
  { alias: "walking", categoryId: "c", goalId: "g" },
  { alias: "study", categoryId: "other", goalId: "s" },
];
test("nested tags stop at siblings and handle mixed case, tabs and explicit overrides", () => {
  const t = parseTasks("#GYM\n\t#walking\n\n\t\t- [ ] One\n\t- [x] Two\n- [ ] Three\n- [ ] Four #walking", tags);
  expect(t.map((row) => [row.categoryId, row.goalId])).toEqual([
    ["c", "g"],
    ["c", undefined],
    [undefined, undefined],
    ["c", "g"],
  ]);
  expect(t[1].checked).toBe(true);
});
test("code, literal headings, alias conflicts and escaped tags do not credit a goal", () => {
  const tasks = parseTasks(
    "~~~md\n#walking\n  - [x] example\n~~~\n    - [ ] code\n#gym\n  #study\n    - [ ] Conflict\n# Notes\n  - [ ] Real\n\\#gym\n  - [ ] Literal",
    tags,
  );
  expect(tasks.map((t) => t.title)).toEqual(["Conflict", "Real", "Literal"]);
  expect(tasks.every((t) => !t.goalId && !t.categoryId)).toBe(true);
});
test("activity totals and unique days use calendar windows", () => {
  const goal: Goal = { id: "g", name: "Walk", alias: "walking", categoryId: "c", method: "Consistency", unit: "days" };
  const data = {
    categories: [],
    goals: [goal],
    entries: ["2026-12-13", "2026-12-14", "2026-12-14"].map((date, i) => ({
      date,
      amount: 3,
      id: String(i),
      goalId: "g",
    })),
  };
  const now = new Date(2026, 11, 14);
  expect(progress(goal, data, [], "weekly", now)).toBe(1);
  expect(progress(goal, data, [], "monthly", now)).toBe(2);
  expect(progress({ ...goal, method: "Quantity" }, data, [], "weekly", now)).toBe(6);
  expect(progress({ ...goal, method: "Quantity" }, data, [], "monthly", now)).toBe(9);
  expect(suggest("Walk 5,000 steps", "steps")).toBe(5000);
  expect(suggest("Read 1.5 hours", "minutes")).toBe(90);
});
