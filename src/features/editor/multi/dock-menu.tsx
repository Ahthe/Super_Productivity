import { useAtom } from "jotai";
import { activeDocumentIndexAtom, documentsAtom } from "../../../utils/atoms/multi-document";
import { useCallback, useRef, useState, type DragEvent } from "react";
import { m } from "motion/react";
import { dockIndices, pageTitle } from "../../pages/navigation";

const SPRING_CONFIG = {
  stiffness: 180,
  damping: 40,
};

const CARD_SIZE = { width: 140, height: 180 } as const;
const DOCK_PADDING = {
  idle: "60px 100px",
  active: "100px 150px",
} as const;

type CardStyle = {
  x: number;
  y: number;
  rotate: number;
  scale: number;
  zIndex: number;
};

const generatePreviewContent = (content: string): string => {
  const lines = content.split("\n").slice(0, 5).join("\n");
  return lines.length > 100 ? `${lines.substring(0, 100)}...` : lines;
};

const calculateCardStyle = (
  index: number,
  total: number,
  hoveredIndex: number | null,
  dockActive: boolean,
): CardStyle => {
  if (!dockActive) {
    return { x: 0, y: 0, rotate: 0, scale: 0, zIndex: 1 };
  }

  const centerIndex = (total - 1) / 2;
  const offsetFromCenter = index - centerIndex;

  const x = offsetFromCenter * 80;
  const y = hoveredIndex === index ? -30 : 0;
  const rotation = (offsetFromCenter / Math.max(centerIndex, 1)) * 15;
  const scale = hoveredIndex === index ? 1.15 : 1.0;
  const zIndex = 100 - offsetFromCenter;

  return { x, y, rotate: rotation, scale, zIndex };
};

const getCardButtonClasses = (isActive: boolean, isDockHovered: boolean): string => {
  const baseClasses = "w-full h-full relative overflow-hidden";

  const shapeClasses = isDockHovered ? "rounded-lg border shadow-lg backdrop-blur-sm" : "rounded-md";

  const stateClasses = isActive
    ? isDockHovered
      ? "border-2 border-blue-500 bg-white shadow-2xl dark:border-blue-400 dark:bg-neutral-800"
      : "bg-gray-200 dark:bg-gray-100"
    : isDockHovered
      ? "border-gray-300 bg-white/90 hover:border-gray-400 dark:border-gray-600 dark:bg-neutral-800/90"
      : "bg-gray-100 dark:bg-gray-600";

  return `${baseClasses} ${shapeClasses} ${stateClasses}`;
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

export const DocumentDock = ({ onNavigate, onNew }: DocumentDockProps) => {
  const dockRef = useRef<HTMLDivElement | null>(null);
  const [activeIndex] = useAtom(activeDocumentIndexAtom);
  const [documents, setDocuments] = useAtom(documentsAtom);
  const { dockActive, handleDockMouseLeave, handleDragEnd, handleDragStart, isDragging, dockState, setDockState } =
    useDockDragState();

  const visible = dockIndices(
    documents.map((d) => !!d.pinned),
    activeIndex,
  );
  const hoveredIndexForStyle = isDragging ? null : dockState.hoveredIndex;
  const cardStyles = visible.map((_, index) =>
    calculateCardStyle(
      index,
      visible.length,
      hoveredIndexForStyle === null ? null : visible.indexOf(hoveredIndexForStyle),
      dockActive,
    ),
  );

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
      className="relative"
      style={{
        padding: dockActive ? DOCK_PADDING.active : DOCK_PADDING.idle,
      }}
      onMouseEnter={() => setDockState((prev) => ({ ...prev, isDockHovered: true }))}
      onMouseLeave={handleDockMouseLeave}
    >
      <nav aria-label="Document navigation" className="relative flex items-center justify-center">
        {dockActive && (
          <button
            type="button"
            aria-label="New page"
            onClick={onNew}
            className="absolute bottom-4 z-[120] size-11 rounded-full border border-neutral-400/20 bg-white text-2xl text-neutral-700 shadow-md dark:bg-neutral-800 dark:text-white"
            style={{ left: visible.length * 40 + 38 }}
          >
            +
          </button>
        )}
        {visible.map((index, position) => {
          const doc = documents[index];
          const isActive = index === activeIndex;
          const cardStyle = cardStyles[position];
          const isDragged = dockState.draggedIndex === index;
          const cardOpacity = isDragged ? 0 : dockActive ? 1 : 0;
          const insertionGap = insertionIndex !== null ? 26 : 0;
          const insertionGapOffset =
            insertionIndex === null
              ? 0
              : index === insertionIndex
                ? insertionGap
                : index === insertionIndex - 1
                  ? -insertionGap
                  : 0;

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
                width: dockActive ? CARD_SIZE.width : 0,
                height: dockActive ? CARD_SIZE.height : 0,
                zIndex: cardStyle.zIndex,
              }}
              transition={SPRING_CONFIG}
              onMouseEnter={() => {
                if (isDragging) return;
                setDockState((prev) => ({
                  ...prev,
                  hoveredIndex: index,
                }));
              }}
              onMouseLeave={() => {
                if (isDragging) return;
                setDockState((prev) => ({
                  ...prev,
                  hoveredIndex: null,
                }));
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
                className={`${getCardButtonClasses(isActive, dockActive)} ${
                  isDragged ? "cursor-grabbing opacity-60" : "cursor-grab"
                }`}
                aria-label={`Go to document ${index + 1}`}
              >
                {dockActive && (
                  <div className="flex h-full flex-col p-3">
                    <div className="flex-1 overflow-hidden">
                      <pre className="text-left text-[10px] leading-tight text-gray-500 dark:text-gray-300">
                        <strong className="mb-2 block truncate">{pageTitle(doc)}</strong>
                        {generatePreviewContent(doc.content)}
                      </pre>
                    </div>
                    {isActive && <div className="mt-1 h-1 w-full rounded-full bg-blue-500" />}
                  </div>
                )}
              </button>
            </m.div>
          );
        })}
      </nav>
    </div>
  );
};
