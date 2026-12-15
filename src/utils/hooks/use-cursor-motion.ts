import { useEffect, useState } from "react";
import { atomWithStorage } from "jotai/utils";
import { useAtom } from "jotai";

export type CursorMotion = "classic" | "smooth" | "ninja";

export const CURSOR_MOTION_OPTIONS: readonly { value: CursorMotion; label: string }[] = [
  { value: "classic", label: "Classic" },
  { value: "smooth", label: "Smooth" },
  { value: "ninja", label: "Ninja" },
] as const;

const STORAGE_KEY = "sp:cursor-motion";

/**
 * Default new installations to Ninja on both supported desktop and mobile devices,
 * falling back to Classic only when prefers-reduced-motion is active.
 */
function defaultCursorMotion(): CursorMotion {
  if (typeof window === "undefined") return "ninja";
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return "classic";
  return "ninja";
}

export const cursorMotionAtom = atomWithStorage<CursorMotion>(STORAGE_KEY, defaultCursorMotion(), undefined, {
  getOnInit: true,
});

export function resolveCursorMotion(value: unknown): CursorMotion {
  if (value === "classic" || value === "smooth" || value === "ninja") return value;
  return defaultCursorMotion();
}

export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(mq.matches);
    update();
    mq.addEventListener?.("change", update);
    return () => mq.removeEventListener?.("change", update);
  }, []);

  return reduced;
}

export function useCursorMotion() {
  const [raw, setCursorMotion] = useAtom(cursorMotionAtom);
  const reducedMotion = usePrefersReducedMotion();
  const cursorMotion = resolveCursorMotion(raw);
  const effectiveCursorMotion: CursorMotion = reducedMotion ? "classic" : cursorMotion;

  return {
    cursorMotion,
    effectiveCursorMotion,
    reducedMotion,
    setCursorMotion,
  };
}
