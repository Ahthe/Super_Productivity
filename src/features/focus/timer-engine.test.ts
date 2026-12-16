import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeElapsedMs,
  computeRemainingMs,
  computeWholeMinutes,
  FocusTimerController,
  formatElapsedHuman,
  formatTimerClock,
} from "./timer-engine";
import { FOCUS_STORAGE_KEYS, isValidDurationMinutes, parseDurationInput } from "./types";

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

describe("Phase 8A — Pomodoro timer engine", () => {
  beforeEach(() => {
    installMemoryStorage();
  });

  it("validates whole minute durations from 1 to 180 and rejects invalid inputs", () => {
    expect(isValidDurationMinutes(1)).toBe(true);
    expect(isValidDurationMinutes(25)).toBe(true);
    expect(isValidDurationMinutes(180)).toBe(true);
    expect(isValidDurationMinutes(0)).toBe(false);
    expect(isValidDurationMinutes(-5)).toBe(false);
    expect(isValidDurationMinutes(181)).toBe(false);
    expect(isValidDurationMinutes(25.5)).toBe(false);
    expect(isValidDurationMinutes(Number.NaN)).toBe(false);

    expect(parseDurationInput("45")).toBe(45);
    expect(parseDurationInput(" 90 ")).toBe(90);
    expect(parseDurationInput("0")).toBeNull();
    expect(parseDurationInput("181")).toBeNull();
    expect(parseDurationInput("25.5")).toBeNull();
    expect(parseDurationInput("abc")).toBeNull();
    expect(parseDurationInput("-10")).toBeNull();
  });

  it("formats tabular clocks and human elapsed durations cleanly", () => {
    expect(formatTimerClock(25 * 60_000)).toBe("25:00");
    expect(formatTimerClock(25 * 60_000 - 1)).toBe("25:00");
    expect(formatTimerClock(24 * 60_000 + 1)).toBe("24:01");
    expect(formatTimerClock(1000)).toBe("00:01");
    expect(formatTimerClock(0)).toBe("00:00");
    expect(formatTimerClock(90 * 60_000)).toBe("1:30:00");

    expect(formatElapsedHuman(0)).toBe("0 sec");
    expect(formatElapsedHuman(42_000)).toBe("42 sec");
    expect(formatElapsedHuman(15 * 60_000)).toBe("15 min");
    expect(formatElapsedHuman(15 * 60_000 + 23_000)).toBe("15 min 23 sec");
  });

  it("maintains timestamp accuracy across multiple pauses, resumes, and long suspension", () => {
    let now = new Date("2026-12-15T10:00:00").getTime();
    const chime = vi.fn();
    const ctrl = new FocusTimerController({
      clock: () => now,
      scopeId: "test-a",
      playChime: chime,
      attachWindow: false,
    });

    const started = ctrl.start(25, { sourcePageId: "page-1", goalId: "goal-1" });
    expect(started?.status).toBe("running");
    expect(ctrl.getSnapshot().prefs.lastDurationMinutes).toBe(25);

    // Run 10 minutes
    now += 10 * 60_000;
    const s1 = ctrl.getSnapshot().session;
    expect(s1).not.toBeNull();
    if (!s1) throw new Error("expected session");
    expect(computeElapsedMs(s1, now)).toBe(10 * 60_000);
    expect(computeRemainingMs(s1, now)).toBe(15 * 60_000);

    // Pause for 30 minutes (must not count toward elapsed)
    ctrl.pause();
    now += 30 * 60_000;
    const s2 = ctrl.getSnapshot().session;
    if (!s2) throw new Error("expected paused session");
    expect(computeElapsedMs(s2, now)).toBe(10 * 60_000);
    expect(computeRemainingMs(s2, now)).toBe(15 * 60_000);

    // Resume and run 5 more minutes
    ctrl.resume();
    now += 5 * 60_000;
    const s3 = ctrl.getSnapshot().session;
    if (!s3) throw new Error("expected resumed session");
    expect(computeElapsedMs(s3, now)).toBe(15 * 60_000);
    expect(computeRemainingMs(s3, now)).toBe(10 * 60_000);

    // Pause again for 2 hours, then resume
    ctrl.pause();
    now += 120 * 60_000;
    ctrl.resume();

    // Simulate long laptop suspension (3 hours past natural end)
    now += 180 * 60_000;
    const completed = ctrl.reconcile(true);
    expect(completed?.status).toBe("completed");
    expect(completed?.endedEarly).toBe(false);
    expect(completed?.accumulatedMs).toBe(25 * 60_000);
    expect(computeWholeMinutes(completed?.accumulatedMs ?? 0)).toBe(25);
    expect(chime).not.toHaveBeenCalled();

    ctrl.destroy();
  });

  it("clamps backward clock skew safely without negative elapsed time or NaN", () => {
    let now = new Date("2026-12-15T12:00:00").getTime();
    const ctrl = new FocusTimerController({ clock: () => now, scopeId: "test-skew", attachWindow: false });
    ctrl.start(25);

    // System clock jumps backward by 10 minutes
    now -= 10 * 60_000;
    const session = ctrl.getSnapshot().session;
    if (!session) throw new Error("expected session");
    expect(computeElapsedMs(session, now)).toBe(0);
    expect(computeRemainingMs(session, now)).toBe(25 * 60_000);
    expect(formatTimerClock(computeRemainingMs(session, now))).toBe("25:00");

    ctrl.destroy();
  });

  it("does not silently reset or reassign an active session when start() is invoked again", () => {
    let now = new Date("2026-12-15T12:00:00").getTime();
    const ctrl = new FocusTimerController({ clock: () => now, scopeId: "test-reopen", attachWindow: false });
    const first = ctrl.start(45, { sourcePageId: "page-a", goalId: "goal-a" });
    now += 3 * 60_000;

    // Second invocation from another page/goal must preserve the running session untouched
    const second = ctrl.start(25, { sourcePageId: "page-b", goalId: "goal-b" });
    expect(second?.id).toBe(first?.id);
    expect(second?.plannedMinutes).toBe(45);
    expect(second?.sourcePageId).toBe("page-a");
    expect(second?.goalId).toBe("goal-a");

    ctrl.destroy();
  });

  it("restores a running session cleanly across reload without restarting or losing elapsed time", () => {
    let now = new Date("2026-12-15T14:00:00").getTime();
    const ctrl1 = new FocusTimerController({ clock: () => now, scopeId: "test-reload", attachWindow: false });
    const started = ctrl1.start(25, { sourcePageId: "p1" });
    now += 7 * 60_000;
    ctrl1.destroy();

    // New instance simulates page reload
    const ctrl2 = new FocusTimerController({ clock: () => now, scopeId: "test-reload", attachWindow: false });
    const restored = ctrl2.getSnapshot().session;
    expect(restored?.id).toBe(started?.id);
    expect(restored?.status).toBe("running");
    if (!restored) throw new Error("expected restored session");
    expect(computeElapsedMs(restored, now)).toBe(7 * 60_000);
    expect(computeRemainingMs(restored, now)).toBe(18 * 60_000);

    ctrl2.destroy();
  });

  it("captures completion date accurately across local midnight rollover", () => {
    // Started at 23:50 on Dec 15, planned 25 min -> finishes at 00:15 on Dec 16
    let now = new Date(2026, 11, 15, 23, 50, 0).getTime();
    const ctrl = new FocusTimerController({ clock: () => now, scopeId: "test-midnight", attachWindow: false });
    ctrl.start(25);

    // Advance past midnight (even if user wakes device at 00:40)
    now = new Date(2026, 11, 16, 0, 40, 0).getTime();
    const completed = ctrl.reconcile(true);
    expect(completed?.status).toBe("completed");
    expect(completed?.completedDateKey).toBe("2026-12-16");
    expect(completed?.completedAt).toBe(new Date(2026, 11, 16, 0, 15, 0).getTime());

    ctrl.destroy();
  });

  it("records actual elapsed time on early finish and discards cleanly on cancel", () => {
    let now = new Date("2026-12-15T15:00:00").getTime();
    const ctrl = new FocusTimerController({ clock: () => now, scopeId: "test-early", attachWindow: false });
    ctrl.start(45);
    now += 12 * 60_000 + 35_000;

    const finished = ctrl.finishEarly();
    expect(finished?.status).toBe("completed");
    expect(finished?.endedEarly).toBe(true);
    expect(finished?.accumulatedMs).toBe(12 * 60_000 + 35_000);
    expect(computeWholeMinutes(finished?.accumulatedMs ?? 0)).toBe(12);

    ctrl.dismissCompleted();
    expect(ctrl.getSnapshot().session).toBeNull();

    // Cancel clears session completely
    ctrl.start(25);
    now += 5 * 60_000;
    ctrl.cancel();
    expect(ctrl.getSnapshot().session).toBeNull();

    ctrl.destroy();
  });

  it("ensures only one tab fires completion side effects when two tabs finish together", () => {
    let now = new Date("2026-12-15T16:00:00").getTime();
    const chimeA = vi.fn();
    const chimeB = vi.fn();

    const tabA = new FocusTimerController({
      clock: () => now,
      scopeId: "test-two-tabs",
      tabId: "tab-a",
      playChime: chimeA,
      attachWindow: false,
    });
    tabA.setChimeEnabled(true);
    tabA.start(10);

    const tabB = new FocusTimerController({
      clock: () => now,
      scopeId: "test-two-tabs",
      tabId: "tab-b",
      playChime: chimeB,
      attachWindow: false,
    });

    // Both tabs cross the 10-minute finish line
    now += 10 * 60_000 + 500;
    const resA = tabA.reconcile(true);
    const resB = tabB.reconcile(true);

    expect(resA?.status).toBe("completed");
    expect(resB?.status).toBe("completed");
    expect(chimeA.mock.calls.length + chimeB.mock.calls.length).toBe(1);

    tabA.destroy();
    tabB.destroy();
  });

  it("isolates sessions by workspace scope and clears everything on sign-out reset", () => {
    const now = new Date("2026-12-15T17:00:00").getTime();
    const guestCtrl = new FocusTimerController({ clock: () => now, scopeId: "guest", attachWindow: false });
    const acctCtrl = new FocusTimerController({ clock: () => now, scopeId: "user-123", attachWindow: false });

    guestCtrl.start(25);
    acctCtrl.start(60);

    expect(guestCtrl.getSnapshot().session?.plannedMinutes).toBe(25);
    expect(acctCtrl.getSnapshot().session?.plannedMinutes).toBe(60);

    // Sign-out reset on account workspace must not touch guest workspace
    acctCtrl.stopAndClearForWorkspaceReset();
    expect(acctCtrl.getSnapshot().session).toBeNull();
    expect(localStorage.getItem(`sp:user-123:${FOCUS_STORAGE_KEYS.SESSION}`)).toBeNull();
    expect(localStorage.getItem(FOCUS_STORAGE_KEYS.SESSION)).not.toBeNull();

    guestCtrl.destroy();
    acctCtrl.destroy();
  });

  it("does not revive a cancelled session when a sleeping tab resumes or changes preferences", () => {
    let now = 100000;
    const options = { clock: () => now, scopeId: "sleep", attachWindow: false };
    const owner = new FocusTimerController(options);
    owner.start(1);
    const sleeper = new FocusTimerController(options);
    owner.cancel();
    sleeper.setChimeEnabled(true);
    now += 120000;
    expect(sleeper.reconcile()).toBeNull();
    expect(owner.reconcile()).toBeNull();
    owner.destroy();
    sleeper.destroy();
  });

  it("credits an overdue finish to the scheduled end before midnight", () => {
    let now = new Date(2026, 11, 15, 23, 58).getTime();
    const ctrl = new FocusTimerController({ clock: () => now, scopeId: "late", attachWindow: false });
    ctrl.start(1);
    now += 180000;
    expect(ctrl.finishEarly()?.completedDateKey).toBe("2026-12-15");
    ctrl.destroy();
  });
});
