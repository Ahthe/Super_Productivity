// ============================================================================
// Cross-platform subtle tactile haptic feedback for mobile web & installed PWA
// - Android / Chromium: `navigator.vibrate(...)` with crisp micro-durations
// - iOS 17.4+ Safari / Standalone PWA: hidden `<input type="checkbox" switch>`
//   label trigger (invokes native iOS Taptic Engine inside user gestures)
// - Respects `prefers-reduced-motion: reduce` and silently no-ops on desktop.
// ============================================================================

export type HapticKind = "light" | "selection" | "medium" | "success" | "warning" | "error";

const PATTERNS: Record<HapticKind, number | number[]> = {
  light: 6,
  selection: 8,
  medium: 14,
  success: [10, 42, 16],
  warning: [16, 48, 16],
  error: [22, 36, 22, 36, 22],
};

const MIN_INTERVAL_MS = 28;
let lastHapticAt = 0;
let iosLabel: HTMLLabelElement | null = null;

function isReducedMotion(): boolean {
  if (typeof window === "undefined") return true;
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
}

function isIosTouchDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS desktop-class Safari reports Macintosh with touch points
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

function triggerIosSwitchHaptic(): boolean {
  if (typeof document === "undefined" || !document.body) return false;
  try {
    if (!iosLabel?.isConnected) {
      const id = "sp-ios-haptic-switch";
      const existing = document.getElementById(id) as HTMLInputElement | null;
      if (existing) {
        iosLabel = document.querySelector<HTMLLabelElement>(`label[for="${id}"]`);
      }
      if (!iosLabel) {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.id = id;
        input.setAttribute("switch", "");
        input.setAttribute("aria-hidden", "true");
        input.tabIndex = -1;
        input.style.cssText =
          "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:-9999px;top:-9999px;";

        const label = document.createElement("label");
        label.htmlFor = id;
        label.setAttribute("aria-hidden", "true");
        label.style.cssText =
          "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:-9999px;top:-9999px;";

        document.body.appendChild(input);
        document.body.appendChild(label);
        iosLabel = label;
      }
    }
    iosLabel.click();
    return true;
  } catch {
    return false;
  }
}

/**
 * Fires a subtle, Apple-like haptic tap on supported mobile devices.
 * Safe to call anywhere — silently no-ops on desktop or when reduced motion is enabled.
 */
export function haptic(kind: HapticKind = "light"): boolean {
  if (typeof window === "undefined" || isReducedMotion()) return false;
  const now = performance.now();
  if (now - lastHapticAt < MIN_INTERVAL_MS) return false;
  lastHapticAt = now;

  // Primary: Vibration API (Android Chrome / Samsung Internet / Firefox Mobile)
  if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
    try {
      const ok = navigator.vibrate(PATTERNS[kind]);
      if (ok) return true;
    } catch {
      // Fall through
    }
  }

  // Fallback for iOS 17.4+ Safari / standalone PWA (native Taptic Engine via switch input)
  if (isIosTouchDevice()) {
    return triggerIosSwitchHaptic();
  }

  return false;
}

export function resetHapticsForTests(): void {
  lastHapticAt = 0;
  iosLabel = null;
}
