import { useAtomValue } from "jotai";
import { activeDocumentIndexAtom, documentCountAtom } from "../../../utils/atoms/multi-document";
import { useState, useEffect, useRef } from "react";
import { CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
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
      className={`absolute top-1/2 z-40 -translate-y-1/2 transition-all duration-150 ease-out ${
        direction === "left" ? "left-5" : "right-5"
      } ${
        isVisible
          ? "pointer-events-auto translate-x-0 scale-100 opacity-100"
          : `pointer-events-none scale-95 opacity-0 ${direction === "left" ? "-translate-x-3" : "translate-x-3"}`
      }`}
    >
      <button
        type="button"
        aria-label={direction === "left" ? "Previous page" : "Next page"}
        onClick={onClick}
        className="group relative flex size-12 items-center justify-center rounded-[var(--sp-radius-md)] border border-[var(--sp-border)] bg-[var(--sp-menu)] text-[var(--sp-text-secondary)] shadow-[var(--sp-shadow-menu)] transition-colors duration-150 hover:bg-[var(--sp-hover)] hover:text-[var(--sp-text)]"
      >
        {direction === "left" ? <CaretLeftIcon size={20} weight="regular" /> : <CaretRightIcon size={20} weight="regular" />}

        <Tooltip isVisible={false} position="bottom" className="group-hover:opacity-100">
          {direction === "left" ? "Previous" : "Next"}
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
