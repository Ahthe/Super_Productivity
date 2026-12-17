import { useEffect } from "react";

/**
 * Synchronizes `--sp-app-height` and `--sp-viewport-top` with `window.visualViewport`
 * ONLY when the visual viewport actually diverges from the layout viewport (for example,
 * when a mobile browser opens the software keyboard in `resizes-visual` mode).
 *
 * When they match (desktop or `resizes-content`), CSS `100dvh` remains the single
 * authority so we never double-subtract keyboard height or cause layout jitter.
 */
export function useViewportSync(): void {
  useEffect(() => {
    if (typeof window === "undefined") return;
    const root = document.documentElement;
    const vv = window.visualViewport;
    if (!vv) return;

    let rafId = 0;

    const update = () => {
      rafId = 0;
      const layoutHeight = window.innerHeight;
      const visualHeight = Math.round(vv.height);
      // Android can report a transient zero-sized viewport while resuming.
      // Drop any old keyboard offset and let CSS size the app until the next frame.
      if (!Number.isFinite(visualHeight) || visualHeight <= 0 || layoutHeight <= 0 || vv.offsetTop >= layoutHeight) {
        root.style.removeProperty("--sp-app-height");
        root.style.removeProperty("--sp-viewport-top");
        return;
      }
      const offsetTop = Math.max(0, Math.round(vv.offsetTop));

      // Only override `100dvh` when visualViewport genuinely shrinks relative to innerHeight
      // (e.g., virtual keyboard or zoom overlay) or has a nonzero vertical offset.
      const heightDiverges = Math.abs(layoutHeight - visualHeight) > 2;
      if (heightDiverges || offsetTop > 0) {
        root.style.setProperty("--sp-app-height", `${visualHeight}px`);
        root.style.setProperty("--sp-viewport-top", `${offsetTop}px`);
      } else {
        root.style.removeProperty("--sp-app-height");
        root.style.removeProperty("--sp-viewport-top");
      }
    };

    const schedule = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(update);
    };

    update();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    window.addEventListener("orientationchange", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("pageshow", schedule);
    document.addEventListener("visibilitychange", schedule);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      window.removeEventListener("orientationchange", schedule);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("pageshow", schedule);
    document.removeEventListener("visibilitychange", schedule);
      root.style.removeProperty("--sp-app-height");
      root.style.removeProperty("--sp-viewport-top");
    };
  }, []);
}
