import { useCallback, useEffect, useState } from "react";
import { getDefaultStore } from "jotai";
import { toast } from "sonner";
import { documentsAtom, activeDocumentIndexAtom, saveStatusAtom } from "../atoms/multi-document";
import { hasDirtySyncMarkers } from "../../features/pages/repository";
import { syncStateAtom } from "../../features/sync/engine";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

export type PwaRestoreCheckpoint = {
  docId?: string;
  scrollTop: number;
  selectionAnchor: number;
  selectionHead: number;
  savedAt: number;
};

export const PWA_RESTORE_KEY = "sp:pwa-restore";
const TYPING_QUIET_MS = 2200;
const IDLE_RETRY_MS = 2500;
const ACTIVATION_FALLBACK_MS = 3000;
const UPDATE_TOAST_ID = "sp-pwa-update";

function isRunningStandalone(): boolean {
  if (typeof window === "undefined") return false;
  if (window.matchMedia?.("(display-mode: standalone)").matches) return true;
  if ((window.navigator as { standalone?: boolean }).standalone === true) return true;
  return false;
}

function getManualInstallHelp(): string | null {
  if (typeof navigator === "undefined") return null;
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return "Tap the Share button in Safari, then choose “Add to Home Screen”.";
  }
  if (/Android/i.test(ua)) {
    return "Open your browser menu (⋮) and choose “Add to Home screen” or “Install app”.";
  }
  return "Use your browser's address bar or menu to choose “Install Super Productivity”.";
}

function captureEditorCheckpoint(): void {
  if (typeof window === "undefined" || typeof sessionStorage === "undefined") return;
  try {
    const store = getDefaultStore();
    const docs = store.get(documentsAtom);
    const idx = store.get(activeDocumentIndexAtom);
    const activeDoc = docs[idx] ?? docs[0];
    const scroller = document.querySelector<HTMLElement>(".cm-scroller");
    const scrollTop = scroller ? Math.round(scroller.scrollTop) : 0;
    const cmState = (
      window as unknown as { __SP_ACTIVE_SELECTION__?: { anchor: number; head: number } }
    ).__SP_ACTIVE_SELECTION__;
    const checkpoint: PwaRestoreCheckpoint = {
      docId: activeDoc?.id,
      scrollTop,
      selectionAnchor: cmState?.anchor ?? 0,
      selectionHead: cmState?.head ?? 0,
      savedAt: Date.now(),
    };
    sessionStorage.setItem(PWA_RESTORE_KEY, JSON.stringify(checkpoint));
  } catch {
    // Non-fatal: reload proceeds without scroll/selection restoration
  }
}

export function consumeEditorCheckpoint(docId?: string): PwaRestoreCheckpoint | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(PWA_RESTORE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PwaRestoreCheckpoint;
    // Discard stale checkpoints (>60s)
    if (!parsed || typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > 60000) {
      sessionStorage.removeItem(PWA_RESTORE_KEY);
      return null;
    }
    if (docId && parsed.docId && parsed.docId !== docId) return null;
    sessionStorage.removeItem(PWA_RESTORE_KEY);
    return parsed;
  } catch {
    sessionStorage.removeItem(PWA_RESTORE_KEY);
    return null;
  }
}

/**
 * Module-scoped singleton Service Worker lifecycle controller.
 * Survives route transitions (e.g., `/` <-> `/landing`) without duplicate registrations
 * or detached event listeners, and strictly guards reloads against active editing,
 * unsaved local state, storage errors, and pending sync/recovery work.
 */
class PwaLifecycleController {
  private initialized = false;
  private lastRefresh = 0;
  private firstInteraction = false;
  private registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
  private waitingWorker: ServiceWorker | null = null;
  private controllerActivatedPendingReload = false;
  private userRequestedUpdate = false;
  private automaticActivation = false;
  private reloading = false;
  private promptedUpdateKey: string | null = null;
  private lastEditorInputAt = 0;
  private composing = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private activationTimer: ReturnType<typeof setTimeout> | null = null;
  private activationPollTimer: ReturnType<typeof setInterval> | null = null;
  private deferredPrompt: BeforeInstallPromptEvent | null = null;
  private installListeners = new Set<() => void>();

  public ensureInitialized(): void {
    if (this.initialized || typeof window === "undefined") return;
    this.initialized = true;

    const markInteraction = () => { this.firstInteraction = true; };
    for (const type of ["keydown", "pointerdown", "input", "compositionstart"]) {
      document.addEventListener(type, markInteraction, { capture: true, passive: true, once: true });
    }

    // Track editor typing and IME composition passively so updates never interrupt writing
    const onInput = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(".cm-content") || target?.matches?.("input, textarea")) {
        this.lastEditorInputAt = Date.now();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(".cm-content") || target?.matches?.("input, textarea")) {
        this.lastEditorInputAt = Date.now();
      }
    };
    const onCompositionStart = () => {
      this.composing = true;
      this.lastEditorInputAt = Date.now();
    };
    const onCompositionEnd = () => {
      this.composing = false;
      this.lastEditorInputAt = Date.now();
      this.scheduleSafePromptCheck();
    };
    const onFocusOut = () => {
      this.scheduleSafePromptCheck();
    };

    document.addEventListener("input", onInput, { capture: true, passive: true });
    document.addEventListener("keydown", onKeyDown, { capture: true, passive: true });
    document.addEventListener("compositionstart", onCompositionStart, { capture: true, passive: true });
    document.addEventListener("compositionend", onCompositionEnd, { capture: true, passive: true });
    document.addEventListener("focusout", onFocusOut, { capture: true, passive: true });

    // Re-evaluate deferred update notifications whenever persistence or sync settles
    const store = getDefaultStore();
    store.sub(saveStatusAtom, () => this.scheduleSafePromptCheck());
    store.sub(syncStateAtom, () => this.scheduleSafePromptCheck());

    // Install prompt lifecycle (shared across mounts & route round-trips)
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      this.deferredPrompt = e as BeforeInstallPromptEvent;
      this.emitInstallChange();
    });
    window.addEventListener("appinstalled", () => {
      this.deferredPrompt = null;
      this.emitInstallChange();
    });

    // Register a single controlled service worker in production builds
    if (!import.meta.env.DEV && "serviceWorker" in navigator) {
      this.initServiceWorker();
    }
  }

  private emitInstallChange(): void {
    for (const fn of this.installListeners) fn();
  }

  public subscribeInstall(listener: () => void): () => void {
    this.installListeners.add(listener);
    return () => {
      this.installListeners.delete(listener);
    };
  }

  public getDeferredPrompt(): BeforeInstallPromptEvent | null {
    return this.deferredPrompt;
  }

  public async triggerInstall(): Promise<void> {
    if (!this.deferredPrompt) return;
    const prompt = this.deferredPrompt;
    await prompt.prompt();
    try {
      const choice = await prompt.userChoice;
      if (choice.outcome === "accepted") {
        this.deferredPrompt = null;
        this.emitInstallChange();
      }
    } catch {
      // Ignore user-cancelled install prompt
    }
  }

  private isActivelyEditing(): boolean {
    if (this.composing) return true;
    if (Date.now() - this.lastEditorInputAt < TYPING_QUIET_MS) return true;
    const active = document.activeElement as HTMLElement | null;
    if (active?.closest?.(".cm-content") && Date.now() - this.lastEditorInputAt < TYPING_QUIET_MS * 2) {
      return true;
    }
    return false;
  }

  private isSyncAndSaveClean(): boolean {
    const store = getDefaultStore();
    const saveStatus = store.get(saveStatusAtom);
    if (saveStatus !== "saved") return false;
    const syncState = store.get(syncStateAtom);
    if (syncState.pendingCount > 0 || syncState.status === "syncing") return false;
    return true;
  }

  private async isSafeToReloadNow(requireIdle = true): Promise<boolean> {
    if (!this.isSyncAndSaveClean()) return false;
    if (requireIdle && this.isActivelyEditing()) return false;
    const activeAccountId = getDefaultStore().get(syncStateAtom).activeAccountId;
    if (activeAccountId && (await hasDirtySyncMarkers())) return false;
    // Re-check synchronously after async IDB read in case an edit started mid-check
    if (!this.isSyncAndSaveClean()) return false;
    if (requireIdle && this.isActivelyEditing()) return false;
    return true;
  }

  private clearActivationTimers(): void {
    if (this.activationTimer) {
      clearTimeout(this.activationTimer);
      this.activationTimer = null;
    }
    if (this.activationPollTimer) {
      clearInterval(this.activationPollTimer);
      this.activationPollTimer = null;
    }
  }

  private performSafeReload(): void {
    if (this.reloading) return;
    this.reloading = true;
    this.clearActivationTimers();
    captureEditorCheckpoint();
    window.location.reload();
  }

  private initServiceWorker(): void {
    if (this.registrationPromise) return;

    const onControllerChange = () => {
      this.clearActivationTimers();
      if (this.reloading) return;
      if (this.userRequestedUpdate) {
        // Re-verify safety immediately before reloading, even on user-initiated update
        void this.isSafeToReloadNow(false).then((safe) => {
          if (safe && !(this.automaticActivation && this.firstInteraction)) {
            this.performSafeReload();
          } else {
            this.userRequestedUpdate = false;
            this.controllerActivatedPendingReload = true;
            this.scheduleSafePromptCheck();
          }
        });
        return;
      }

      // Another browser tab activated a new service worker — NEVER auto-reload while editing,
      // unsaved, errored, or syncing. Defer and notify calmly once safe & idle.
      this.controllerActivatedPendingReload = true;
      this.scheduleSafePromptCheck();
    };

    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);

    // A standalone app often comes back from suspension without a navigation.
    const resume = () => {
      if (document.hidden || !navigator.onLine || this.reloading) return;
      void this.registrationPromise?.then((reg) => {
        if (!reg) return;
        if (reg.waiting) this.onUpdateDetected(reg.waiting);
        if (reg.installing || reg.waiting || Date.now() - this.lastRefresh < 60000) return;
        this.lastRefresh = Date.now();
        void reg.update().catch(() => { this.lastRefresh = 0; });
      });
    };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("online", resume);

    this.registrationPromise = navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .then((registration) => {
        if (registration.waiting && navigator.serviceWorker.controller) {
          this.onUpdateDetected(registration.waiting);
        }
        const watchInstalling = () => {
          const installing = registration.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) {
              this.onUpdateDetected(installing);
            }
          });
        };
        registration.addEventListener("updatefound", watchInstalling);
        watchInstalling();
        if (navigator.serviceWorker.controller && !registration.waiting && !registration.installing) {
          this.lastRefresh = Date.now();
          void registration.update().catch(() => { this.lastRefresh = 0; });
        }
        return registration;
      })
      .catch(() => null);
  }

  private onUpdateDetected(worker: ServiceWorker): void {
    if (this.waitingWorker !== worker) {
      this.waitingWorker = worker;
      // Allow a freshly installed waiting worker to prompt even though scriptURL is still /sw.js
      if (this.promptedUpdateKey?.startsWith("waiting:")) {
        this.promptedUpdateKey = null;
      }
    }
    this.scheduleSafePromptCheck();
  }

  private scheduleSafePromptCheck(): void {
    if (this.reloading || this.userRequestedUpdate) return;
    if (!this.waitingWorker && !this.controllerActivatedPendingReload) return;

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    const delay = this.isActivelyEditing() ? IDLE_RETRY_MS : 250;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.tryPromptUpdate();
    }, delay);
  }

  private async tryPromptUpdate(): Promise<void> {
    if (this.reloading || this.userRequestedUpdate) return;
    if (!this.waitingWorker && !this.controllerActivatedPendingReload) return;

    const safe = await this.isSafeToReloadNow(true);
    if (!safe) {
      // Remember the available update and check again once editing/saving/syncing settles
      if (!this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void this.tryPromptUpdate();
        }, IDLE_RETRY_MS);
      }
      return;
    }

    // Fresh installed launches can finish an update before editing starts.
    // Once touched, leave the user in control for the rest of this session.
    if (isRunningStandalone() && !this.firstInteraction && !document.hidden &&
        !this.userRequestedUpdate && !document.querySelector('[role="dialog"], dialog[open]')) {
      if (this.controllerActivatedPendingReload) {
        this.performSafeReload();
        return;
      }
      if (this.waitingWorker) {
        await this.activateWaitingUpdate(this.waitingWorker, true);
        return;
      }
    }

    if (this.controllerActivatedPendingReload) {
      const key = "controller-activated";
      if (this.promptedUpdateKey === key) return;
      this.promptedUpdateKey = key;
      toast("Super Productivity was updated", {
        id: UPDATE_TOAST_ID,
        duration: 15000,
        action: {
          label: "Reload",
          onClick: () => {
            void this.isSafeToReloadNow(false).then((canReload) => {
              if (!canReload) {
                toast("Waiting for changes to finish saving before reloading.");
                return;
              }
              toast.loading("Refreshing Super Productivity…", { id: UPDATE_TOAST_ID });
              this.performSafeReload();
            });
          },
        },
      });
      return;
    }

    const waiting = this.waitingWorker;
    if (!waiting) return;
    const updateKey = `waiting:${waiting.scriptURL}`;
    if (this.promptedUpdateKey === updateKey) return;
    this.promptedUpdateKey = updateKey;

    toast("A new version of Super Productivity is ready", {
      id: UPDATE_TOAST_ID,
      duration: 15000,
      action: {
        label: "Update",
        onClick: () => {
          void this.activateWaitingUpdate(waiting);
        },
      },
    });
  }

  private async forceCleanUpdateReload(reg: ServiceWorkerRegistration | null | undefined): Promise<void> {
    if (this.reloading) return;
    try {
      if ("caches" in window) {
        await caches.delete("pages").catch(() => undefined);
      }
      if (reg?.waiting) {
        reg.waiting.postMessage({ type: "SKIP_WAITING" });
        await new Promise((r) => setTimeout(r, 250));
      }
      // If a legacy pre-clientsClaim service worker is still wedged, unregister it so the
      // reload fetches the fresh app shell and cleanly registers the updated worker.
      if (reg?.waiting && reg.waiting.state !== "activated") {
        await reg.unregister().catch(() => undefined);
      }
    } catch {
      // Non-fatal; proceed directly to safe reload
    }
    this.performSafeReload();
  }

  private async activateWaitingUpdate(waiting: ServiceWorker, automatic = false): Promise<void> {
    const safe = await this.isSafeToReloadNow(automatic);
    if (automatic && (!safe || this.firstInteraction || document.hidden)) {
      this.scheduleSafePromptCheck();
      return;
    }
    this.automaticActivation = automatic;
    if (!safe) {
      toast("Changes are still saving or syncing. Try updating again in a moment.");
      return;
    }

    if (!automatic) {
      toast.loading("Updating Super Productivity…", { id: UPDATE_TOAST_ID, duration: 10000 });
    }

    // If another tab already activated the update while this toast was open, reload cleanly now.
    if (this.controllerActivatedPendingReload) {
      this.performSafeReload();
      return;
    }

    try {
      // Re-resolve the live waiting worker in case a newer deploy superseded the closed-over worker.
      const reg = (await this.registrationPromise) ?? (await navigator.serviceWorker.getRegistration("/"));
      const previousActive = reg?.active ?? null;
      let target: ServiceWorker | null = reg?.waiting ?? waiting;

      if (target.state === "activated") {
        this.performSafeReload();
        return;
      }

      if (target.state === "redundant") {
        if (reg && !reg.waiting && !reg.installing) {
          await reg.update().catch(() => undefined);
        }
        target = reg?.waiting ?? null;
        if (!target) {
          this.performSafeReload();
          return;
        }
      }

      this.waitingWorker = target;
      this.userRequestedUpdate = true;
      this.clearActivationTimers();

      const finishReload = () => {
        if (this.reloading) return;
        this.clearActivationTimers();
        target?.removeEventListener("statechange", onTargetState);
        void this.isSafeToReloadNow(false).then((stillSafe) => {
          if (stillSafe && !(this.automaticActivation && this.firstInteraction)) {
            this.performSafeReload();
          } else {
            this.userRequestedUpdate = false;
            this.controllerActivatedPendingReload = true;
            this.scheduleSafePromptCheck();
          }
        });
      };

      const onTargetState = () => {
        if (this.reloading) return;
        if (target?.state === "activated") {
          finishReload();
        } else if (target?.state === "redundant") {
          this.clearActivationTimers();
          target.removeEventListener("statechange", onTargetState);
          this.userRequestedUpdate = false;
          this.promptedUpdateKey = null;
          if (reg?.waiting) {
            void this.activateWaitingUpdate(reg.waiting, automatic);
          } else {
            this.performSafeReload();
          }
        }
      };
      target.addEventListener("statechange", onTargetState);

      // Lightweight state poll in case a browser transitions the worker without firing controllerchange
      this.activationPollTimer = setInterval(() => {
        if (this.reloading) {
          this.clearActivationTimers();
          return;
        }
        if (
          target?.state === "activated" ||
          (reg && !reg.waiting && reg.active && reg.active !== previousActive)
        ) {
          finishReload();
        }
      }, 200);

      // Never hang for 8s or fail with a dead-end error toast: if activation is blocked by a
      // legacy SW without clientsClaim, smoothly clear stale page cache and reload cleanly.
      this.activationTimer = setTimeout(() => {
        this.clearActivationTimers();
        target?.removeEventListener("statechange", onTargetState);
        if (this.reloading) return;
        if (automatic) {
          this.userRequestedUpdate = false;
          this.promptedUpdateKey = null;
          this.scheduleSafePromptCheck();
          return;
        }
        void this.forceCleanUpdateReload(reg);
      }, ACTIVATION_FALLBACK_MS);

      target.postMessage({ type: "SKIP_WAITING" });
    } catch {
      this.userRequestedUpdate = false;
      this.promptedUpdateKey = null;
      this.clearActivationTimers();
      if (!automatic) {
        this.performSafeReload();
      }
    }
  }
}

const pwaController = new PwaLifecycleController();

/**
 * Manages PWA installability (`beforeinstallprompt` + standalone detection + manual fallback)
 * and safe, non-disruptive service worker updates via a module-scoped singleton controller.
 */
export function usePwa() {
  const [standalone, setStandalone] = useState(isRunningStandalone);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(() =>
    pwaController.getDeferredPrompt(),
  );

  useEffect(() => {
    pwaController.ensureInitialized();
    setDeferredPrompt(pwaController.getDeferredPrompt());
    return pwaController.subscribeInstall(() => {
      setDeferredPrompt(pwaController.getDeferredPrompt());
      setStandalone(isRunningStandalone());
    });
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia?.("(display-mode: standalone)");
    const onDisplayChange = () => setStandalone(isRunningStandalone());
    mq?.addEventListener?.("change", onDisplayChange);
    return () => {
      mq?.removeEventListener?.("change", onDisplayChange);
    };
  }, []);

  const installApp = useCallback(async () => {
    await pwaController.triggerInstall();
  }, []);

  const canInstallApp = !standalone;
  const installInstructions = deferredPrompt ? null : getManualInstallHelp();

  return {
    isStandalone: standalone,
    canInstallApp,
    hasNativeInstallPrompt: Boolean(deferredPrompt),
    installApp,
    installInstructions,
  };
}
