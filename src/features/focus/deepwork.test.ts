import { createStore } from "jotai";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { focusModeAtom } from "../../utils/hooks/use-focus-mode";
import { slashMatch } from "../modules/registry";
import { AmbienceController } from "./ambience-engine";
import { beginDeepWorkSession, ensureDeepWorkLifecycleHooks, readDeepWorkConfig } from "./deepwork";
import { FocusTimerController } from "./timer-engine";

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

function createFakeAudioContext(options?: { failResume?: boolean }) {
  let state: AudioContextState = "suspended";
  const gainParam = {
    value: 0.45,
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    setTargetAtTime: vi.fn(),
  };
  const gainNode = { gain: gainParam, connect: vi.fn() };
  const ctx = {
    get state() {
      return state;
    },
    currentTime: 5,
    sampleRate: 44100,
    destination: {},
    onstatechange: null as (() => void) | null,
    createGain: vi.fn(() => gainNode),
    createBufferSource: vi.fn(() => ({
      buffer: null as AudioBuffer | null,
      loop: false,
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      disconnect: vi.fn(),
    })),
    resume: vi.fn(async () => {
      if (options?.failResume) throw new Error("NotAllowedError");
      state = "running";
    }),
    close: vi.fn(async () => {
      state = "closed";
    }),
  };
  return ctx as unknown as AudioContext;
}

describe("Phase 8D — Deep Work presets & slash argument parsing", () => {
  beforeEach(() => {
    installMemoryStorage();
  });

  it("parses /deepwork and /deepwork <minutes> while preserving literal '/ ', paths, and code fences", () => {
    expect(slashMatch("/deepwork", "")?.kinds).toEqual(["deepwork"]);
    expect(slashMatch("/deepwork", "")?.argMinutes).toBeUndefined();

    const m90 = slashMatch("/deepwork 90", "");
    expect(m90?.kinds).toEqual(["deepwork"]);
    expect(m90?.argMinutes).toBe(90);

    const mTrailingSpace = slashMatch("/deepwork ", "");
    expect(mTrailingSpace?.kinds).toEqual(["deepwork"]);
    expect(mTrailingSpace?.argMinutes).toBeUndefined();

    // Literal slash + space MUST NOT trigger slash menu
    expect(slashMatch("/ ", "")).toBeNull();
    expect(slashMatch("/ 90", "")).toBeNull();

    // Non-argument commands with space must not match
    expect(slashMatch("/pomodoro 25", "")).toBeNull();

    // Out-of-range durations or non-numeric arguments must not match
    expect(slashMatch("/deepwork 0", "")).toBeNull();
    expect(slashMatch("/deepwork 181", "")).toBeNull();
    expect(slashMatch("/deepwork abc", "")).toBeNull();

    // Paths and code fences must not match
    expect(slashMatch("/usr/local/bin", "")).toBeNull();
    expect(slashMatch("```\n/deepwork 90", "")).toBeNull();
  });

  it("applies Focus Mode and Ambience on Begin and restores both on Finish or Cancel", async () => {
    let now = new Date(2026, 11, 15, 9, 0, 0).getTime();
    const store = createStore();
    store.set(focusModeAtom, "off");
    const focus = new FocusTimerController({ clock: () => now, scopeId: "dw-restore", attachWindow: false });
    const ambience = new AmbienceController({
      scopeId: "dw-restore",
      createContext: () => createFakeAudioContext(),
      loadBuffer: async () => ({}) as AudioBuffer,
    });
    const unsub = ensureDeepWorkLifecycleHooks({ focus, ambience, store });

    const { session, audioWarning } = await beginDeepWorkSession({
      config: { durationMinutes: 90, ambience: "rain", enableFocusMode: true },
      context: { goalId: "old-context" },
      scopeId: "dw-restore",
      focus,
      ambience,
      store,
    });

    expect(audioWarning).toBeNull();
    expect(session?.plannedMinutes).toBe(90);
    expect(session?.goalId).toBeUndefined();
    expect(store.get(focusModeAtom)).toBe("on");
    expect(ambience.getSnapshot().status).toBe("playing");
    expect(readDeepWorkConfig("dw-restore").durationMinutes).toBe(90);

    // Finish restores both Focus Mode and stops session-started ambience
    now += 90 * 60_000;
    focus.reconcile(false);
    expect(store.get(focusModeAtom)).toBe("off");
    expect(ambience.getSnapshot().status).toBe("stopped");

    // Same restoration on Cancel
    focus.dismissCompleted();
    await beginDeepWorkSession({
      config: { durationMinutes: 45, ambience: "brown", enableFocusMode: true },
      scopeId: "dw-restore",
      focus,
      ambience,
      store,
    });
    expect(store.get(focusModeAtom)).toBe("on");
    expect(ambience.getSnapshot().status).toBe("playing");
    focus.cancel();
    expect(store.get(focusModeAtom)).toBe("off");
    expect(ambience.getSnapshot().status).toBe("stopped");

    unsub();
    focus.destroy();
  });

  it("never stops independently started rain and never overwrites manual user overrides", async () => {
    let now = new Date(2026, 11, 15, 10, 0, 0).getTime();
    const store = createStore();
    store.set(focusModeAtom, "off");
    const focus = new FocusTimerController({ clock: () => now, scopeId: "dw-override", attachWindow: false });
    const ambience = new AmbienceController({
      scopeId: "dw-override",
      createContext: () => createFakeAudioContext(),
      loadBuffer: async () => ({}) as AudioBuffer,
    });
    const unsub = ensureDeepWorkLifecycleHooks({ focus, ambience, store });

    // User independently started rain BEFORE Deep Work
    await ambience.play("rain");
    expect(ambience.getSnapshot().status).toBe("playing");

    await beginDeepWorkSession({
      config: { durationMinutes: 60, ambience: "fireplace", enableFocusMode: true },
      scopeId: "dw-override",
      focus,
      ambience,
      store,
    });
    // Independently playing rain must stay untouched!
    expect(ambience.getSnapshot().sound).toBe("rain");
    expect(ambience.getSnapshot().status).toBe("playing");
    expect(store.get(focusModeAtom)).toBe("on");

    // User manually toggles Focus Mode off mid-session
    store.set(focusModeAtom, "off");

    // When session finishes: independent rain keeps playing, and manual Focus Mode choice stays off
    now += 60 * 60_000;
    focus.reconcile(false);
    expect(ambience.getSnapshot().status).toBe("playing");
    expect(ambience.getSnapshot().sound).toBe("rain");
    expect(store.get(focusModeAtom)).toBe("off");

    unsub();
    focus.destroy();
  });

  it("still starts the Deep Work timer cleanly when audio playback fails", async () => {
    const now = new Date(2026, 11, 15, 11, 0, 0).getTime();
    const store = createStore();
    store.set(focusModeAtom, "off");
    const focus = new FocusTimerController({ clock: () => now, scopeId: "dw-audio-fail", attachWindow: false });
    const ambience = new AmbienceController({
      scopeId: "dw-audio-fail",
      createContext: () => createFakeAudioContext({ failResume: true }),
      loadBuffer: async () => ({}) as AudioBuffer,
    });

    const { session, audioWarning } = await beginDeepWorkSession({
      config: { durationMinutes: 60, ambience: "rain", enableFocusMode: true },
      scopeId: "dw-audio-fail",
      focus,
      ambience,
      store,
    });

    expect(session?.status).toBe("running");
    expect(session?.plannedMinutes).toBe(60);
    expect(audioWarning).toBeTruthy();
    expect(ambience.getSnapshot().status).toBe("stopped");
    expect(store.get(focusModeAtom)).toBe("on");

    focus.destroy();
  });
});
