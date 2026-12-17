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
