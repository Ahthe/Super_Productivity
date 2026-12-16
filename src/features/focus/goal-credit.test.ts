import { createStore } from "jotai";
import { beforeEach, describe, expect, it } from "vitest";
import { activity } from "../dashboard/activity";
import { goalsAtom, progress, type Goals } from "../goals/model";
import {
  convertMinutesToGoalUnit,
  hasExistingTaskDurationCredit,
  logFocusSessionToGoal,
  resolveDurationGoalContext,
  undoFocusSessionCredit,
} from "./goal-credit";
import { FocusTimerController } from "./timer-engine";
import { focusEntryIdForSession } from "./types";

function installMemoryStorage(): void {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
}

function makeGoalsData(): Goals {
  return {
    categories: [
      { id: "cat-study", name: "Study", alias: "study" },
      { id: "cat-health", name: "Health", alias: "health" },
    ],
    goals: [
      { id: "g-dur-1", categoryId: "cat-study", name: "Deep Study", alias: "deepstudy", method: "Duration", unit: "minutes", weekly: 300 },
      { id: "g-dur-2", categoryId: "cat-health", name: "Meditation", alias: "meditate", method: "Duration", unit: "minutes", weekly: 120 },
      { id: "g-dur-arch", categoryId: "cat-study", name: "Old Study", alias: "oldstudy", method: "Duration", unit: "minutes", weekly: 60, archived: true },
      { id: "g-comp", categoryId: "cat-study", name: "Finish Chapters", alias: "chapters", method: "Completion", unit: "sessions", weekly: 5 },
      { id: "g-qty", categoryId: "cat-health", name: "Walking", alias: "walk", method: "Quantity", unit: "steps", weekly: 35000 },
      { id: "g-cons", categoryId: "cat-health", name: "Sleep Early", alias: "sleep", method: "Consistency", unit: "days", weekly: 5 },
    ],
    entries: [],
  };
}

describe("Phase 8C — Intelligent goal & duration integration", () => {
  beforeEach(() => {
    installMemoryStorage();
  });

  it("filters strictly to active Duration goals and never credits Completion, Quantity, Consistency, or archived goals", () => {
    const data = makeGoalsData();

    // Unambiguous category with 1 active Duration goal (archived one ignored)
    const fromStudyCat = resolveDurationGoalContext(data, { categoryId: "cat-study" });
    expect(fromStudyCat.eligible.map((g) => g.id)).toEqual(["g-dur-1", "g-dur-2"]);
    expect(fromStudyCat.preselectedGoalId).toBe("g-dur-1");
    expect(fromStudyCat.ambiguous).toBe(false);

    // Ambiguous when no context and multiple Duration goals exist
    const noCtx = resolveDurationGoalContext(data);
    expect(noCtx.preselectedGoalId).toBe("");
    expect(noCtx.ambiguous).toBe(true);

    // Context pointing to Completion/Quantity/Consistency/archived is flagged and never preselected
    expect(resolveDurationGoalContext(data, { goalId: "g-comp" }).contextExcludedReason).toBe("wrong_method");
    expect(resolveDurationGoalContext(data, { goalId: "g-qty" }).contextExcludedReason).toBe("wrong_method");
    expect(resolveDurationGoalContext(data, { goalId: "g-cons" }).contextExcludedReason).toBe("wrong_method");
    expect(resolveDurationGoalContext(data, { goalId: "g-dur-arch" }).contextExcludedReason).toBe("archived");

    // Revalidating at confirmation rejects non-Duration and archived goals
    let now = new Date(2026, 11, 15, 10, 0, 0).getTime();
    const ctrl = new FocusTimerController({ clock: () => now, scopeId: "c-filter", attachWindow: false });
    ctrl.start(25);
    now += 25 * 60_000;
    const done = ctrl.reconcile(false);
    if (!done) throw new Error("expected completed");

    const store = createStore();
    store.set(goalsAtom, data);

    for (const badId of ["g-comp", "g-qty", "g-cons", "g-dur-arch"]) {
      const res = logFocusSessionToGoal({
        session: done,
        goalId: badId,
        scopeId: "c-filter",
        store,
        onUpdateSession: (id, u) => ctrl.updateSession(id, u),
        showUndoToast: false,
      });
      expect(res.status).toBe("invalid_goal");
    }
    expect(store.get(goalsAtom).entries).toHaveLength(0);
    ctrl.destroy();
  });

  it("refuses to round up sessions under 1 minute and logs actual elapsed whole minutes on early finish", () => {
    let now = new Date(2026, 11, 15, 11, 0, 0).getTime();
    const ctrl = new FocusTimerController({ clock: () => now, scopeId: "c-short", attachWindow: false });
    const store = createStore();
    store.set(goalsAtom, makeGoalsData());

    // 45 seconds -> too short, zero credit
    ctrl.start(25);
    now += 45_000;
    const shortDone = ctrl.finishEarly();
    if (!shortDone) throw new Error("expected short done");

    const shortRes = logFocusSessionToGoal({
      session: shortDone,
      goalId: "g-dur-1",
      scopeId: "c-short",
      store,
      onUpdateSession: (id, u) => ctrl.updateSession(id, u),
      showUndoToast: false,
    });
    expect(shortRes.status).toBe("too_short");
    expect(store.get(goalsAtom).entries).toHaveLength(0);
    ctrl.dismissCompleted();

    // Early finish at 14m 55s of 45m -> logs 14 whole minutes (never 45, never rounded up to 15)
    ctrl.start(45);
    now += 14 * 60_000 + 55_000;
    const earlyDone = ctrl.finishEarly();
    if (!earlyDone) throw new Error("expected early done");

    const earlyRes = logFocusSessionToGoal({
      session: earlyDone,
      goalId: "g-dur-1",
      scopeId: "c-short",
      store,
      onUpdateSession: (id, u) => ctrl.updateSession(id, u),
      showUndoToast: false,
    });
    expect(earlyRes.status).toBe("logged");
    const entries = store.get(goalsAtom).entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].amount).toBe(14);
    expect(entries[0].id).toBe(focusEntryIdForSession(earlyDone.id));

    ctrl.destroy();
  });

  it("enforces strict idempotency across double taps, two tabs, and prevents re-crediting after Undo", () => {
    let now = new Date(2026, 11, 15, 14, 0, 0).getTime();
    const ctrl = new FocusTimerController({ clock: () => now, scopeId: "c-idem", attachWindow: false });
    const store = createStore();
    store.set(goalsAtom, makeGoalsData());

    ctrl.start(25);
    now += 25 * 60_000;
    const done = ctrl.reconcile(false);
    if (!done) throw new Error("expected completed");

    // Rapid double tap / second tab retry with stale snapshot
    const r1 = logFocusSessionToGoal({
      session: done,
      goalId: "g-dur-1",
      scopeId: "c-idem",
      store,
      onUpdateSession: (id, u) => ctrl.updateSession(id, u),
      showUndoToast: false,
    });
    const r2 = logFocusSessionToGoal({
      session: done,
      goalId: "g-dur-1",
      scopeId: "c-idem",
      store,
      onUpdateSession: (id, u) => ctrl.updateSession(id, u),
      showUndoToast: false,
    });

    expect(r1.status).toBe("logged");
    expect(r2.status).toBe("already_logged");
    expect(store.get(goalsAtom).entries).toHaveLength(1);

    // Undo removes the entry cleanly
    const undone = undoFocusSessionCredit({
      sessionId: done.id,
      scopeId: "c-idem",
      store,
      onUpdateSession: (id, u) => ctrl.updateSession(id, u),
    });
    expect(undone).toBe(true);
    expect(store.get(goalsAtom).entries).toHaveLength(0);

    // Replay with the old completed snapshot MUST NOT re-credit
    const replay = logFocusSessionToGoal({
      session: done,
      goalId: "g-dur-1",
      scopeId: "c-idem",
      store,
      onUpdateSession: (id, u) => ctrl.updateSession(id, u),
      showUndoToast: false,
    });
    expect(replay.status).toBe("undone");
    expect(store.get(goalsAtom).entries).toHaveLength(0);

    ctrl.destroy();
  });

  it("credits the completion date across local midnight and reflects accurately in goal progress & dashboard activity", () => {
    let now = new Date(2026, 11, 15, 23, 50, 0).getTime();
    const ctrl = new FocusTimerController({ clock: () => now, scopeId: "c-midnight", attachWindow: false });
    const store = createStore();
    store.set(goalsAtom, makeGoalsData());

    ctrl.start(25);
    now = new Date(2026, 11, 16, 0, 20, 0).getTime();
    const done = ctrl.reconcile(false);
    if (!done) throw new Error("expected completed");

    const res = logFocusSessionToGoal({
      session: done,
      goalId: "g-dur-1",
      scopeId: "c-midnight",
      store,
      onUpdateSession: (id, u) => ctrl.updateSession(id, u),
      showUndoToast: false,
    });
    expect(res.status).toBe("logged");

    const nextData = store.get(goalsAtom);
    expect(nextData.entries).toHaveLength(1);
    expect(nextData.entries[0].date).toBe("2026-12-16");
    expect(nextData.entries[0].amount).toBe(25);

    const studyGoal = nextData.goals.find((g) => g.id === "g-dur-1");
    if (!studyGoal) throw new Error("expected studyGoal");
    const weeklyTotal = progress(studyGoal, nextData, [], "weekly", new Date(2026, 11, 16, 12, 0, 0));
    expect(weeklyTotal).toBe(25);

    const stats = activity(nextData, [], "2026-12-16", "cat-study", studyGoal, "weekly");
    expect(stats.total).toBe(25);
    expect(stats.day("2026-12-16").value).toBe(25);
    expect(stats.day("2026-12-15").value).toBe(0);

    ctrl.destroy();
  });

  it("detects existing task-linked duration credit and handles hour-based units safely", () => {
    const data = makeGoalsData();
    data.entries.push({ id: "e-1", goalId: "g-dur-1", date: "2026-12-15", amount: 20, taskId: "task-99" });

    expect(hasExistingTaskDurationCredit(data, "g-dur-1", "task-99")).toBe(true);
    expect(hasExistingTaskDurationCredit(data, "g-dur-1", "task-other")).toBe(false);
    expect(hasExistingTaskDurationCredit(data, "g-dur-1", "task-99", "e-1")).toBe(false);

    expect(
      convertMinutesToGoalUnit(90, {
        id: "g-hr",
        categoryId: "cat-study",
        name: "Hours",
        alias: "hrs",
        method: "Duration",
        unit: "hours",
      }),
    ).toBe(1.5);
  });
});
