import { useEffect, useState, useSyncExternalStore } from "react";
import { haptic } from "../../utils/haptics";
import { dateKey } from "../pages/navigation";
import { scoped } from "../sync/scope";
import {
  DEFAULT_FOCUS_PREFS,
  type DeepWorkAppliedState,
  FOCUS_STORAGE_KEYS,
  type FocusPrefs,
  type FocusSession,
  type FocusSessionContext,
  isValidDurationMinutes,
} from "./types";

type ClockFn = () => number;

type BroadcastPayload = {
  type: "sync";
  sender: string;
  session: FocusSession | null;
  prefs?: FocusPrefs;
};

type CompletionClaim = {
  sessionId: string;
  tabId: string;
  at: number;
};

export type FocusStateSnapshot = {
  session: FocusSession | null;
  prefs: FocusPrefs;
};

type FocusLifecycleHooks = {
  onBeforeStopForSignOut?: () => void;
  onSessionEnded?: (session: FocusSession, reason: "completed" | "cancelled") => void;
};

const lifecycleHooks = new Set<FocusLifecycleHooks>();

export function registerFocusLifecycleHooks(hooks: FocusLifecycleHooks): () => void {
  lifecycleHooks.add(hooks);
  return () => lifecycleHooks.delete(hooks);
}

/**
 * Computes actual elapsed milliseconds for a session at wall-clock time `now`,
 * excluding paused spans and clamping negative clock skew to 0.
 */
export function computeElapsedMs(session: FocusSession, now: number): number {
  const base = Number.isFinite(session.accumulatedMs) ? Math.max(0, session.accumulatedMs) : 0;
  if (session.status === "running" && session.resumedAt !== null) {
    const delta = Math.max(0, now - session.resumedAt);
    return Math.min(session.plannedMs, base + delta);
  }
  return Math.min(session.plannedMs, base);
}

export function computeRemainingMs(session: FocusSession, now: number): number {
  if (session.status === "completed") {
    return session.endedEarly ? Math.max(0, session.plannedMs - computeElapsedMs(session, now)) : 0;
  }
  return Math.max(0, session.plannedMs - computeElapsedMs(session, now));
}

export function computeProgressRatio(session: FocusSession, now: number): number {
  if (session.plannedMs <= 0) return 1;
  return Math.min(1, Math.max(0, computeElapsedMs(session, now) / session.plannedMs));
}

export function computeWholeMinutes(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  return Math.floor(elapsedMs / 60_000);
}

/**
 * Formats remaining time as tabular MM:SS (or H:MM:SS if >= 60 minutes).
 * Uses Math.ceil on positive remaining ms so a 25:00 timer starts at 25:00
 * and counts cleanly down to 00:01 -> 00:00.
 */
export function formatTimerClock(remainingMs: number): string {
  const safeMs = Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : 0;
  const totalSeconds = safeMs === 0 ? 0 : Math.ceil(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatElapsedHuman(elapsedMs: number): string {
  const safeMs = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) {
    return `${seconds} sec`;
  }
  if (seconds === 0) {
    return `${minutes} min`;
  }
  return `${minutes} min ${seconds} sec`;
}

export function expectedNaturalEndAt(session: FocusSession): number | null {
  if (session.status !== "running" || session.resumedAt === null) return null;
  const remainingAtResume = Math.max(0, session.plannedMs - Math.max(0, session.accumulatedMs));
  return session.resumedAt + remainingAtResume;
}

function isValidSession(raw: unknown): raw is FocusSession {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Partial<FocusSession>;
  return (
    typeof s.id === "string" &&
    s.id.length > 0 &&
    typeof s.version === "number" &&
    Number.isFinite(s.version) &&
    (s.status === "running" || s.status === "paused" || s.status === "completed") &&
    isValidDurationMinutes(s.plannedMinutes) &&
    typeof s.plannedMs === "number" &&
    s.plannedMs > 0 &&
    typeof s.startedAt === "number" &&
    Number.isFinite(s.startedAt) &&
    typeof s.accumulatedMs === "number" &&
    Number.isFinite(s.accumulatedMs)
  );
}

function isValidPrefs(raw: unknown): raw is FocusPrefs {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as Partial<FocusPrefs>;
  return isValidDurationMinutes(p.lastDurationMinutes) && typeof p.chimeEnabled === "boolean";
}

function playSubtleCompletionChime(): void {
  if (typeof window === "undefined") return;
  const Ctx =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return;
  try {
    const ctx = new Ctx();
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {
        void ctx.close().catch(() => undefined);
      });
    }
    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.gain.linearRampToValueAtTime(0.11, now + 0.03);
    master.gain.exponentialRampToValueAtTime(0.0001, now + 1.1);
    master.connect(ctx.destination);

    // Warm, quiet fifth interval (E5 -> B5)
    const tones = [
      { freq: 659.25, start: 0, end: 0.7 },
      { freq: 987.77, start: 0.14, end: 1.05 },
    ];
    for (const tone of tones) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(tone.freq, now + tone.start);
      gain.gain.setValueAtTime(0.0001, now + tone.start);
      gain.gain.linearRampToValueAtTime(0.5, now + tone.start + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + tone.end);
      osc.connect(gain);
      gain.connect(master);
      osc.start(now + tone.start);
      osc.stop(now + tone.end + 0.04);
    }
    window.setTimeout(() => {
      void ctx.close().catch(() => undefined);
    }, 1250);
  } catch {
    // Autoplay or audio hardware errors are non-fatal for timer completion
  }
}

export class FocusTimerController {
  private readonly tabId: string;
  private readonly clock: ClockFn;
  private readonly storageKey: string;
  private readonly prefsKey: string;
  private readonly claimKey: string;
  private readonly channelName: string;
  private readonly listeners = new Set<() => void>();
  private snapshot: FocusStateSnapshot;
  private completionTimeout: ReturnType<typeof setTimeout> | null = null;
  private channel: BroadcastChannel | null = null;
  private attached = false;
  private memoryOnly = false;
  private readonly playChimeFn: () => void;

  constructor(options?: {
    clock?: ClockFn;
    scopeId?: string;
    tabId?: string;
    playChime?: () => void;
    attachWindow?: boolean;
    deferInitialCheck?: boolean;
  }) {
    this.clock = options?.clock ?? (() => Date.now());
    this.tabId =
      options?.tabId ??
      (typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `tab-${Math.random().toString(36).slice(2)}`);
    this.storageKey = scoped(FOCUS_STORAGE_KEYS.SESSION, options?.scopeId);
    this.prefsKey = scoped(FOCUS_STORAGE_KEYS.PREFS, options?.scopeId);
    this.claimKey = scoped(FOCUS_STORAGE_KEYS.CLAIM, options?.scopeId);
    this.channelName = scoped("sp:focus:channel", options?.scopeId);
    this.playChimeFn = options?.playChime ?? playSubtleCompletionChime;

    this.snapshot = {
      session: this.readSessionFromStorage(),
      prefs: this.readPrefsFromStorage(),
    };

    if (options?.attachWindow !== false && typeof window !== "undefined") {
      this.attach();
    }
    if (options?.deferInitialCheck) queueMicrotask(() => this.reconcile(false));
    else this.reconcile(false);
  }

  private attach(): void {
    if (this.attached || typeof window === "undefined") return;
    this.attached = true;

    window.addEventListener("storage", this.handleStorage);
    document.addEventListener("visibilitychange", this.handleVisibility);
    window.addEventListener("focus", this.handleWindowFocus);

    if (typeof BroadcastChannel !== "undefined") {
      try {
        this.channel = new BroadcastChannel(this.channelName);
        this.channel.onmessage = (event: MessageEvent<BroadcastPayload>) => {
          const payload = event.data;
          if (payload?.type !== "sync" || payload.sender === this.tabId) return;
          // A delayed message may refer to an already dismissed or replaced session.
          this.syncFromStorage();
        };
      } catch {
        this.channel = null;
      }
    }
  }

  destroy(): void {
    this.clearCompletionSchedule();
    if (this.attached && typeof window !== "undefined") {
      window.removeEventListener("storage", this.handleStorage);
      document.removeEventListener("visibilitychange", this.handleVisibility);
      window.removeEventListener("focus", this.handleWindowFocus);
      this.attached = false;
    }
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
  }

  private handleStorage = (event: StorageEvent): void => {
    if (event.key === this.storageKey || event.key === this.prefsKey) {
      this.syncFromStorage();
    }
  };

  private syncFromStorage(): void {
    if (this.memoryOnly || typeof localStorage === "undefined") return;
    this.applyIncoming(this.readSessionFromStorage(), this.readPrefsFromStorage());
  }

  private handleVisibility = (): void => {
    if (typeof document !== "undefined" && !document.hidden) {
      this.reconcile(true);
    }
  };

  private handleWindowFocus = (): void => {
    this.reconcile(true);
  };

  private applyIncoming(nextSession: FocusSession | null, nextPrefs?: FocusPrefs): void {
    const current = this.snapshot.session;
    let resolvedSession = nextSession;
    // Prevent stale out-of-order broadcasts for the same session id from rolling back newer state.
    if (current && nextSession && current.id === nextSession.id && nextSession.version < current.version) {
      resolvedSession = current;
    }
    const resolvedPrefs = nextPrefs ?? this.snapshot.prefs;
    const changed =
      JSON.stringify(this.snapshot.session) !== JSON.stringify(resolvedSession) ||
      JSON.stringify(this.snapshot.prefs) !== JSON.stringify(resolvedPrefs);
    if (!changed) return;
    this.snapshot = { session: resolvedSession, prefs: resolvedPrefs };
    this.scheduleCompletionCheck();
    this.emitFocusStateEvent();
    this.notify();
  }

  private readSessionFromStorage(): FocusSession | null {
    if (typeof localStorage === "undefined") return null;
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return isValidSession(parsed) ? parsed : null;
    } catch {
      return this.snapshot?.session ?? null;
    }
  }

  private readPrefsFromStorage(): FocusPrefs {
    if (typeof localStorage === "undefined") return { ...DEFAULT_FOCUS_PREFS };
    try {
      const raw = localStorage.getItem(this.prefsKey);
      if (!raw) return { ...DEFAULT_FOCUS_PREFS };
      const parsed = JSON.parse(raw);
      return isValidPrefs(parsed) ? parsed : { ...DEFAULT_FOCUS_PREFS };
    } catch {
      return { ...DEFAULT_FOCUS_PREFS };
    }
  }

  private writeSessionToStorage(session: FocusSession | null): void {
    if (typeof localStorage === "undefined") return;
    try {
      if (session) {
        localStorage.setItem(this.storageKey, JSON.stringify(session));
      } else {
        localStorage.removeItem(this.storageKey);
      }
      this.memoryOnly = false;
    } catch {
      this.memoryOnly = true;
    }
  }

  private writePrefsToStorage(prefs: FocusPrefs): void {
    if (typeof localStorage === "undefined") return;
    try {
      localStorage.setItem(this.prefsKey, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota errors
    }
  }

  private broadcast(): void {
    if (!this.channel) return;
    try {
      const payload: BroadcastPayload = {
        type: "sync",
        sender: this.tabId,
        session: this.snapshot.session,
        prefs: this.snapshot.prefs,
      };
      this.channel.postMessage(payload);
    } catch {
      // Ignore closed channel
    }
  }

  private emitFocusStateEvent(): void {
    if (typeof window === "undefined") return;
    const status = this.snapshot.session?.status ?? "idle";
    window.dispatchEvent(new CustomEvent("sp-focus-state", { detail: { status, session: this.snapshot.session } }));
  }

  private claimSingleCompletion(sessionId: string): boolean {
    if (typeof localStorage === "undefined") return true;
    try {
      const existingRaw = localStorage.getItem(this.claimKey);
      if (existingRaw) {
        const existing = JSON.parse(existingRaw) as Partial<CompletionClaim>;
        if (existing.sessionId === sessionId) {
          return existing.tabId === this.tabId;
        }
      }
      const claim: CompletionClaim = { sessionId, tabId: this.tabId, at: this.clock() };
      localStorage.setItem(this.claimKey, JSON.stringify(claim));
      const verifyRaw = localStorage.getItem(this.claimKey);
      if (!verifyRaw) return true;
      const verified = JSON.parse(verifyRaw) as Partial<CompletionClaim>;
      return verified.sessionId === sessionId && verified.tabId === this.tabId;
    } catch {
      return true;
    }
  }

  private commit(nextSession: FocusSession | null, nextPrefs = this.snapshot.prefs): void {
    this.snapshot = { session: nextSession, prefs: nextPrefs };
    this.writeSessionToStorage(nextSession);
    this.writePrefsToStorage(nextPrefs);
    this.scheduleCompletionCheck();
    this.broadcast();
    this.emitFocusStateEvent();
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private clearCompletionSchedule(): void {
    if (this.completionTimeout !== null) {
      clearTimeout(this.completionTimeout);
      this.completionTimeout = null;
    }
  }

  private scheduleCompletionCheck(): void {
    this.clearCompletionSchedule();
    const session = this.snapshot.session;
    if (session?.status !== "running") return;
    const remaining = computeRemainingMs(session, this.clock());
    // Cap timeout delay at 60s to remain resilient across laptop sleep / clock adjustments
    const delay = Math.min(60_000, Math.max(25, remaining + 15));
    this.completionTimeout = setTimeout(() => {
      this.reconcile(true);
    }, delay);
  }

  getSnapshot = (): FocusStateSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  now = (): number => this.clock();

  private commitPrefs(nextPrefs: FocusPrefs): void {
    this.snapshot = { ...this.snapshot, prefs: nextPrefs };
    this.writePrefsToStorage(nextPrefs);
    this.broadcast();
    this.notify();
  }

  setPreferredDuration(minutes: number): boolean {
    if (!isValidDurationMinutes(minutes)) return false;
    const nextPrefs: FocusPrefs = { ...this.snapshot.prefs, lastDurationMinutes: minutes };
    this.commitPrefs(nextPrefs);
    return true;
  }

  setChimeEnabled(enabled: boolean): void {
    const nextPrefs: FocusPrefs = { ...this.snapshot.prefs, chimeEnabled: enabled };
    this.commitPrefs(nextPrefs);
  }

  /**
   * Starts a new focus session if none is currently running or paused.
   * If a running or paused session already exists, returns it unchanged so
   * reopening the focus UI never silently resets or reassigns an active session.
   */
  start(minutes: number, context?: FocusSessionContext, deepWork?: DeepWorkAppliedState): FocusSession | null {
    if (!isValidDurationMinutes(minutes)) return null;
    this.syncFromStorage();
    const current = this.snapshot.session;
    if (current && (current.status === "running" || current.status === "paused")) {
      return current;
    }
    const now = this.clock();
    const id =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `focus-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const session: FocusSession = {
      id,
      version: 1,
      status: "running",
      plannedMinutes: minutes,
      plannedMs: minutes * 60_000,
      startedAt: now,
      resumedAt: now,
      accumulatedMs: 0,
      completedAt: null,
      completedDateKey: null,
      endedEarly: false,
      sourcePageId: context?.sourcePageId,
      categoryId: context?.categoryId,
      goalId: context?.goalId,
      taskId: context?.taskId,
      taskTitle: context?.taskTitle,
      deepWork,
    };
    const nextPrefs: FocusPrefs = { ...this.snapshot.prefs, lastDurationMinutes: minutes };
    this.commit(session, nextPrefs);
    return session;
  }

  pause(): FocusSession | null {
    const current = this.snapshot.session;
    if (current?.status !== "running") return current;
    const now = this.clock();
    const elapsed = computeElapsedMs(current, now);
    if (elapsed >= current.plannedMs) {
      return this.completeNatural(current, now, true);
    }
    const next: FocusSession = {
      ...current,
      version: current.version + 1,
      status: "paused",
      accumulatedMs: elapsed,
      resumedAt: null,
    };
    this.commit(next);
    return next;
  }

  resume(): FocusSession | null {
    const current = this.snapshot.session;
    if (current?.status !== "paused") return current;
    const now = this.clock();
    const next: FocusSession = {
      ...current,
      version: current.version + 1,
      status: "running",
      resumedAt: now,
    };
    this.commit(next);
    return next;
  }

  /**
   * Ends an active session early and transitions to the completed summary with
   * actual elapsed time so the user can inspect or log completed whole minutes.
   */
  finishEarly(): FocusSession | null {
    const current = this.snapshot.session;
    if (!current || (current.status !== "running" && current.status !== "paused")) return current;
    const now = this.clock();
    const elapsed = computeElapsedMs(current, now);
    if (elapsed >= current.plannedMs) return this.completeNatural(current, now, true);
    const completed: FocusSession = {
      ...current,
      version: current.version + 1,
      status: "completed",
      accumulatedMs: elapsed,
      resumedAt: null,
      completedAt: now,
      completedDateKey: dateKey(new Date(now)),
      endedEarly: elapsed < current.plannedMs,
    };
    this.commit(completed);
    for (const hooks of lifecycleHooks) {
      hooks.onSessionEnded?.(completed, "completed");
    }
    if (typeof window !== "undefined") {
      haptic("success");
      window.dispatchEvent(new CustomEvent("sp-focus-completed", { detail: { session: completed } }));
    }
    return completed;
  }

  /**
   * Discards an active session without goal credit.
   */
  cancel(): void {
    const current = this.snapshot.session;
    if (!current) return;
    this.commit(null);
    for (const hooks of lifecycleHooks) {
      hooks.onSessionEnded?.(current, "cancelled");
    }
  }

  /**
   * Clears a completed summary so the user can return to idle setup.
   */
  dismissCompleted(): void {
    const current = this.snapshot.session;
    if (current?.status !== "completed") return;
    this.commit(null);
  }

  /**
   * Patches metadata on the current session (e.g., logging state in 8C or Deep Work override flags in 8D).
   */
  updateSession(sessionId: string, updater: (session: FocusSession) => FocusSession): FocusSession | null {
    const current = this.snapshot.session;
    if (!current || current.id !== sessionId) return null;
    const updated = updater(current);
    const next: FocusSession = {
      ...updated,
      version: current.version + 1,
    };
    this.commit(next);
    return next;
  }

  /**
   * Checks whether a running session has reached or passed its planned duration
   * (including after background throttling, tab sleep, or reload).
   */
  reconcile(allowSideEffects = true): FocusSession | null {
    this.syncFromStorage();
    const current = this.snapshot.session;
    if (current?.status !== "running") {
      this.clearCompletionSchedule();
      return current;
    }
    const now = this.clock();
    const remaining = computeRemainingMs(current, now);
    if (remaining <= 0) {
      return this.completeNatural(current, now, allowSideEffects);
    }
    this.scheduleCompletionCheck();
    return current;
  }

  private completeNatural(current: FocusSession, now: number, allowSideEffects: boolean): FocusSession {
    // Re-read storage right before transitioning so two tabs finishing together
    // don't both fire completion side effects.
    const latest = this.memoryOnly ? null : this.readSessionFromStorage();
    if (latest && latest.id === current.id && latest.status === "completed") {
      this.snapshot = { ...this.snapshot, session: latest };
      this.clearCompletionSchedule();
      this.emitFocusStateEvent();
      this.notify();
      return latest;
    }

    const naturalEnd = expectedNaturalEndAt(current) ?? now;
    const completedAt = Math.min(now, Math.max(current.startedAt, naturalEnd));
    const completed: FocusSession = {
      ...current,
      version: current.version + 1,
      status: "completed",
      accumulatedMs: current.plannedMs,
      resumedAt: null,
      completedAt,
      completedDateKey: dateKey(new Date(completedAt)),
      endedEarly: false,
    };
    this.commit(completed);

    const wonClaim = this.claimSingleCompletion(completed.id);
    if (wonClaim) {
      for (const hooks of lifecycleHooks) {
        hooks.onSessionEnded?.(completed, "completed");
      }
      if (allowSideEffects) {
        if (this.snapshot.prefs.chimeEnabled) {
          this.playChimeFn();
        }
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("sp-focus-completed", { detail: { session: completed } }));
        }
      }
    }
    return completed;
  }

  /**
   * Immediately halts any running focus session and clears workspace focus keys.
   * Called on account sign-out and workspace switch so no timer leaks across workspaces.
   */
  stopAndClearForWorkspaceReset(): void {
    for (const hooks of lifecycleHooks) {
      hooks.onBeforeStopForSignOut?.();
    }
    this.clearCompletionSchedule();
    this.snapshot = { session: null, prefs: { ...DEFAULT_FOCUS_PREFS } };
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(this.storageKey);
        localStorage.removeItem(this.prefsKey);
        localStorage.removeItem(this.claimKey);
      } catch {
        // Ignore storage errors
      }
    }
    this.broadcast();
    this.emitFocusStateEvent();
    this.notify();
  }
}

let singleton: FocusTimerController | null = null;

export function getFocusController(): FocusTimerController {
  if (!singleton) {
    singleton = new FocusTimerController({ deferInitialCheck: true });
  }
  return singleton;
}

export function stopFocusRuntimeForSignOut(): void {
  if (singleton) {
    singleton.stopAndClearForWorkspaceReset();
  } else {
    for (const hooks of lifecycleHooks) {
      hooks.onBeforeStopForSignOut?.();
    }
  }
}

export function useFocusState(): FocusStateSnapshot {
  const controller = getFocusController();
  return useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
}

/**
 * Isolated display clock hook for visible timer UI ONLY.
 * Never subscribes EditorPage or CodeMirror, and pauses ticks when hidden.
 */
export function useFocusDisplayNow(active: boolean): number {
  const controller = getFocusController();
  const [now, setNow] = useState(() => controller.now());

  useEffect(() => {
    setNow(controller.now());
    if (!active) return;

    let timer: ReturnType<typeof setInterval> | null = null;
    const sync = () => {
      controller.reconcile(true);
      setNow(controller.now());
    };
    const startLoop = () => {
      if (timer !== null) clearInterval(timer);
      if (typeof document !== "undefined" && document.hidden) return;
      timer = setInterval(sync, 250);
    };
    const onVisibility = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        sync();
        startLoop();
      } else if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    startLoop();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      if (timer !== null) clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, controller]);

  return now;
}
