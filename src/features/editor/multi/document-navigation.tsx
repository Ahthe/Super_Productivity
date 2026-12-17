import { useAtomValue } from "jotai";
import { activeDocumentIndexAtom, documentCountAtom } from "../../../utils/atoms/multi-document";
import { useState, useEffect, useRef } from "react";
import { CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import { haptic } from "../../../utils/haptics";
import { useMultiDocument } from "./multi-context";
import { Tooltip } from "../../../utils/components/tooltip";

type NavigationCardProps = {
  direction: "left" | "right";
  isVisible: boolean;
  onClick: () => void;
};

const NavigationCard = ({ direction, isVisible, onClick }: NavigationCardProps) => {
  return (
    <div
      className={`absolute top-1/2 z-40 -translate-y-1/2 transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.22,1.12,0.36,1)] ${
        direction === "left" ? "left-5" : "right-5"
      } ${
        isVisible
          ? "pointer-events-auto translate-x-0 scale-100 opacity-100"
          : `pointer-events-none scale-[0.94] opacity-0 ${direction === "left" ? "-translate-x-3" : "translate-x-3"}`
      }`}
    >
      <button
        type="button"
        aria-label={direction === "left" ? "Previous page" : "Next page"}
        onClick={() => {
          haptic("light");
          onClick();
        }}
        className="group relative flex size-12 items-center justify-center rounded-[13px] border border-[var(--sp-border-strong)] bg-[color-mix(in_srgb,var(--sp-menu)_92%,transparent)] text-[var(--sp-text-secondary)] shadow-[var(--sp-shadow-menu)] backdrop-blur-lg transition-[background-color,border-color,color,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:scale-[1.04] hover:bg-[var(--sp-elevated)] hover:text-[var(--sp-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-focus-ring)] active:scale-[0.93]"
      >
        {direction === "left" ? (
          <CaretLeftIcon size={20} weight="bold" className="transition-transform duration-150 group-hover:-translate-x-0.5" />
        ) : (
          <CaretRightIcon size={20} weight="bold" className="transition-transform duration-150 group-hover:translate-x-0.5" />
        )}

        <Tooltip isVisible={false} position="bottom" className="group-hover:opacity-100">
          {direction === "left" ? "Previous page" : "Next page"}
        </Tooltip>
      </button>
    </div>
  );
};

export const DocumentNavigation = () => {
  const activeIndex = useAtomValue(activeDocumentIndexAtom);
  const documentCount = useAtomValue(documentCountAtom);
  const [showLeftCard, setShowLeftCard] = useState(false);
  const [showRightCard, setShowRightCard] = useState(false);
  const eventBoundaryRef = useRef<HTMLSpanElement>(null);

  const canGoLeft = activeIndex > 0;
  const canGoRight = activeIndex < documentCount - 1;

  const { navigateToDocument } = useMultiDocument();

  useEffect(() => {
    const eventBoundary = eventBoundaryRef.current?.parentElement;
    if (!eventBoundary) return;

    const handleMouseMove = (e: MouseEvent) => {
      const { clientX, clientY } = e;
      const yThreshold = 80; // Vertical threshold for showing cards
      const xThreshold = 100; // Horizontal threshold for showing cards
      const bounds = eventBoundary.getBoundingClientRect();
      const inVerticalRange = clientY > bounds.top + yThreshold && clientY < bounds.bottom - yThreshold;

      setShowLeftCard(canGoLeft && clientX < bounds.left + xThreshold && inVerticalRange);
      setShowRightCard(canGoRight && clientX > bounds.right - xThreshold && inVerticalRange);
    };

    eventBoundary.addEventListener("mousemove", handleMouseMove);
    return () => eventBoundary.removeEventListener("mousemove", handleMouseMove);
  }, [canGoLeft, canGoRight]);

  return (
    <>
      <span ref={eventBoundaryRef} className="hidden" aria-hidden="true" />
      {canGoLeft && (
        <NavigationCard
          direction="left"
          isVisible={showLeftCard}
          onClick={() => navigateToDocument(activeIndex - 1)}
        />
      )}
      {canGoRight && (
        <NavigationCard
          direction="right"
          isVisible={showRightCard}
          onClick={() => navigateToDocument(activeIndex + 1)}
        />
      )}
    </>
  );
};
