import { describe, expect, it } from "vitest";
import { type MewMemoryItem, planMemoryUpsert, rankMemoriesForPrompt } from "./memory-utils";

describe("Mew smart memory utilities", () => {
  it("deduplicates exact matches and updates overlapping topic memories in-place", () => {
    const existing: MewMemoryItem[] = [
      { slot: 1, revision: "r1", note: "Prefers gym workouts in the morning at 6 AM" },
      { slot: 2, revision: "r2", note: "Keep voice replies concise and direct" },
    ];

    expect(planMemoryUpsert(existing, "  prefers gym workouts in the morning at 6 AM ")).toEqual({
      kind: "noop",
    });

    const updatePlan = planMemoryUpsert(existing, "Gym workouts in the morning at 7 AM");
    expect(updatePlan.kind).toBe("update");
    if (updatePlan.kind === "update") {
      expect(updatePlan.existing.slot).toBe(1);
    }

    const insertPlan = planMemoryUpsert(existing, "Studying for AWS certification this month");
    expect(insertPlan).toEqual({ kind: "insert", slot: 3 });
  });

  it("recycles the oldest slot cleanly when all 12 memory slots are full", () => {
    const full: MewMemoryItem[] = Array.from({ length: 12 }, (_, i) => ({
      slot: i + 1,
      revision: `r${i + 1}`,
      note: `Unique memory item ${i + 1}`,
    }));
    const plan = planMemoryUpsert(full, "Completely new preference about deep work");
    expect(plan.kind).toBe("replace");
    if (plan.kind === "replace") {
      expect(plan.existing.slot).toBe(1);
    }
  });

  it("ranks memories most relevant to the current utterance first", () => {
    const memories: MewMemoryItem[] = [
      { slot: 1, revision: "r1", note: "Favorite coffee shop is Blue Bottle" },
      { slot: 2, revision: "r2", note: "Gym workouts happen at 6 AM on weekdays" },
      { slot: 3, revision: "r3", note: "Deep work blocks work best at 90 minutes" },
    ];
    const ranked = rankMemoriesForPrompt(memories, "schedule my gym workout tomorrow");
    expect(ranked[0]).toContain("Gym workouts");
    expect(ranked).toHaveLength(3);
  });
});
