import type { EditorView } from "@codemirror/view";

export type FocusIntent = "writing" | "navigating" | "form" | "dialog" | "returning";
export type InputModality = "mouse" | "touch" | "keyboard" | "programmatic";

let currentIntent: FocusIntent = "writing";
let lastModality: InputModality = "programmatic";
let hasSeenPhysicalKeyboard = false;
let initialized = false;
let focusRequestSeq = 0;

function hasCoarsePrimaryPointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(pointer: coarse)").matches && !window.matchMedia("(any-pointer: fine)").matches;
}

function isInteractiveOverlayOpen(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector("dialog[open]") ||
      document.querySelector(".cosmos-menu-panel") ||
      document.querySelector('[role="dialog"]'),
  );
}

function isEditableFormControl(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.closest(".cm-editor")) return false;
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    el.isContentEditable
  );
}

/**
 * Initialize passive global modality listeners once so focus decisions distinguish
 * touch, mouse, and physical keyboard usage without relying solely on viewport width.
 */
export function initFocusPolicy(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;

  window.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerType === "touch") {
        lastModality = "touch";
      } else if (event.pointerType === "mouse" || event.pointerType === "pen") {
        lastModality = "mouse";
      }
    },
    { capture: true, passive: true },
  );

  window.addEventListener(
    "touchstart",
    () => {
      lastModality = "touch";
    },
    { capture: true, passive: true },
  );

  window.addEventListener(
    "keydown",
    (event) => {
      // Distinguish hardware keyboard navigation / shortcuts from virtual text input
      if (
        event.key === "Tab" ||
        event.key === "Escape" ||
        event.key.startsWith("Arrow") ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        lastModality = "keyboard";
        hasSeenPhysicalKeyboard = true;
      }
    },
    { capture: true, passive: true },
  );
}

export function getFocusIntent(): FocusIntent {
  return currentIntent;
}

export function getLastModality(): InputModality {
  return lastModality;
}

export function setFocusIntent(intent: FocusIntent): void {
  currentIntent = intent;
  // Supersede any pending scheduled focus restoration when leaving writing intent.
  if (intent !== "writing" && intent !== "returning") {
    focusRequestSeq++;
  }
}

export function isTouchInteraction(): boolean {
  initFocusPolicy();
  if (lastModality === "touch") return true;
  if (lastModality === "mouse" || lastModality === "keyboard") return false;
  return hasCoarsePrimaryPointer() && !hasSeenPhysicalKeyboard;
}

/**
 * Desktop users expect immediate typing on open.
 * Touch-first mobile users should see the quiet paper without the software keyboard popping up.
 */
export function shouldAutoFocusEditorOnLoad(): boolean {
  initFocusPolicy();
  if (isInteractiveOverlayOpen()) return false;
  if (currentIntent === "form" || currentIntent === "navigating" || currentIntent === "dialog") return false;
  return !isTouchInteraction();
}

/**
 * Whether mouse clicks on desktop System controls should keep editor focus & selection intact.
 * Never returns true for touch taps so tapping System on mobile never traps or summons the keyboard.
 */
export function shouldPreserveEditorFocusOnControlMouseDown(event: {
  button?: number;
  nativeEvent?: Event;
}): boolean {
  initFocusPolicy();
  if (event.button !== undefined && event.button !== 0) return false;
  if (isTouchInteraction()) return false;
  if (hasCoarsePrimaryPointer() && lastModality !== "mouse") return false;
  return true;
}

/**
 * Dismisses editor focus cleanly when opening menus or navigation surfaces on touch devices,
 * without touching desktop selection when preserving focus.
 */
export function blurEditorForNavigation(view: EditorView | null | undefined): void {
  setFocusIntent("navigating");
  if (typeof document === "undefined") return;
  const active = document.activeElement;
  if (view?.hasFocus) {
    view.contentDOM.blur();
  } else if (active instanceof HTMLElement && active.closest(".cm-editor")) {
    active.blur();
  }
}

export type RestoreFocusReason =
  | "menu-close-keyboard"
  | "menu-control-change"
  | "dialog-close"
  | "command-menu-close"
  | "page-switch"
  | "slash-insert"
  | "explicit-write";

/**
 * Guarded, intent-aware editor focus restoration.
 * - Never summons the mobile software keyboard after menu/dialog navigation or page switches.
 * - Preserves editor focus on desktop keyboard/mouse flows and during intentional slash command insertion.
 * - Never steals focus away from an open dialog, menu, or active form input.
 */
export function requestEditorFocus(
  getView: () => EditorView | null | undefined,
  reason: RestoreFocusReason,
  options?: { immediate?: boolean },
): void {
  initFocusPolicy();

  const touch = isTouchInteraction();
  const allowedOnTouch = reason === "slash-insert" || reason === "explicit-write";

  if (touch && !allowedOnTouch) {
    setFocusIntent("returning");
    return;
  }

  if (reason === "menu-control-change" && touch) {
    return;
  }

  const token = ++focusRequestSeq;
  setFocusIntent(reason === "explicit-write" || reason === "slash-insert" ? "writing" : "returning");

  const apply = () => {
    if (token !== focusRequestSeq) return;
    if (currentIntent === "form" || currentIntent === "navigating" || currentIntent === "dialog") return;
    if (reason !== "menu-control-change" && isInteractiveOverlayOpen()) return;
    if (isEditableFormControl(document.activeElement)) return;

    const view = getView();
    if (!view?.dom.isConnected) return;
    if (document.activeElement !== view.contentDOM) {
      const scrollTop = view.scrollDOM.scrollTop;
      const scrollLeft = view.scrollDOM.scrollLeft;
      view.focus();
      if (reason !== "explicit-write") {
        view.scrollDOM.scrollTop = scrollTop;
        view.scrollDOM.scrollLeft = scrollLeft;
      }
    }
    setFocusIntent("writing");
  };

  if (options?.immediate) {
    apply();
  } else {
    requestAnimationFrame(apply);
  }
}

export function resetFocusPolicyForTests(): void {
  currentIntent = "writing";
  lastModality = "programmatic";
  hasSeenPhysicalKeyboard = false;
  focusRequestSeq++;
}
