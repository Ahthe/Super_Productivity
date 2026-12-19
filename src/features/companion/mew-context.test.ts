import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeDocumentIndexAtom, type Document, documentsAtom } from "../../utils/atoms/multi-document";
import { goalsAtom } from "../goals/model";
import { reconcile } from "../goals/tasks";
import { dateKey } from "../pages/navigation";
import { formatMemoryNote, type MewMemoryItem } from "./memory-utils";
import {
  addProposalsWithUndo,
  buildMewContextSpark,
  classifyMewIntent,
  completeTaskInWorkspace,
  contextForMew,
  controlFocusFromMew,
  createPageFromMew,
  logGoalProgressFromMew,
  rescheduleTaskFromMew,
  rolloverTasksFromMew,
  saveReflectionFromMew,
  startFocusFromMew,
} from "./mew-context";
import { DEFAULT_PRAYER_PREFS, prayerPrefsAtom } from "./prayer-times";
import { getFocusController } from "../focus/timer-engine";

describe("Mew intent-scoped progressive context slicing", () => {
  beforeEach(() => {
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
  });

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

  it("reverses only the exact added task by permanent ID on Undo without deleting subsequent work or pages", () => {
    const store = getDefaultStore();
    const today = "2026-12-17";
    const tomorrow = "2026-12-18";
    const todayDoc: Document = {
      id: "doc-today",
      dateKey: today,
      content: "- [ ] Existing today task",
      lastModified: Date.now(),
    };
    store.set(documentsAtom, [todayDoc]);
    store.set(activeDocumentIndexAtom, 0);

    // 1. Add "Walk" tomorrow (creates tomorrow's page)
    const first = addProposalsWithUndo([{ line: "Walk", date: tomorrow }], todayDoc.id, () => true);
    expect(first.ok).toBe(true);

    // 2. Add "Second" tomorrow (appends to tomorrow's newly-created page)
    const second = addProposalsWithUndo([{ line: "Second", date: tomorrow }], todayDoc.id, () => true);
    expect(second.ok).toBe(true);

    const beforeUndo = store.get(documentsAtom).find((d) => d.dateKey === tomorrow);
    expect(beforeUndo?.content).toBe("- [ ] Walk\n- [ ] Second");
    const secondTaskId = beforeUndo?.tasks?.find((t) => t.title === "Second")?.id;
    expect(secondTaskId).toBeTruthy();

    // 3. Undo ONLY the first addition — tomorrow's page and "Second" (with its permanent ID) MUST survive!
    expect(first.undo()).toBe(true);
    const afterFirstUndo = store.get(documentsAtom).find((d) => d.dateKey === tomorrow);
    expect(afterFirstUndo).toBeDefined();
    expect(afterFirstUndo?.content).toBe("- [ ] Second");
    expect(afterFirstUndo?.tasks).toHaveLength(1);
    expect(afterFirstUndo?.tasks?.[0]?.id).toBe(secondTaskId);

    // Re-invoking undo is idempotent and does not touch surviving tasks
    expect(first.undo()).toBe(false);
    expect(store.get(documentsAtom).find((d) => d.dateKey === tomorrow)?.content).toBe("- [ ] Second");

    // 4. Adding a single task to a brand-new date and undoing when nothing else was added cleanly removes the empty page
    const dayAfter = "2026-12-19";
    const solo = addProposalsWithUndo([{ line: "Only task", date: dayAfter }], todayDoc.id, () => true);
    expect(solo.ok).toBe(true);
    expect(store.get(documentsAtom).some((d) => d.dateKey === dayAfter)).toBe(true);
    expect(solo.undo()).toBe(true);
    expect(store.get(documentsAtom).some((d) => d.dateKey === dayAfter)).toBe(false);
  });

  it("reverses only the completed task checkbox by permanent ID without erasing later edits", () => {
    const store = getDefaultStore();
    const today = dateKey(new Date());
    const todayDoc: Document = {
      id: "doc-complete-today",
      dateKey: today,
      content: "- [ ] Morning walk\n- [ ] Call dentist",
      tasks: [
        { id: "task-walk", title: "Morning walk", from: 0, done: false, tags: [] } as never,
        { id: "task-dentist", title: "Call dentist", from: 19, done: false, tags: [] } as never,
      ],
      lastModified: Date.now(),
    };
    const otherDoc: Document = {
      id: "doc-notes",
      title: "Notes",
      content: "Scratchpad",
      lastModified: Date.now(),
    };
    store.set(documentsAtom, [otherDoc, todayDoc]);
    store.set(activeDocumentIndexAtom, 0);

    const res = completeTaskInWorkspace("morning walk");
    expect(res.ok).toBe(true);
    expect(store.get(documentsAtom).find((d) => d.id === todayDoc.id)?.content).toBe(
      "- [x] Morning walk\n- [ ] Call dentist",
    );

    // Simulate another edit/device adding a new task to today's page AFTER the completion
    store.set(documentsAtom, (latest) =>
      latest.map((d) =>
        d.id === todayDoc.id
          ? {
              ...d,
              content: `${d.content}\n- [ ] Read 10 pages`,
              tasks: [
                ...(d.tasks ?? []),
                { id: "task-read", title: "Read 10 pages", from: d.content.length + 1, done: false, tags: [] } as never,
              ],
            }
          : d,
      ),
    );

    // Undo the completion — ONLY "Morning walk" flips back to [ ], and "Read 10 pages" survives intact!
    expect(res.undo()).toBe(true);
    const updated = store.get(documentsAtom).find((d) => d.id === todayDoc.id);
    expect(updated?.content).toBe("- [ ] Morning walk\n- [ ] Call dentist\n- [ ] Read 10 pages");
    expect(updated?.tasks?.some((t) => t.id === "task-read")).toBe(true);
  });

  it("starts focus timers safely without clobbering active sessions and undoes only its own session", () => {
    const controller = getFocusController();
    controller.cancel();

    const started = startFocusFromMew(15, "Software applications");
    expect(started.ok).toBe(true);
    expect(started.minutes).toBe(15);
    expect(controller.getSnapshot().session?.status).toBe("running");
    expect(controller.getSnapshot().session?.taskTitle).toBe("Software applications");

    // Second start while already running must NOT overwrite the active session
    const blocked = startFocusFromMew(45, "Other task");
    expect(blocked.ok).toBe(false);
    expect(blocked.alreadyRunning).toBe(true);
    expect(controller.getSnapshot().session?.plannedMinutes).toBe(15);

    // 1-tap Undo cancels the started session cleanly
    expect(started.undo()).toBe(true);
    expect(controller.getSnapshot().session).toBeNull();
    // Re-undo is idempotent
    expect(started.undo()).toBe(false);
  });

  it("logs numeric goal progress unambiguously with surgical 1-tap undo and rejects invalid/ambiguous targets", () => {
    const store = getDefaultStore();
    store.set(goalsAtom, {
      categories: [{ id: "c1", name: "Gym", alias: "gym" }],
      goals: [
        {
          id: "g-walk",
          categoryId: "c1",
          name: "Walking",
          alias: "walking",
          method: "Quantity",
          unit: "steps",
          weekly: 35000,
        },
        {
          id: "g-quran",
          categoryId: "c1",
          name: "Read Quran",
          alias: "quran",
          method: "Quantity",
          unit: "pages",
          weekly: 30,
        },
        {
          id: "g-old",
          categoryId: "c1",
          name: "Archived Goal",
          alias: "archived",
          method: "Quantity",
          unit: "pts",
          archived: true,
        },
      ],
      entries: [],
    });

    // Logs cleanly by alias (with or without #)
    const logged = logGoalProgressFromMew("#walking", 6500, "2026-12-17");
    expect(logged.ok).toBe(true);
    expect(logged.goalName).toBe("Walking");
    expect(logged.unit).toBe("steps");
    expect(store.get(goalsAtom).entries).toHaveLength(1);

    // Subsequent entry survives undo of the first entry!
    const second = logGoalProgressFromMew("Read Quran", 5, "2026-12-17");
    expect(second.ok).toBe(true);
    expect(store.get(goalsAtom).entries).toHaveLength(2);

    expect(logged.undo()).toBe(true);
    expect(store.get(goalsAtom).entries).toHaveLength(1);
    expect(store.get(goalsAtom).entries[0]?.goalId).toBe("g-quran");

    // Rejects archived, unknown, and non-positive amounts cleanly
    expect(logGoalProgressFromMew("archived", 10).ok).toBe(false);
    expect(logGoalProgressFromMew("nonexistent", 10).ok).toBe(false);
    expect(logGoalProgressFromMew("walking", 0).ok).toBe(false);
  });

  it("formats aliased tasks into #category sections, routes timed tasks on undated pages to today, and supports focus control & page creation", () => {
    const store = getDefaultStore();
    store.set(goalsAtom, {
      categories: [
        { id: "c-career", name: "Career", alias: "career" },
        { id: "c-deen", name: "Deen", alias: "deen" },
      ],
      goals: [],
      entries: [],
    });
    const undatedDoc: Document = {
      id: "doc-scratch",
      title: "Scratchpad",
      content: "#career\n  - [ ] Existing job app",
      lastModified: Date.now(),
    };
    store.set(documentsAtom, [undatedDoc]);
    store.set(activeDocumentIndexAtom, 0);

    // 1. Hierarchical insertion on active page via applyLocalContent + timed task routed to today's page for Calendar!
    const res = addProposalsWithUndo(
      [
        { line: "Practice LeetCode #career", date: null },
        { line: "Reading Quran #deen", date: null },
        { line: "Focus block @7pm - @8pm", date: null },
      ],
      undatedDoc.id,
      () => true,
      undefined,
      (nextContent) => {
        store.set(documentsAtom, (latest) =>
          latest.map((d) => (d.id === undatedDoc.id ? { ...d, content: nextContent } : d)),
        );
        return true;
      },
    );
    expect(res.ok).toBe(true);
    const updatedScratch = store.get(documentsAtom).find((d) => d.id === undatedDoc.id);
    expect(updatedScratch?.content).toBe(
      "#career\n  - [ ] Existing job app\n  - [ ] Practice LeetCode\n\n#deen\n  - [ ] Reading Quran",
    );
    const todayDoc = store.get(documentsAtom).find((d) => d.dateKey === dateKey(new Date()));
    expect(todayDoc?.content).toBe("- [ ] Focus block @7pm - @8pm");

    // 2. Focus timer controls (pause/resume/cancel)
    const controller = getFocusController();
    controller.cancel();
    expect(startFocusFromMew(25, "Deep study").ok).toBe(true);
    expect(controlFocusFromMew("pause").ok).toBe(true);
    expect(controller.getSnapshot().session?.status).toBe("paused");
    expect(controlFocusFromMew("resume").ok).toBe(true);
    expect(controller.getSnapshot().session?.status).toBe("running");
    expect(controlFocusFromMew("cancel").ok).toBe(true);
    expect(controller.getSnapshot().session).toBeNull();

    // 3. Create page + safe empty-only Undo
    const pageRes = createPageFromMew("Interview Prep");
    expect(pageRes.ok).toBe(true);
    expect(store.get(documentsAtom).some((d) => d.title === "Interview Prep")).toBe(true);
    expect(pageRes.undo?.()).toBe(true);
    expect(store.get(documentsAtom).some((d) => d.title === "Interview Prep")).toBe(false);
  });

  it("reschedules tasks in-place and cross-date, rolls over by category, saves Muhasabah reflection with surgical undo, and builds quiet context sparks", () => {
    const store = getDefaultStore();
    const today = dateKey(new Date());
    const tomorrowDate = new Date();
    tomorrowDate.setDate(tomorrowDate.getDate() + 1);
    const tomorrow = dateKey(tomorrowDate);

    store.set(goalsAtom, {
      categories: [
        { id: "c-career", name: "Career", alias: "career" },
        { id: "c-deen", name: "Deen", alias: "deen" },
      ],
      goals: [],
      entries: [],
    });
    const rawContent = [
      "#career",
      "  - [ ] Practice LeetCode @7pm - @8pm",
      "  - [ ] Apply to 10 roles",
      "",
      "#deen",
      "  - [ ] Reading Quran",
    ].join("\n");
    const todayDoc: Document = {
      id: "doc-today-suite",
      dateKey: today,
      content: rawContent,
      lastModified: Date.now(),
    };
    const seededToday: Document = { ...todayDoc, tasks: reconcile(todayDoc, rawContent) };
    store.set(documentsAtom, [seededToday]);
    store.set(activeDocumentIndexAtom, 0);

    // 1. In-place time reschedule preserving permanent task ID + 1-tap Undo
    const origTaskId = seededToday.tasks?.[0]?.id;
    const movedTime = rescheduleTaskFromMew(
      { query: "LeetCode", start: "21:00" },
      seededToday.id,
    );
    expect(movedTime.ok).toBe(true);
    const afterTimeMove = store.get(documentsAtom).find((d) => d.id === seededToday.id);
    expect(afterTimeMove?.content).toContain("Practice LeetCode @9pm - @10pm");
    expect(afterTimeMove?.tasks?.[0]?.id).toBe(origTaskId);
    expect(movedTime.undo()).toBe(true);
    expect(store.get(documentsAtom).find((d) => d.id === seededToday.id)?.content).toContain(
      "Practice LeetCode @7pm - @8pm",
    );

    // 2. Category-filtered evening rollover (Career -> tomorrow; Deen stays on today) + 1-tap Undo
    const rolled = rolloverTasksFromMew({ category: "Career", fromDate: today, toDate: tomorrow }, seededToday.id);
    expect(rolled.ok).toBe(true);
    expect(rolled.count).toBe(2);
    const todayAfterRoll = store.get(documentsAtom).find((d) => d.dateKey === today);
    const tomorrowAfterRoll = store.get(documentsAtom).find((d) => d.dateKey === tomorrow);
    expect(todayAfterRoll?.content).not.toContain("Practice LeetCode");
    expect(todayAfterRoll?.content).toContain("Reading Quran");
    expect(tomorrowAfterRoll?.content).toContain("#career");
    expect(tomorrowAfterRoll?.content).toContain("Practice LeetCode @7pm - @8pm");
    expect(tomorrowAfterRoll?.content).toContain("Apply to 10 roles");

    expect(rolled.undo()).toBe(true);
    expect(store.get(documentsAtom).find((d) => d.dateKey === tomorrow)).toBeUndefined();
    expect(store.get(documentsAtom).find((d) => d.dateKey === today)?.content).toContain("Apply to 10 roles");

    // 3. Evening Muhasabah reflection + surgical Undo that preserves subsequent user edits
    const refl = saveReflectionFromMew(
      {
        date: today,
        wins: ["Completed Fajr", "Applied to 5 roles"],
        lesson: "Starting early beat afternoon friction.",
        tomorrowIntention: "Deep work right after Fajr",
      },
      seededToday.id,
    );
    expect(refl.ok).toBe(true);
    expect(store.get(documentsAtom).find((d) => d.id === seededToday.id)?.content).toContain("### Muhasabah");

    // User adds another note AFTER the reflection — Undo must preserve the user's new line!
    store.set(documentsAtom, (latest) =>
      latest.map((d) =>
        d.id === seededToday.id ? { ...d, content: `${d.content}\n\n- [ ] Pack gym bag` } : d,
      ),
    );
    expect(refl.undo()).toBe(true);
    const afterReflUndo = store.get(documentsAtom).find((d) => d.id === seededToday.id)?.content ?? "";
    expect(afterReflUndo).not.toContain("### Muhasabah");
    expect(afterReflUndo).toContain("- [ ] Pack gym bag");

    // 4. Opt-in prayerTimes privacy in contextForMew
    store.set(prayerPrefsAtom, { ...DEFAULT_PRAYER_PREFS, enabled: false });
    expect(contextForMew(true, { intent: "coaching" })).not.toHaveProperty("prayerTimes");
    store.set(prayerPrefsAtom, { ...DEFAULT_PRAYER_PREFS, enabled: true });
    const ctxWithPrayer = contextForMew(true, { intent: "coaching" }) as { prayerTimes?: { fajr: string } };
    expect(ctxWithPrayer.prayerTimes?.fajr).toMatch(/^\d{2}:\d{2}$/);
    store.set(prayerPrefsAtom, { ...DEFAULT_PRAYER_PREFS, enabled: false });

    // 5. Quiet context spark adapts to time of day
    const eveningSpark = buildMewContextSpark(new Date(`${today}T20:30:00`));
    expect(eveningSpark?.accent).toBe("evening");
    expect(eveningSpark?.prompt).toContain("muhasabah");

    const morningSpark = buildMewContextSpark(new Date(`${today}T09:00:00`));
    expect(morningSpark?.text).toContain("open");
  });
});
