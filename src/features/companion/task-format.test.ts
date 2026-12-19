import { describe, expect, it } from "vitest";
import type { Goals } from "../goals/model";
import { tags } from "../goals/model";
import { parseTasks } from "../goals/parse";
import {
  insertStructuredTasks,
  minimalTextChange,
  pruneEmptyCreatedHeaders,
  splitTaskLineAlias,
} from "./task-format";

const GOALS: Goals = {
  categories: [
    { id: "c-deen", name: "Deen", alias: "deen" },
    { id: "c-career", name: "Career", alias: "career" },
    { id: "c-gym", name: "Gym", alias: "gym" },
    { id: "c-growth", name: "Growth", alias: "growth" },
  ],
  goals: [
    {
      id: "g-steps",
      categoryId: "c-gym",
      name: "Walking",
      alias: "walking",
      method: "Quantity",
      unit: "steps",
      weekly: 49000,
    },
  ],
  entries: [],
};

describe("Mew hierarchical task formatter", () => {
  it("groups multi-category tasks cleanly under #category sections instead of inline tags", () => {
    const rawLines = [
      "Dhikr #deen",
      "Reading Quran #deen",
      "Apply to at least 20 jobs #career",
      "5 outreach #career",
      "7000 steps #gym",
      "Study AI engineering roadmap from GitHub #growth",
      "Practice LeetCode DSA #career",
    ];
    const items = rawLines.map((l) => splitTaskLineAlias(l, GOALS));
    const res = insertStructuredTasks("", items, GOALS);

    expect(res.content).toBe(
      [
        "#deen",
        "  - [ ] Dhikr",
        "  - [ ] Reading Quran",
        "",
        "#career",
        "  - [ ] Apply to at least 20 jobs",
        "  - [ ] 5 outreach",
        "  - [ ] Practice LeetCode DSA",
        "",
        "#gym",
        "  - [ ] 7000 steps",
        "",
        "#growth",
        "  - [ ] Study AI engineering roadmap from GitHub",
      ].join("\n"),
    );

    const parsed = parseTasks(res.content, tags(GOALS));
    expect(parsed).toHaveLength(7);
    expect(parsed.filter((t) => t.categoryId === "c-deen")).toHaveLength(2);
    expect(parsed.filter((t) => t.categoryId === "c-career")).toHaveLength(3);
    expect(parsed.filter((t) => t.categoryId === "c-gym")).toHaveLength(1);
    expect(parsed.filter((t) => t.categoryId === "c-growth")).toHaveLength(1);
  });

  it("reuses existing #category sections on the page and matches indentation", () => {
    const existing = [
      "#career",
      "  - [ ] Applying to 10 JOBS @6:30pm - @9:30pm",
      "  - [ ] This is a test written by me",
      "",
      "#deen",
      "  - [ ] Dikr @6am - @7am",
    ].join("\n");

    const res = insertStructuredTasks(
      existing,
      [
        { body: "Practice LeetCode DSA", alias: "career" },
        { body: "Reading Quran", alias: "deen" },
        { body: "7000 steps", alias: "gym" },
      ],
      GOALS,
    );

    expect(res.content).toBe(
      [
        "#career",
        "  - [ ] Applying to 10 JOBS @6:30pm - @9:30pm",
        "  - [ ] This is a test written by me",
        "  - [ ] Practice LeetCode DSA",
        "",
        "#deen",
        "  - [ ] Dikr @6am - @7am",
        "  - [ ] Reading Quran",
        "",
        "#gym",
        "  - [ ] 7000 steps",
      ].join("\n"),
    );
    expect(res.createdHeaders).toEqual(["#gym"]);

    // Pruning empty created headers removes #gym when its task is undone, while leaving existing #career/#deen intact
    const withoutGymTask = res.content.replace("\n  - [ ] 7000 steps", "");
    expect(pruneEmptyCreatedHeaders(withoutGymTask, res.createdHeaders)).not.toContain("#gym");
    // If another task was added under #gym, #gym MUST survive pruning!
    const withUserGymTask = `${res.content}\n  - [ ] Bench Press`;
    expect(pruneEmptyCreatedHeaders(withUserGymTask.replace("\n  - [ ] 7000 steps", ""), res.createdHeaders)).toContain(
      "#gym",
    );
  });

  it("nests #goal aliases cleanly under their parent #category and separates uncategorized tasks", () => {
    const res = insertStructuredTasks(
      "",
      [
        { body: "Evening walk @7pm - @8pm", alias: "walking" },
        { body: "Call dentist", alias: null },
      ],
      GOALS,
    );

    expect(res.content).toBe(["#gym", "  #walking", "    - [ ] Evening walk @7pm - @8pm", "", "- [ ] Call dentist"].join("\n"));

    const parsed = parseTasks(res.content, tags(GOALS));
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ categoryId: "c-gym", goalId: "g-steps" });
    expect(parsed[1]?.categoryId).toBeUndefined();
    expect(parsed[1]?.goalId).toBeUndefined();
  });

  it("computes minimal CodeMirror replacement spans cleanly", () => {
    expect(minimalTextChange("hello", "hello")).toBeNull();
    const prev = "#career\n  - [ ] A\n\n#deen\n  - [ ] B";
    const next = "#career\n  - [ ] A\n  - [ ] C\n\n#deen\n  - [ ] B";
    const diff = minimalTextChange(prev, next);
    expect(diff).not.toBeNull();
    expect(diff?.from).toBe(diff?.to);
    expect(prev.slice(0, diff!.from) + diff!.insert + prev.slice(diff!.to)).toBe(next);
  });
});
