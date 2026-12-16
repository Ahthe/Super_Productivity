import { getDefaultStore } from "jotai";
import { focusModeAtom, type FocusMode } from "../../utils/hooks/use-focus-mode";
import { scoped } from "../sync/scope";
import { getAmbienceController, type AmbienceController } from "./ambience-engine";
import {
  getFocusController,
  registerFocusLifecycleHooks,
  type FocusTimerController,
} from "./timer-engine";
import {
  FOCUS_STORAGE_KEYS,
  isValidDurationMinutes,
  type AmbienceSoundId,
  type DeepWorkAppliedState,
  type FocusSession,
  type FocusSessionContext,
} from "./types";

export type DeepWorkAmbienceChoice = AmbienceSoundId | "off";

export type DeepWorkPresetConfig = {
  durationMinutes: number;
  ambience: DeepWorkAmbienceChoice;
  enableFocusMode: boolean;
  goalId?: string;
};

export const DEEP_WORK_PRESET_MINUTES = [45, 60, 90] as const;

export const DEFAULT_DEEP_WORK_CONFIG: DeepWorkPresetConfig = {
  durationMinutes: 60,
  ambience: "rain",
  enableFocusMode: true,
};

function isValidAmbienceChoice(value: unknown): value is DeepWorkAmbienceChoice {
  return value === "off" || value === "rain" || value === "brown" || value === "fireplace" || value === "forest";
}

function configKey(scopeId?: string): string {
  return scoped(FOCUS_STORAGE_KEYS.DEEP_WORK, scopeId);
}

export function readDeepWorkConfig(scopeId?: string): DeepWorkPresetConfig {
  if (typeof localStorage === "undefined") return { ...DEFAULT_DEEP_WORK_CONFIG };
  try {
    const raw = localStorage.getItem(configKey(scopeId));
    if (!raw) return { ...DEFAULT_DEEP_WORK_CONFIG };
    const parsed = JSON.parse(raw) as Partial<DeepWorkPresetConfig>;
    return {
      durationMinutes: isValidDurationMinutes(parsed.durationMinutes)
        ? parsed.durationMinutes
        : DEFAULT_DEEP_WORK_CONFIG.durationMinutes,
      ambience: isValidAmbienceChoice(parsed.ambience) ? parsed.ambience : DEFAULT_DEEP_WORK_CONFIG.ambience,
      enableFocusMode:
        typeof parsed.enableFocusMode === "boolean"
          ? parsed.enableFocusMode
          : DEFAULT_DEEP_WORK_CONFIG.enableFocusMode,
      goalId: typeof parsed.goalId === "string" ? parsed.goalId : undefined,
    };
  } catch {
    return { ...DEFAULT_DEEP_WORK_CONFIG };
  }
}

export function saveDeepWorkConfig(config: DeepWorkPresetConfig, scopeId?: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(configKey(scopeId), JSON.stringify(config));
  } catch {
    // Ignore storage quota errors
  }
}

let internalFocusModeMutation = false;
let deepWorkLifecycleWired = false;
// Audio belongs to the tab that started playback, unlike the shared timer.
const audioOwners = new WeakMap<AmbienceController, string>();

/**
 * Restores Focus Mode and stops ambience when a Deep Work session ends or cancels,
 * strictly respecting any manual user overrides made after Begin.
 */
export function restoreDeepWorkEffects(
  session: FocusSession,
  deps?: {
    store?: ReturnType<typeof getDefaultStore>;
    ambience?: AmbienceController;
  },
): void {
  const dw = session.deepWork;
  if (!dw) return;
  const store = deps?.store ?? getDefaultStore();
  const ambience = deps?.ambience ?? getAmbienceController();

  if (dw.appliedFocusMode && !dw.focusModeOverridden) {
    internalFocusModeMutation = true;
    try {
      store.set(focusModeAtom, dw.priorFocusMode);
    } finally {
      internalFocusModeMutation = false;
    }
  }

  stopOwnedAudio(session, ambience);
}

function stopOwnedAudio(session: FocusSession, ambience: AmbienceController) {
  if (audioOwners.get(ambience) !== session.id) return;
  audioOwners.delete(ambience);
  if (!session.deepWork?.ambienceOverridden) ambience.stop({ internal: true });
}

export function ensureDeepWorkLifecycleHooks(deps?: {
  focus?: FocusTimerController;
  ambience?: AmbienceController;
  store?: ReturnType<typeof getDefaultStore>;
}): () => void {
  const focus = deps?.focus ?? getFocusController();
  const ambience = deps?.ambience ?? getAmbienceController();
  const store = deps?.store ?? getDefaultStore();

  const unsubFocusMode = store.sub(focusModeAtom, () => {
    if (internalFocusModeMutation) return;
    const active = focus.getSnapshot().session;
    if (
      active &&
      (active.status === "running" || active.status === "paused") &&
      active.deepWork?.appliedFocusMode &&
      !active.deepWork.focusModeOverridden
    ) {
      focus.updateSession(active.id, (prev) => ({
        ...prev,
        deepWork: prev.deepWork ? { ...prev.deepWork, focusModeOverridden: true } : undefined,
      }));
    }
  });

  let previous = focus.getSnapshot().session;
  const unsubSession = focus.subscribe(() => {
    const next = focus.getSnapshot().session;
    if (previous && (next?.id !== previous.id || next.status === "completed")) {
      stopOwnedAudio(previous, ambience);
    }
    previous = next;
  });

  const unsubAmbience = ambience.onUserOverride(() => {
    audioOwners.delete(ambience);
    const active = focus.getSnapshot().session;
    if (
      active &&
      (active.status === "running" || active.status === "paused") &&
      active.deepWork?.startedAmbience &&
      !active.deepWork.ambienceOverridden
    ) {
      focus.updateSession(active.id, (prev) => ({
        ...prev,
        deepWork: prev.deepWork ? { ...prev.deepWork, ambienceOverridden: true } : undefined,
      }));
    }
  });

  const unsubLifecycle = registerFocusLifecycleHooks({
    onSessionEnded: (session) => {
      restoreDeepWorkEffects(session, { store, ambience });
    },
    onBeforeStopForSignOut: () => {
      const active = focus.getSnapshot().session;
      if (active && active.status !== "completed") restoreDeepWorkEffects(active, { store, ambience });
      if (typeof localStorage !== "undefined") {
        try {
          localStorage.removeItem(configKey());
        } catch {
          // Ignore storage errors
        }
      }
    },
  });

  return () => {
    unsubSession();
    unsubFocusMode();
    unsubAmbience();
    unsubLifecycle();
  };
}

export function ensureSingletonHooks(): void {
  if (deepWorkLifecycleWired) return;
  deepWorkLifecycleWired = true;
  ensureDeepWorkLifecycleHooks();
}

export type BeginDeepWorkResult = {
  session: FocusSession | null;
  audioWarning: string | null;
};

/**
 * Applies selected Deep Work preset effects (Focus Mode + optional Ambience)
 * and starts the session. Never hijacks independently playing ambience; if audio
 * fails, the timer still starts and returns a gentle warning.
 */
export async function beginDeepWorkSession(options: {
  config: DeepWorkPresetConfig;
  context?: FocusSessionContext;
  scopeId?: string;
  focus?: FocusTimerController;
  ambience?: AmbienceController;
  store?: ReturnType<typeof getDefaultStore>;
}): Promise<BeginDeepWorkResult> {
  if (!options.focus && !options.ambience && !options.store) {
    ensureSingletonHooks();
  }
  const focus = options.focus ?? getFocusController();
  const ambience = options.ambience ?? getAmbienceController();
  const store = options.store ?? getDefaultStore();
  const { config } = options;

  if (!isValidDurationMinutes(config.durationMinutes)) {
    return { session: null, audioWarning: null };
  }

  // If a session is already running or paused, never reset or overwrite it.
  const existing = focus.reconcile();
  if (existing && (existing.status === "running" || existing.status === "paused")) {
    return { session: existing, audioWarning: null };
  }

  saveDeepWorkConfig(config, options.scopeId);

  const priorFocusMode: FocusMode = store.get(focusModeAtom);
  let appliedFocusMode = false;
  if (config.enableFocusMode && priorFocusMode !== "on") {
    internalFocusModeMutation = true;
    try {
      store.set(focusModeAtom, "on");
      appliedFocusMode = true;
    } finally {
      internalFocusModeMutation = false;
    }
  }

  const audioStatus = ambience.getSnapshot().status;
  const startedAmbience = config.ambience !== "off" && audioStatus !== "playing" && audioStatus !== "loading";
  const deepWorkState: DeepWorkAppliedState = {
    appliedFocusMode,
    priorFocusMode,
    startedAmbience,
    ambienceSound: startedAmbience && config.ambience !== "off" ? config.ambience : undefined,
  };

  const mergedContext: FocusSessionContext = {
    ...options.context,
    goalId: config.goalId,
  };

  const session = focus.start(config.durationMinutes, mergedContext, deepWorkState);
  if (!session || !startedAmbience || config.ambience === "off") return { session, audioWarning: null };

  // Claim the timer before awaiting audio so Cancel or sign-out can stop a pending load.
  audioOwners.set(ambience, session.id);
  const ok = await ambience.play(config.ambience, { internal: true });
  let audioWarning: string | null = null;
  if (!ok && audioOwners.get(ambience) === session.id) {
    audioOwners.delete(ambience);
    audioWarning = ambience.getSnapshot().error ?? "Could not start ambient audio. Timer is running silently.";
  }
  return { session: focus.getSnapshot().session, audioWarning };
}
