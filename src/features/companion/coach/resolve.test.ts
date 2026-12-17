import { expect, it } from "vitest";
import { choices, pick, completionQuery, clarify } from "./resolve";
import type { Document } from "../../../utils/atoms/multi-document";
const today = "2026-12-17";
const doc = {
  id: "a",
  content: "",
  dateKey: today,
  tasks: ["Walk with Mom", "Walk to the library", "Evening walk", "Sidewalk", "Walk yesterday"].map((title, i) => ({
    id: String(i),
    from: i,
    title,
    checked: i === 4,
  })),
} as Document;
it("asks for a choice even if the model guessed a specific walk", () => {
  const q = completionQuery("Mew, mark walking as done.", "Walk with Mom");
  const candidates = choices(
    [doc, { ...doc, id: "b", trashedAt: 1 }, { ...doc, id: "c", dateKey: "2026-12-16" }],
    "a",
    today,
    q,
  );
  expect(candidates).toHaveLength(3);
  expect(clarify(candidates)).toContain("3. Evening walk");
  expect(pick(candidates, "the second one")?.id).toBe("1");
  expect(pick(candidates, "evening walk")?.id).toBe("2");
  expect(pick(candidates, "walk")).toBeUndefined();
  expect(pick(candidates, "4")).toBeUndefined();
});
it("requires an ordinal when both pages have identical labels", () => {
  const options = choices([doc, { ...doc, id: "b" }], "a", today, "Walk with Mom");
  expect(pick(options, "Walk with Mom")).toBeUndefined();
  expect(pick(options, "two")?.page).toBe("b");
});

it("falls back to recent overdue dated pages (last 7 days) and matches common word inflections", () => {
  const yesterdayDoc = {
    id: "y1",
    content: "- [ ] Submit AWS application",
    dateKey: "2026-12-16",
    tasks: [{ id: "t-aws", from: 0, title: "Submit AWS application", checked: false }],
  } as Document;
  const staleDoc = {
    id: "old1",
    content: "- [ ] Submit AWS application",
    dateKey: "2026-12-01",
    tasks: [{ id: "t-old", from: 0, title: "Submit AWS application", checked: false }],
  } as Document;

  const hits = choices([doc, yesterdayDoc, staleDoc], "a", today, "AWS applications");
  expect(hits).toHaveLength(1);
  expect(hits[0]?.id).toBe("t-aws");
  expect(hits[0]?.label).toContain("2026-12-16");
});
