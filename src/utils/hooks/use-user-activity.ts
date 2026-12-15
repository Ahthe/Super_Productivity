import { useEffect, useState } from "react";
import { useDebouncedCallback } from "use-debounce";

type UseUserActivityOptions = {
  showDelay?: number;
};

const NON_WRITING_KEYS = new Set([
  "Escape",
  "Tab",
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

function hasOpenOverlay(): boolean {
  return Boolean(
    document.querySelector(".cosmos-menu-panel") ||
      document.querySelector("dialog[open]") ||
      document.querySelector('[role="dialog"]'),
  );
}

export const useUserActivity = (options: UseUserActivityOptions = {}) => {
  const { showDelay = 800 } = options;
  const [isTyping, setIsTyping] = useState(false);
  const [isScrolling, setIsScrolling] = useState(false);

  const stopTyping = useDebouncedCallback(() => setIsTyping(false), showDelay);
  const stopScrolling = useDebouncedCallback(() => setIsScrolling(false), showDelay);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (hasOpenOverlay()) return;
      if (event.metaKey || event.ctrlKey || event.altKey || NON_WRITING_KEYS.has(event.key)) return;
      const target = event.target as HTMLElement | null;
      if (!target?.closest(".cm-content")) return;
      setIsTyping(true);
      stopTyping();
    };
    const handleScroll = (event: Event) => {
      if (hasOpenOverlay()) return;
      const target = event.target as HTMLElement | null;
      if (!target?.closest(".cm-scroller")) return;
      setIsScrolling(true);
      stopScrolling();
    };
    const handleReset = () => {
      stopTyping.cancel();
      stopScrolling.cancel();
      setIsTyping(false);
      setIsScrolling(false);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") handleReset();
    };

    document.addEventListener("keydown", handleKeyDown, { passive: true });
    document.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("blur", handleReset);

    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("scroll", handleScroll, true);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("blur", handleReset);
    };
  }, [stopTyping, stopScrolling]);

  return {
    isHidden: isTyping || isScrolling,
    isTyping,
    isScrolling,
  };
};
