import { beforeEach, describe, expect, it, vi } from "vitest";
import { AmbienceController, clampVolume, soundLabel } from "./ambience-engine";
import { FOCUS_STORAGE_KEYS } from "./types";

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

function createFakeAudioContext(options?: { failResume?: boolean; staySuspended?: boolean }) {
  let state: AudioContextState = "suspended";
  const gainParam = {
    value: 0.45,
    cancelScheduledValues: vi.fn(),
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    setTargetAtTime: vi.fn(),
  };
  const gainNode = {
    gain: gainParam,
    connect: vi.fn(),
  };
  const sources: Array<{ loop: boolean; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const ctx = {
    get state() {
      return state;
    },
    currentTime: 10,
    sampleRate: 44100,
    destination: {},
    onstatechange: null as (() => void) | null,
    createGain: vi.fn(() => gainNode),
    createBufferSource: vi.fn(() => {
      const source = {
        buffer: null as AudioBuffer | null,
        loop: false,
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
        disconnect: vi.fn(),
      };
      sources.push(source);
      return source;
    }),
    resume: vi.fn(async () => {
      if (options?.failResume) throw new Error("NotAllowedError");
      if (!options?.staySuspended) state = "running";
    }),
    close: vi.fn(async () => {
      state = "closed";
    }),
    triggerInterrupt: () => {
      state = "suspended";
      ctx.onstatechange?.();
    },
  };
  return { ctx: ctx as unknown as AudioContext & { triggerInterrupt: () => void }, sources, gainParam };
}

describe("Phase 8B — Ambient sounds controller", () => {
  beforeEach(() => {
    installMemoryStorage();
  });

  it("never auto-plays on startup and restores preferences only across reloads", async () => {
    const fake = createFakeAudioContext();
    const createContext = vi.fn(() => fake.ctx);
    const loadBuffer = vi.fn(async () => ({}) as AudioBuffer);

    const ctrl1 = new AmbienceController({
      scopeId: "amb-reload",
      createContext,
      loadBuffer,
    });
    expect(ctrl1.getSnapshot().status).toBe("stopped");
    expect(createContext).not.toHaveBeenCalled();

    await ctrl1.play("fireplace");
    ctrl1.setVolume(0.72);
    expect(ctrl1.getSnapshot().status).toBe("playing");
    expect(ctrl1.getSnapshot().sound).toBe("fireplace");
    expect(ctrl1.getSnapshot().volume).toBe(0.72);
    expect(fake.sources[0]?.loop).toBe(true);

    // Reload: new instance restores sound & volume preferences ONLY, status must remain stopped
    const createContext2 = vi.fn(() => fake.ctx);
    const ctrl2 = new AmbienceController({
      scopeId: "amb-reload",
      createContext: createContext2,
      loadBuffer,
    });
    expect(ctrl2.getSnapshot().status).toBe("stopped");
    expect(ctrl2.getSnapshot().sound).toBe("fireplace");
    expect(ctrl2.getSnapshot().volume).toBe(0.72);
    expect(createContext2).not.toHaveBeenCalled();
  });

  it("handles autoplay rejection and missing AudioContext cleanly with recovery", async () => {
    const blocked = createFakeAudioContext({ failResume: true });
    const ctrl = new AmbienceController({
      scopeId: "amb-blocked",
      createContext: () => blocked.ctx,
      loadBuffer: async () => ({}) as AudioBuffer,
    });

    const ok = await ctrl.play("rain");
    expect(ok).toBe(false);
    expect(ctrl.getSnapshot().status).toBe("stopped");
    expect(ctrl.getSnapshot().error).toMatch(/Could not start audio/i);

    const noAudio = new AmbienceController({
      scopeId: "amb-none",
      createContext: () => null,
      loadBuffer: async () => ({}) as AudioBuffer,
    });
    const ok2 = await noAudio.play("rain");
    expect(ok2).toBe(false);
    expect(noAudio.getSnapshot().error).toMatch(/unavailable/i);
  });

  it("reflects OS/audio-device interruption honestly and supports pause, stop, and sound switch", async () => {
    const fake = createFakeAudioContext();
    const loadBuffer = vi.fn(async () => ({}) as AudioBuffer);
    const ctrl = new AmbienceController({
      scopeId: "amb-int",
      createContext: () => fake.ctx,
      loadBuffer,
    });

    await ctrl.play("rain");
    expect(ctrl.getSnapshot().status).toBe("playing");

    // Simulate OS interruption (e.g. phone call / headphone disconnect)
    fake.ctx.triggerInterrupt();
    expect(ctrl.getSnapshot().status).toBe("paused");
    expect(ctrl.getSnapshot().error).toMatch(/paused by the system/i);

    // Switching sound while playing swaps cleanly with loop enabled
    await ctrl.play("rain");
    await ctrl.selectSound("brown");
    expect(ctrl.getSnapshot().status).toBe("playing");
    expect(ctrl.getSnapshot().sound).toBe("brown");
    expect(loadBuffer).toHaveBeenCalledWith(fake.ctx, "brown");

    ctrl.stop();
    expect(ctrl.getSnapshot().status).toBe("stopped");
  });

  it("silences playback, closes AudioContext, and clears scoped preferences on sign-out", async () => {
    const fake = createFakeAudioContext();
    const ctrl = new AmbienceController({
      scopeId: "user-42",
      createContext: () => fake.ctx,
      loadBuffer: async () => ({}) as AudioBuffer,
    });

    await ctrl.play("forest");
    ctrl.setVolume(0.8);
    expect(localStorage.getItem(`sp:user-42:${FOCUS_STORAGE_KEYS.AMBIENCE}`)).not.toBeNull();

    ctrl.stopAndClearForSignOut();
    expect(ctrl.getSnapshot().status).toBe("stopped");
    expect(fake.ctx.close).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(`sp:user-42:${FOCUS_STORAGE_KEYS.AMBIENCE}`)).toBeNull();
  });

  it("clamps volume safely within 0..1", () => {
    expect(clampVolume(-0.2)).toBe(0);
    expect(clampVolume(1.8)).toBe(1);
    expect(clampVolume(0.354)).toBe(0.35);
    expect(clampVolume(Number.NaN)).toBe(0.45);
  });

  it("stops the previous loop when a replacement track fails", async () => {
    const fake = createFakeAudioContext();
    const ctrl = new AmbienceController({
      createContext: () => fake.ctx,
      loadBuffer: async (_, sound) => {
        if (sound === "forest") throw new Error("load failed");
        return {} as AudioBuffer;
      },
    });
    await ctrl.play("rain");
    expect(await ctrl.play("forest")).toBe(false);
    expect(ctrl.getSnapshot().status).toBe("stopped");
    expect(fake.sources[0].stop).toHaveBeenCalled();
  });

  it("supports the combined Fire & Rain soundscape and persists selection", async () => {
    const fake = createFakeAudioContext();
    const loadBuffer = vi.fn(async () => ({}) as AudioBuffer);
    const ctrl = new AmbienceController({
      scopeId: "amb-rain-fire",
      createContext: () => fake.ctx,
      loadBuffer,
    });
    expect(soundLabel("rain_fire")).toBe("Fire & Rain");
    expect(await ctrl.play("rain_fire")).toBe(true);
    expect(ctrl.getSnapshot().sound).toBe("rain_fire");
    expect(loadBuffer).toHaveBeenCalledWith(fake.ctx, "rain_fire");

    const restored = new AmbienceController({
      scopeId: "amb-rain-fire",
      createContext: () => fake.ctx,
      loadBuffer,
    });
    expect(restored.getSnapshot().sound).toBe("rain_fire");
    expect(restored.getSnapshot().status).toBe("stopped");
  });
});
