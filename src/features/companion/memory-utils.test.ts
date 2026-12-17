import { describe, expect, it } from "vitest";
import {
  formatMemoryNote,
  groupMemoriesByBucket,
  inferMemoryBucket,
  type MewMemoryItem,
  parseMemoryNote,
  planMemoryUpsert,
  rankMemoriesForPrompt,
} from "./memory-utils";

describe("Mew virtual memory folders", () => {
  it("infers and parses legacy untagged notes and tagged bucket notes cleanly", () => {
    expect(inferMemoryBucket("Keep replies super concise")).toBe("preferences");
    expect(inferMemoryBucket("Gym workouts weekdays 6 AM to 7 AM")).toBe("routines");
    expect(inferMemoryBucket("Studying for AWS exam this month")).toBe("projects");
    expect(inferMemoryBucket("Favorite color is forest green")).toBe("general");

    const parsed = parseMemoryNote({ slot: 4, revision: "r4", note: "[routines] Gym at 6 AM" });
    expect(parsed.bucket).toBe("routines");
    expect(parsed.text).toBe("Gym at 6 AM");
  });

  it("allocates dedicated folder slots, isolates updates per bucket, and deduplicates", () => {
    const existing: MewMemoryItem[] = [
      { slot: 1, revision: "r1", note: formatMemoryNote("preferences", "Keep voice replies concise and direct") },
      { slot: 4, revision: "r4", note: formatMemoryNote("routines", "Gym workouts in the morning at 6 AM") },
    ];

    // Exact duplicate (ignoring case & tag)
    expect(planMemoryUpsert(existing, "  gym workouts in the morning at 6 am ")).toEqual({ kind: "noop" });

    // Topic update stays inside `routines` slot 4
    const updatePlan = planMemoryUpsert(existing, "Gym workouts in the morning at 7 AM", "routines");
    expect(updatePlan.kind).toBe("update");
    if (updatePlan.kind === "update") {
      expect(updatePlan.existing.slot).toBe(4);
      expect(updatePlan.bucket).toBe("routines");
      expect(updatePlan.formatted).toBe("[routines] Gym workouts in the morning at 7 AM");
    }

    // New project allocates slot 7 (projects range 7..9)
    const projPlan = planMemoryUpsert(existing, "Studying for AWS certification this month");
    expect(projPlan).toEqual({
      kind: "insert",
      slot: 7,
      bucket: "projects",
      formatted: "[projects] Studying for AWS certification this month",
    });

    // Updating a routine never touches a preference even if words overlap
    const prefUpdate = planMemoryUpsert(existing, "Keep voice replies concise during morning routines", "preferences");
    expect(prefUpdate.kind).toBe("update");
    if (prefUpdate.kind === "update") {
      expect(prefUpdate.existing.slot).toBe(1);
    }
  });

  it("recycles the oldest slot in the target bucket when all 12 slots are full", () => {
    const full: MewMemoryItem[] = Array.from({ length: 12 }, (_, i) => ({
      slot: i + 1,
      revision: `r${i + 1}`,
      note: formatMemoryNote(
        i < 3 ? "preferences" : i < 6 ? "routines" : i < 9 ? "projects" : "general",
        `Item ${i + 1}`,
      ),
    }));
    const plan = planMemoryUpsert(full, "New routine after Fajr", "routines");
    expect(plan.kind).toBe("replace");
    if (plan.kind === "replace") {
      expect(plan.existing.slot).toBe(4);
    }
  });

  it("groups and filters memories by bucket for progressive disclosure", () => {
    const memories: MewMemoryItem[] = [
      { slot: 1, revision: "r1", note: "[preferences] Keep replies short" },
      { slot: 4, revision: "r4", note: "[routines] Gym workouts at 6 AM" },
      { slot: 5, revision: "r5", note: "[routines] Deep work blocks are 90 minutes" },
      { slot: 7, revision: "r7", note: "[projects] Building Super Productivity PWA" },
    ];
    const captureFolders = groupMemoriesByBucket(memories, "schedule my gym workout", ["preferences", "routines"]);
    expect(captureFolders.projects).toBeUndefined();
    expect(captureFolders.preferences).toEqual(["Keep replies short"]);
    expect(captureFolders.routines?.[0]).toBe("Gym workouts at 6 AM");

    const ranked = rankMemoriesForPrompt(memories, "schedule my gym workout");
    expect(ranked[0]).toBe("Gym workouts at 6 AM");
  });
});
