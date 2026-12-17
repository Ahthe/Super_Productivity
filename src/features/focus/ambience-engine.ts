import { useSyncExternalStore } from "react";
import { scoped } from "../sync/scope";
import { registerFocusLifecycleHooks } from "./timer-engine";
import { FOCUS_STORAGE_KEYS, type AmbienceSoundId } from "./types";

export type AmbienceSoundOption = {
  id: AmbienceSoundId;
  name: string;
  description: string;
};

export const AMBIENCE_SOUNDS: readonly AmbienceSoundOption[] = [
  { id: "rain", name: "Rain", description: "Steady soft rainfall" },
  { id: "rain_fire", name: "Fire & Rain", description: "Cozy fireplace crackle layered with steady rain" },
  { id: "brown", name: "Brown noise", description: "Deep warm low-frequency hush" },
  { id: "fireplace", name: "Fireplace", description: "Quiet hearth rumble and crackle" },
  { id: "forest", name: "Forest", description: "Gentle wind through leaves" },
] as const;

export type AmbiencePrefs = {
  sound: AmbienceSoundId;
  volume: number; // 0..1
};

export type AmbienceState = {
  status: "stopped" | "loading" | "playing" | "paused";
  sound: AmbienceSoundId;
  volume: number;
  error: string | null;
};

const DEFAULT_PREFS: AmbiencePrefs = {
  sound: "rain",
  volume: 0.45,
};

const FADE_IN_SECONDS = 0.22;
const FADE_OUT_SECONDS = 0.16;

function isValidSoundId(value: unknown): value is AmbienceSoundId {
  return (
    value === "rain" ||
    value === "rain_fire" ||
    value === "brown" ||
    value === "fireplace" ||
    value === "forest"
  );
}

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_PREFS.volume;
  return Math.min(1, Math.max(0, Math.round(value * 100) / 100));
}

export function soundLabel(sound: AmbienceSoundId): string {
  return AMBIENCE_SOUNDS.find((s) => s.id === sound)?.name ?? "Rain";
}

type AudioContextFactory = () => AudioContext | null;
type BufferLoader = (ctx: AudioContext, sound: AmbienceSoundId) => Promise<AudioBuffer>;

function defaultAudioContextFactory(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  return new Ctx();
}

async function defaultBufferLoader(ctx: AudioContext, sound: AmbienceSoundId): Promise<AudioBuffer> {
  const { synthesizeAmbienceBuffer } = await import("./ambience-synth");
  return synthesizeAmbienceBuffer(ctx, sound);
}

type AmbienceOverrideListener = (action: "play" | "pause" | "stop" | "sound") => void;

export class AmbienceController {
  private readonly prefsKey: string;
  private readonly createContext: AudioContextFactory;
  private readonly loadBuffer: BufferLoader;
  private readonly listeners = new Set<() => void>();
  private readonly overrideListeners = new Set<AmbienceOverrideListener>();
  private state: AmbienceState;
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private readonly bufferCache = new Map<AmbienceSoundId, AudioBuffer>();
  private playRequestSeq = 0;

  constructor(options?: {
    scopeId?: string;
    createContext?: AudioContextFactory;
    loadBuffer?: BufferLoader;
  }) {
    this.prefsKey = scoped(FOCUS_STORAGE_KEYS.AMBIENCE, options?.scopeId);
    this.createContext = options?.createContext ?? defaultAudioContextFactory;
    this.loadBuffer = options?.loadBuffer ?? defaultBufferLoader;
    const prefs = this.readPrefs();
    // Never auto-play on startup or reload: restore preferences ONLY.
    this.state = {
      status: "stopped",
      sound: prefs.sound,
      volume: prefs.volume,
      error: null,
    };
  }

  private readPrefs(): AmbiencePrefs {
    if (typeof localStorage === "undefined") return { ...DEFAULT_PREFS };
    try {
      const raw = localStorage.getItem(this.prefsKey);
      if (!raw) return { ...DEFAULT_PREFS };
      const parsed = JSON.parse(raw) as Partial<AmbiencePrefs>;
      return {
        sound: isValidSoundId(parsed.sound) ? parsed.sound : DEFAULT_PREFS.sound,
        volume: typeof parsed.volume === "number" ? clampVolume(parsed.volume) : DEFAULT_PREFS.volume,
      };
    } catch {
      return { ...DEFAULT_PREFS };
    }
  }

  private writePrefs(): void {
    if (typeof localStorage === "undefined") return;
    try {
      const prefs: AmbiencePrefs = { sound: this.state.sound, volume: this.state.volume };
      localStorage.setItem(this.prefsKey, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota errors
    }
  }

  private setState(patch: Partial<AmbienceState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener();
    }
  }

  private emitOverride(action: "play" | "pause" | "stop" | "sound", internal?: boolean): void {
    if (internal) return;
    for (const listener of this.overrideListeners) {
      listener(action);
    }
  }

  onUserOverride(listener: AmbienceOverrideListener): () => void {
    this.overrideListeners.add(listener);
    return () => this.overrideListeners.delete(listener);
  }

  getSnapshot = (): AmbienceState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  setVolume(volume: number): void {
    const next = clampVolume(volume);
    this.setState({ volume: next });
    this.writePrefs();
    if (this.masterGain && this.ctx && this.state.status === "playing") {
      try {
        const now = this.ctx.currentTime;
        this.masterGain.gain.cancelScheduledValues(now);
        this.masterGain.gain.setTargetAtTime(next, now, 0.04);
      } catch {
        // Ignore AudioParam scheduling errors
      }
    }
  }

  async selectSound(sound: AmbienceSoundId, options?: { internal?: boolean }): Promise<void> {
    if (!isValidSoundId(sound)) return;
    const wasPlaying = this.state.status === "playing" || this.state.status === "loading";
    this.setState({ sound, error: null });
    this.writePrefs();
    this.emitOverride("sound", options?.internal);
    if (wasPlaying) {
      await this.play(sound, { internal: options?.internal });
    }
  }

  private stopCurrentSource(fadeOut: boolean): void {
    const source = this.activeSource;
    const gain = this.masterGain;
    const ctx = this.ctx;
    this.activeSource = null;
    if (!source) return;

    if (fadeOut && gain && ctx && ctx.state === "running") {
      try {
        const now = ctx.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(gain.gain.value, now);
        gain.gain.linearRampToValueAtTime(0.0001, now + FADE_OUT_SECONDS);
        source.stop(now + FADE_OUT_SECONDS + 0.02);
        return;
      } catch {
        // Fall through to immediate stop
      }
    }
    try {
      source.stop();
    } catch {
      // Source may already be stopped
    }
    try {
      source.disconnect();
    } catch {
      // Ignore disconnect errors
    }
  }

  /**
   * Starts or resumes ambient audio. Must be invoked from a direct user gesture
   * so browsers permit AudioContext creation/resume without autoplay rejection.
   */
  async play(sound?: AmbienceSoundId, options?: { internal?: boolean }): Promise<boolean> {
    const targetSound = sound && isValidSoundId(sound) ? sound : this.state.sound;
    const reqId = ++this.playRequestSeq;
    this.setState({ sound: targetSound, status: "loading", error: null });
    this.writePrefs();
    this.emitOverride("play", options?.internal);

    try {
      if (!this.ctx || this.ctx.state === "closed" || (this.ctx.state as string) === "interrupted") {
        if (this.ctx && this.ctx.state !== "closed") {
          void this.ctx.close().catch(() => undefined);
        }
        const created = this.createContext();
        if (!created) {
          this.setState({ status: "stopped", error: "Audio playback is unavailable in this browser." });
          return false;
        }
        this.ctx = created;
        this.masterGain = created.createGain();
        this.masterGain.gain.value = 0.0001;
        this.masterGain.connect(created.destination);
        this.bufferCache.clear();

        // Reflect OS interruptions (calls, headphone unplug, mobile lock) honestly
        created.onstatechange = () => {
          if (!this.ctx || this.ctx !== created) return;
          if ((created.state === "suspended" || (created.state as string) === "interrupted") && this.state.status === "playing") {
            this.setState({
              status: "paused",
              error: "Audio was paused by the system. Tap Play to resume.",
            });
          }
        };
      }

      if (this.ctx.state !== "running") {
        await this.ctx.resume();
        if (reqId !== this.playRequestSeq || !this.ctx) return false;
      }
      if ((this.ctx.state as string) !== "running") {
        this.stopCurrentSource(false);
        this.setState({
          status: "stopped",
          error: "Playback was blocked. Tap Play to start audio.",
        });
        return false;
      }

      let buffer = this.bufferCache.get(targetSound);
      if (!buffer) {
        buffer = await this.loadBuffer(this.ctx, targetSound);
        if (reqId !== this.playRequestSeq || !this.ctx) return false;
        this.bufferCache.set(targetSound, buffer);
      }

      // Abort if user stopped or started a newer request while buffer was building
      if (reqId !== this.playRequestSeq || !this.ctx || !this.masterGain) {
        return false;
      }

      this.stopCurrentSource(false);

      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      source.connect(this.masterGain);

      const now = this.ctx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setValueAtTime(0.0001, now);
      this.masterGain.gain.linearRampToValueAtTime(Math.max(0.0001, this.state.volume), now + FADE_IN_SECONDS);

      source.start(now);
      this.activeSource = source;
      this.setState({ status: "playing", error: null });
      return true;
    } catch {
      if (reqId === this.playRequestSeq) {
        this.stopCurrentSource(false);
        this.setState({
          status: "stopped",
          error: "Could not start audio. Tap Play to try again.",
        });
      }
      return false;
    }
  }

  pause(options?: { internal?: boolean }): void {
    this.playRequestSeq++;
    this.emitOverride("pause", options?.internal);
    if (this.state.status !== "playing" && this.state.status !== "loading") return;
    this.stopCurrentSource(true);
    this.setState({ status: "paused", error: null });
  }

  stop(options?: { internal?: boolean }): void {
    this.playRequestSeq++;
    this.emitOverride("stop", options?.internal);
    this.stopCurrentSource(true);
    this.setState({ status: "stopped", error: null });
  }

  async toggle(sound?: AmbienceSoundId): Promise<void> {
    if (this.state.status === "playing" || this.state.status === "loading") {
      this.pause();
    } else {
      await this.play(sound);
    }
  }

  /**
   * Immediately silences playback and tears down AudioContext on sign-out/workspace reset.
   */
  stopAndClearForSignOut(): void {
    this.playRequestSeq++;
    this.stopCurrentSource(false);
    const oldCtx = this.ctx;
    this.ctx = null;
    this.masterGain = null;
    this.bufferCache.clear();
    if (oldCtx && oldCtx.state !== "closed") {
      void oldCtx.close().catch(() => undefined);
    }
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(this.prefsKey);
      } catch {
        // Ignore storage errors
      }
    }
    this.setState({
      status: "stopped",
      sound: DEFAULT_PREFS.sound,
      volume: DEFAULT_PREFS.volume,
      error: null,
    });
  }
}

let singleton: AmbienceController | null = null;
let lifecycleWired = false;

export function getAmbienceController(): AmbienceController {
  if (!singleton) {
    singleton = new AmbienceController();
  }
  if (!lifecycleWired) {
    lifecycleWired = true;
    registerFocusLifecycleHooks({
      onBeforeStopForSignOut: () => {
        singleton?.stopAndClearForSignOut();
      },
    });
  }
  return singleton;
}

export function useAmbienceState(): AmbienceState {
  const controller = getAmbienceController();
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}
