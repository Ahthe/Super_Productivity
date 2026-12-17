import { useAtom } from "jotai";
import { activeDocumentIndexAtom, documentsAtom } from "../../../utils/atoms/multi-document";
import { memo, useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { m } from "motion/react";
import { PlusIcon, PushPinIcon } from "@phosphor-icons/react";
import { dockIndices, humanPreview, pageTitle } from "../../pages/navigation";
import { usePrefersReducedMotion } from "../../../utils/hooks/use-cursor-motion";

const SPRING_CONFIG = {
  type: "spring" as const,
  stiffness: 320,
  damping: 30,
  mass: 0.72,
};

const REDUCED_TRANSITION = { duration: 0.01 };

type CardStyle = {
  x: number;
  y: number;
  rotate: number;
  scale: number;
  zIndex: number;
};

const calculateCardStyle = (
  index: number,
  total: number,
  hoveredIndex: number | null,
  dockActive: boolean,
  stepX: number,
  reducedMotion: boolean,
): CardStyle => {
  if (!dockActive) {
    return { x: 0, y: 0, rotate: 0, scale: 0, zIndex: 1 };
  }

  const centerIndex = (total - 1) / 2;
  const offsetFromCenter = index - centerIndex;
  const isHovered = hoveredIndex === index;

  const x = offsetFromCenter * stepX;
  const y = isHovered ? (reducedMotion ? -14 : -26) : -6;
  const rotation = reducedMotion ? 0 : (offsetFromCenter / Math.max(centerIndex, 1)) * 6;
  const scale = isHovered ? (reducedMotion ? 1.02 : 1.06) : 1.0;
  // Predictable layering: hovered card smoothly rises above siblings while staying below the + button (z-130)
  const zIndex = isHovered ? 115 : 60 + index;

  return { x, y, rotate: rotation, scale, zIndex };
};

type DockDragState = {
  isDockHovered: boolean;
  hoveredIndex: number | null;
  draggedIndex: number | null;
};

const useDockDragState = () => {
  const [dockState, setDockState] = useState<DockDragState>({
    isDockHovered: false,
    hoveredIndex: null,
    draggedIndex: null,
  });

  const isDragging = dockState.draggedIndex !== null;
  const dockActive = dockState.isDockHovered || isDragging;

  const handleDockMouseLeave = useCallback(() => {
    if (isDragging) return;
    setDockState((prev) => ({
      ...prev,
      isDockHovered: false,
      hoveredIndex: null,
    }));
  }, [isDragging]);

  const handleDragStart = useCallback(
    (index: number) => (event: DragEvent<HTMLButtonElement>) => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", `${index}`);

      setDockState((prev) => ({
        ...prev,
        isDockHovered: true,
        draggedIndex: index,
        hoveredIndex: null,
      }));
    },
    [],
  );

  const handleDragEnd = useCallback((keepOpen: boolean) => {
    setDockState({
      isDockHovered: keepOpen,
      hoveredIndex: null,
      draggedIndex: null,
    });
  }, []);

  return {
    dockActive,
    dockState,
    handleDockMouseLeave,
    handleDragEnd,
    handleDragStart,
    isDragging,
    setDockState,
  };
};

type DocumentDockProps = {
  onNavigate: (index: number) => void;
  onNew: () => void;
};

export const DocumentDock = memo(({ onNavigate, onNew }: DocumentDockProps) => {
  const dockRef = useRef<HTMLDivElement | null>(null);
  const [activeIndex] = useAtom(activeDocumentIndexAtom);
  const [documents, setDocuments] = useAtom(documentsAtom);
  const reducedMotion = usePrefersReducedMotion();
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const { dockActive, handleDockMouseLeave, handleDragEnd, handleDragStart, isDragging, dockState, setDockState } =
    useDockDragState();

  const visible = dockIndices(
    documents.map((d) => !!d.pinned),
    activeIndex,
  );

  // Responsive card dimensions and step spacing that never clip viewport edges or collide with `+`
  const isCompact = viewportWidth < 720;
  const cardWidth = isCompact ? 96 : 138;
  const cardHeight = isCompact ? 128 : 172;
  const gutter = isCompact ? 10 : 18;
  const maxDeckWidth = Math.max(140, viewportWidth - (isCompact ? 148 : 200));
  const idealStep = isCompact ? 56 : 96;
  const stepX =
    visible.length > 1
      ? Math.min(idealStep, Math.max(22, (maxDeckWidth - cardWidth) / (visible.length - 1)))
      : 0;

  const hoveredIndexForStyle = isDragging ? null : dockState.hoveredIndex;
  const cardStyles = visible.map((_, index) =>
    calculateCardStyle(
      index,
      visible.length,
      hoveredIndexForStyle === null ? null : visible.indexOf(hoveredIndexForStyle),
      dockActive,
      stepX,
      reducedMotion,
    ),
  );

  // Position `+` strictly beyond the rightmost card's visual edge + clear gutter
  const rightmostCenterX = ((visible.length - 1) / 2) * stepX;
  const newButtonOffsetX = Math.round(rightmostCenterX + cardWidth / 2 + gutter);

  const handleDrop = useCallback(
    (targetIndex: number) => {
      if (dockState.draggedIndex === null || dockState.draggedIndex === targetIndex) return;

      const fromIndex = dockState.draggedIndex;
      const toIndex = targetIndex;
      if (fromIndex < 0 || toIndex < 0) return;
      if (fromIndex >= documents.length || toIndex >= documents.length) return;

      setDocuments((prev) => {
        const moved = prev[fromIndex];
        if (!moved) return prev;
        const withoutMoved = prev.filter((_, index) => index !== fromIndex);
        return [...withoutMoved.slice(0, toIndex), moved, ...withoutMoved.slice(toIndex)];
      });
    },
    [dockState.draggedIndex, documents.length, setDocuments],
  );

  const insertionIndex =
    isDragging &&
    dockState.hoveredIndex !== null &&
    dockState.draggedIndex !== null &&
    dockState.hoveredIndex !== dockState.draggedIndex
      ? dockState.hoveredIndex
      : null;

  return (
    <div
      ref={dockRef}
      role="toolbar"
      aria-label="Open pages dock"
      className="relative"
      style={{
        padding: dockActive ? (isCompact ? "76px 56px 24px" : "96px 120px 28px") : "36px 72px 16px",
      }}
      onMouseEnter={() => setDockState((prev) => ({ ...prev, isDockHovered: true }))}
      onMouseLeave={handleDockMouseLeave}
      onFocusCapture={() => setDockState((prev) => ({ ...prev, isDockHovered: true }))}
      onBlurCapture={(e) => {
        if (!dockRef.current?.contains(e.relatedTarget as Node | null)) {
          handleDockMouseLeave();
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          handleDockMouseLeave();
        }
      }}
    >
      <nav aria-label="Document navigation" className="relative flex items-center justify-center">
        {/* Absolute cards and the add button extend beyond the toolbar. Keep their
            gutters inside one continuous pointer target, only while expanded. */}
        {dockActive && (
          <div
            aria-hidden="true"
            className="absolute"
            style={{
              left: -newButtonOffsetX,
              width: newButtonOffsetX * 2 + 48,
              bottom: 0,
              height: cardHeight / 2 + 38,
            }}
          />
        )}
        {visible.map((index, position) => {
          const doc = documents[index];
          if (!doc) return null;
          const isActive = index === activeIndex;
          const cardStyle = cardStyles[position];
          const isDragged = dockState.draggedIndex === index;
          const cardOpacity = isDragged ? 0.35 : dockActive ? 1 : 0;
          const insertionGap = insertionIndex !== null ? 24 : 0;
          const insertionGapOffset =
            insertionIndex === null
              ? 0
              : index === insertionIndex
                ? insertionGap
                : index === insertionIndex - 1
                  ? -insertionGap
                  : 0;
          const previewText = dockActive ? humanPreview(doc.content, 5, 110) : "";

          return (
            <m.div
              key={doc.id}
              className="absolute"
              animate={{
                scale: cardStyle.scale,
                opacity: cardOpacity,
                x: cardStyle.x + insertionGapOffset,
                y: cardStyle.y,
                rotate: cardStyle.rotate,
                width: dockActive ? cardWidth : 0,
                height: dockActive ? cardHeight : 0,
                zIndex: cardStyle.zIndex,
              }}
              transition={reducedMotion ? REDUCED_TRANSITION : SPRING_CONFIG}
              onMouseEnter={() => {
                if (isDragging) return;
                setDockState((prev) => ({ ...prev, hoveredIndex: index }));
              }}
              onMouseLeave={() => {
                if (isDragging) return;
                setDockState((prev) => ({ ...prev, hoveredIndex: null }));
              }}
              onDragOver={(event) => {
                if (dockState.draggedIndex === null || dockState.draggedIndex === index) return;
                event.preventDefault();
                setDockState((prev) => (prev.hoveredIndex === index ? prev : { ...prev, hoveredIndex: index }));
              }}
              onDrop={(event) => {
                event.preventDefault();
                handleDrop(index);
              }}
            >
              <button
                type="button"
                draggable={dockActive}
                onDragStart={handleDragStart(index)}
                onDragEnd={() => handleDragEnd(dockRef.current?.matches(":hover") ?? false)}
                onClick={() => {
                  if (isDragging) return;
                  onNavigate(index);
                }}
                className={`relative flex h-full w-full flex-col overflow-hidden rounded-[var(--sp-radius-md)] border text-left transition-[border-color,background-color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-focus-ring)] active:scale-[0.97] ${
                  isActive
                    ? "border-[var(--sp-accent)] bg-[var(--sp-elevated)] shadow-[var(--sp-shadow-dialog)]"
                    : "border-[var(--sp-border-strong)] bg-[var(--sp-menu)] shadow-[var(--sp-shadow-menu)] hover:border-[var(--sp-text-muted)]"
                } ${isDragged ? "cursor-grabbing" : "cursor-pointer"}`}
                aria-label={`Go to ${pageTitle(doc)}`}
                aria-current={isActive ? "page" : undefined}
              >
                {dockActive && (
                  <div className="flex h-full flex-col p-2.5">
                    <div className="mb-1.5 flex items-center gap-1">
                      <span className="min-w-0 flex-1 truncate text-[11px] font-semibold tracking-tight text-[var(--sp-text)]">
                        {pageTitle(doc)}
                      </span>
                      {doc.pinned && (
                        <PushPinIcon
                          size={10}
                          weight="fill"
                          className="shrink-0 text-[var(--sp-accent)]"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                    <p className="line-clamp-6 flex-1 overflow-hidden text-[10px] leading-[1.45] whitespace-pre-wrap text-[var(--sp-text-secondary)]">
                      {previewText || "Empty page"}
                    </p>
                    {isActive && <div className="mt-1.5 h-[2.5px] w-full rounded-full bg-[var(--sp-accent)]" />}
                  </div>
                )}
              </button>
            </m.div>
          );
        })}

        {dockActive && (
          <button
            type="button"
            aria-label="New page"
            onClick={() => {
              handleDockMouseLeave();
              onNew();
            }}
            className="absolute z-[130] flex size-11 items-center justify-center rounded-full border border-[var(--sp-border-strong)] bg-[var(--sp-elevated)] text-[var(--sp-text)] shadow-[var(--sp-shadow-menu)] transition-[background-color,transform,box-shadow] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:scale-[1.06] hover:bg-[var(--sp-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-focus-ring)] active:scale-[0.93]"
            style={{
              left: `calc(50% + ${newButtonOffsetX}px)`,
              bottom: 14,
            }}
          >
            <PlusIcon size={18} weight="bold" aria-hidden="true" />
          </button>
        )}
      </nav>
    </div>
  );
});
