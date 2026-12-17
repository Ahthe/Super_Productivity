import { getDefaultStore } from "jotai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activeDocumentIndexAtom, type Document, documentsAtom } from "../../utils/atoms/multi-document";
import { goalsAtom } from "../goals/model";
import { dateKey } from "../pages/navigation";
import { formatMemoryNote, type MewMemoryItem } from "./memory-utils";
import { classifyMewIntent, contextForMew } from "./mew-context";

describe("Mew intent-scoped progressive context slicing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("classifies voice/text utterances into clean progressive intents with safe coaching fallback", () => {
    expect(classifyMewIntent("open my calendar")).toBe("navigation");
    expect(classifyMewIntent("show dashboard")).toBe("navigation");
    expect(classifyMewIntent("add gym tomorrow 6 to 7 AM")).toBe("capture");
    expect(classifyMewIntent("remember I prefer morning workouts")).toBe("capture");
    expect(classifyMewIntent("mark walk done")).toBe("complete");
    expect(classifyMewIntent("what did I write about S3 lifecycle rules?")).toBe("notes");
    expect(classifyMewIntent("what should I focus on next today?")).toBe("coaching");
    expect(classifyMewIntent("hey I'm feeling lazy today and tomorrow and day after tomorrow")).toBe("coaching");
    expect(classifyMewIntent("review my day and tell me what I missed")).toBe("coaching");
    expect(classifyMewIntent("what do you remember about me?")).toBe("coaching");
    expect(classifyMewIntent("remember my exam is next Friday")).toBe("capture");
    expect(classifyMewIntent("forget that I wake up at 6 AM")).toBe("capture");
    // Empty interim captions on audio turns safely fall back to full coaching context
    expect(classifyMewIntent("")).toBe("coaching");
  });

  it("slices workspace payload, preserves memories, and computes daily review & multi-day missed patterns", () => {
    const ls = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => ls.get(k) ?? null,
      setItem: (k: string, v: string) => {
        ls.set(k, v);
      },
      removeItem: (k: string) => {
        ls.delete(k);
      },
    });
    const store = getDefaultStore();
    const todayDate = new Date();
    const today = dateKey(todayDate);
    const yesterdayDate = new Date(todayDate);
    yesterdayDate.setDate(todayDate.getDate() - 1);
    const yesterday = dateKey(yesterdayDate);
    const twoDaysAgoDate = new Date(todayDate);
    twoDaysAgoDate.setDate(todayDate.getDate() - 2);
    const twoDaysAgo = dateKey(twoDaysAgoDate);

    store.set(goalsAtom, {
      categories: [{ id: "c1", name: "Gym", alias: "gym" }],
      goals: [
        {
          id: "g1",
          categoryId: "c1",
          name: "Workouts",
          alias: "workouts",
          method: "Quantity",
          unit: "sessions",
          weekly: 4,
          archived: false,
        },
      ],
      entries: [],
    });
    const docs: Document[] = [
      {
        id: "d1",
        title: today,
        dateKey: today,
        content: "",
        tasks: [
          { id: "t1", title: "Morning run @6am - @7am #gym", checked: false, line: 0 },
          { id: "t2", title: "Read Quran", checked: false, line: 1 },
          { id: "t3", title: "Ship auth bugfix", checked: true, line: 2 },
        ] as never,
        scheduleDates: {},
        lastModified: Date.now(),
      },
      {
        id: "d2",
        title: yesterday,
        dateKey: yesterday,
        content: "",
        tasks: [{ id: "t4", title: "Read Quran", checked: false, line: 0 }] as never,
        scheduleDates: {},
        lastModified: Date.now() - 86400000,
      },
      {
        id: "d3",
        title: twoDaysAgo,
        dateKey: twoDaysAgo,
        content: "",
        tasks: [{ id: "t5", title: "Read Quran @7am - @7:30am", checked: false, line: 0 }] as never,
        scheduleDates: {},
        lastModified: Date.now() - 172800000,
      },
    ];
    store.set(documentsAtom, docs);
    store.set(activeDocumentIndexAtom, 0);

    const memories: MewMemoryItem[] = [
      { slot: 1, revision: "r1", note: formatMemoryNote("preferences", "Keep replies super short") },
      { slot: 4, revision: "r4", note: formatMemoryNote("routines", "Gym is usually 6 AM") },
      { slot: 7, revision: "r7", note: formatMemoryNote("projects", "Studying for AWS exam") },
    ];

    const nav = contextForMew(true, { queryText: "open my calendar", memories });
    expect(nav.intent).toBe("navigation");
    expect("sample" in nav).toBe(false);
    expect("memory" in nav).toBe(false);

    const cap = contextForMew(true, { queryText: "add gym tomorrow 6 to 7 AM", memories }) as Record<string, unknown>;
    expect(cap.intent).toBe("capture");
    expect("sample" in cap).toBe(false);
    expect(cap.goalAliases).toEqual(["workouts"]);
    expect((cap.memory as Record<string, string[]>).routines).toEqual(["Gym is usually 6 AM"]);
    expect((cap.memory as Record<string, string[]>).projects).toEqual(["Studying for AWS exam"]);

    const comp = contextForMew(true, { queryText: "mark morning run done", memories }) as Record<string, unknown>;
    expect(comp.intent).toBe("complete");
    expect(comp.openTasks).toContain("Morning run @6am - @7am #gym");
    expect((comp.memory as Record<string, string[]>).preferences).toEqual(["Keep replies super short"]);
    expect("goals" in comp).toBe(false);

    const coach = contextForMew(true, { queryText: "review my day, I'm feeling lazy", memories }) as Record<
      string,
      unknown
    >;
    expect(coach.intent).toBe("coaching");
    expect(coach.todayOpen).toBe(2);
    expect(coach.todayDone).toBe(1);
    expect(coach.todayDoneTasks).toEqual(["Ship auth bugfix"]);
    expect((coach.memory as Record<string, string[]>).projects).toEqual(["Studying for AWS exam"]);
    const patterns = coach.patterns as {
      repeatedMissed?: Array<{ task: string; daysMissed: number }>;
      consecutiveLowDays?: number;
      overdueTasks?: Array<{ date: string; task: string }>;
    };
    expect(patterns.repeatedMissed?.[0]).toEqual({ task: "Read Quran", daysMissed: 3 });
    expect(patterns.consecutiveLowDays).toBe(2);
    expect(patterns.overdueTasks?.length).toBe(2);
  });

  it("routes gym/calorie logging to coaching and opening gym tracker to navigation", () => {
    expect(classifyMewIntent("I ate around 1800 calories today and benched 185 pounds")).toBe("coaching");
    expect(classifyMewIntent("Open my gym and calories tracker")).toBe("navigation");
  });
});
