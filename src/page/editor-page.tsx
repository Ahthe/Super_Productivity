import "../globals.css";
import { PictureInPictureIcon } from "@phosphor-icons/react";
import { useAtom } from "jotai";
import { activeDocumentIndexAtom, documentsAtom } from "../utils/atoms/multi-document";
import { PageDialog, SaveWarning } from "../features/pages/page-dialog";
import { GoalsDialog, LogDialog } from "../features/goals/goals-dialog";
import { Unfinished } from "../features/goals/unfinished";
import { SyncCoordinator } from "../features/sync/sync-coordinator";
import { dateKey, type PageAction } from "../features/pages/navigation";
import { lazy, Suspense } from "react";
import { domAnimation, LazyMotion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { CodeMirrorEditor } from "../features/editor/codemirror/codemirror-editor";
import type { MultiEditorRef, SingleEditorRef } from "../features/editor/editor-ref";
import { DocumentDock } from "../features/editor/multi/dock-menu";
import { MultiDocumentEditor } from "../features/editor/multi/multi-editor";
import { HistoryModal } from "../features/history/history-modal";
import { CommandMenu } from "../features/menu/command-menu";
import { SystemMenu } from "../features/menu/system-menu";
import { useDocumentPictureInPicture } from "../features/picture-in-picture/use-document-picture-in-picture";
import { HoursDisplay } from "../features/time-display/hours-display";
import { editorContentAtom } from "../utils/atoms/editor";
import { Footer, FooterButton } from "../utils/components/footer";
import { useCommandK } from "../utils/hooks/use-command-k";
import { useEditorMode } from "../utils/hooks/use-editor-mode";
import { useMobileDetector } from "../utils/hooks/use-mobile-detector";
import { PAPER_SURFACE_CLASS } from "../utils/hooks/use-paper-mode";

const Calendar = lazy(() => import("../features/calendar/calendar"));
const Dashboard = lazy(() => import("../features/dashboard/dashboard"));
export const EditorPage = () => {
  const { editorMode, setMultiMode } = useEditorMode();
  const [docs, setDocs] = useAtom(documentsAtom);
  const [index, setIndex] = useAtom(activeDocumentIndexAtom);
  const [panel, setPanel] = useState<PageAction | null>(null);
  const [calendarEntry, setCalendarEntry] = useState<import("../features/calendar/timeline").CalendarEntry>();
  useEffect(() => {
    const show = (event: Event) => {
      setCalendarEntry((event as CustomEvent).detail);
      setPanel("calendar");
    };
    window.addEventListener("sp-open-calendar", show);
    return () => window.removeEventListener("sp-open-calendar", show);
  }, []);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const openPage = (action: PageAction, today = dateKey(new Date())) => {
    setCalendarEntry(undefined);
    if (action !== "today") {
      setPanel(action);
      return;
    }
    setPanel(null);
    const found = docs.findIndex((doc) => doc.dateKey === today);
    if (found === -1)
      setDocs((prev) => [...prev, { id: crypto.randomUUID(), dateKey: today, content: "", lastModified: Date.now() }]);
    setMultiMode();
    setIndex(found === -1 ? docs.length : found);
  };
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [historyModalTabIndex, setHistoryModalTabIndex] = useState(0);
  // Track any modal being open
  const isAnyModalOpen = historyModalOpen || !!panel;
  const { isCommandMenuOpen, closeCommandMenu } = useCommandK(isAnyModalOpen);
  const multiEditorRef = useRef<MultiEditorRef>(null);
  const singleEditorRef = useRef<SingleEditorRef>(null);
  const editorSlotRef = useRef<HTMLDivElement>(null);
  const [editorSurface] = useState(() => {
    const surface = document.createElement("div");
    surface.className = "z-0 h-full min-h-0 w-full flex-1";
    return surface;
  });
  const [editorContent] = useAtom(editorContentAtom);
  const { isMobile } = useMobileDetector();

  useLayoutEffect(() => {
    const editorSlot = editorSlotRef.current;
    if (editorSlot && editorSurface.parentElement !== editorSlot) {
      editorSlot.prepend(editorSurface);
    }
  }, [editorSurface]);

  const getEditorView = useCallback(
    () => (editorMode === "multi" ? multiEditorRef.current?.view : singleEditorRef.current?.view) ?? null,
    [editorMode],
  );

  const { closePictureInPicture, isPictureInPicture, isPictureInPictureSupported, openPictureInPicture } =
    useDocumentPictureInPicture({
      editorSlotRef,
      editorSurface,
      getEditorView,
    });

  const togglePictureInPicture = isPictureInPicture ? closePictureInPicture : openPictureInPicture;

  const restoreEditorFocus = useCallback(() => {
    getEditorView()?.focus();
  }, [getEditorView]);

  // Unified snapshot restore event handler
  useEffect(() => {
    const handleContentRestored = (event: CustomEvent<{ content: string }>) => {
      const restoredContent = event.detail.content;
      // Route to appropriate editor based on mode
      if (editorMode === "multi" && multiEditorRef.current) {
        multiEditorRef.current.setContent(restoredContent);
      } else if (editorMode === "single" && singleEditorRef.current) {
        singleEditorRef.current.setContent(restoredContent);
      }
    };
    window.addEventListener("ephe:content-restored", handleContentRestored as EventListener);
    return () => {
      window.removeEventListener("ephe:content-restored", handleContentRestored as EventListener);
    };
  }, [editorMode]);

  const handleCommandMenuClose = () => {
    closeCommandMenu();
    // Return focus to editor after closing
    // Use requestAnimationFrame to ensure the menu is fully closed before focusing
    requestAnimationFrame(() => {
      restoreEditorFocus();
    });
  };

  const openHistoryModal = (tabIndex: number) => {
    setHistoryModalTabIndex(tabIndex);
    setHistoryModalOpen(true);
  };

  return (
    <LazyMotion features={domAnimation} strict>
      <div className={`flex h-screen flex-col overflow-hidden antialiased ${PAPER_SURFACE_CLASS}`}>
        <SaveWarning />
        <div
          ref={editorSlotRef}
          className="relative flex flex-1 touch-pan-y touch-pinch-zoom overflow-hidden"
          onTouchCancel={() => {
            swipe.current = null;
          }}
          onTouchStart={(event) => {
            const touch = event.touches[0];
            const el = event.target as HTMLElement;
            swipe.current = null;
            if (
              event.touches.length !== 1 ||
              isPictureInPicture ||
              touch.clientX < 30 ||
              el.closest("button,input,a,.cm-line,.cm-selectionLayer") ||
              !getEditorView()?.state.selection.main.empty
            )
              return;
            swipe.current = { x: touch.clientX, y: touch.clientY };
          }}
          onTouchEnd={(event) => {
            const start = swipe.current;
            swipe.current = null;
            const point = event.changedTouches[0];
            if (start && point.clientX - start.x > Math.max(60, Math.abs(point.clientY - start.y) * 2)) openPage("new");
          }}
        >
          {createPortal(
            editorMode === "multi" ? (
              <MultiDocumentEditor
                ref={multiEditorRef}
                transitionsEnabled={!isPictureInPicture}
                navigationEnabled={!isPictureInPicture}
              />
            ) : (
              <CodeMirrorEditor ref={singleEditorRef} />
            ),
            editorSurface,
          )}
          {isPictureInPicture ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-4 text-neutral-500 dark:text-neutral-400">
              <PictureInPictureIcon className="size-8" weight="regular" />
              <p className="text-sm">Editing in Picture-in-Picture</p>
              <button
                type="button"
                className="rounded-md px-3 py-2 text-sm text-neutral-700 transition-colors hover:bg-black/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-neutral-300 dark:text-neutral-200 dark:hover:bg-white/10 dark:focus-visible:ring-neutral-600"
                onClick={closePictureInPicture}
              >
                Return editor
              </button>
            </div>
          ) : null}
        </div>

        <Footer
          autoHide={true}
          leftContent={
            <SystemMenu
              onPage={isPictureInPicture ? undefined : openPage}
              onOpenHistoryModal={openHistoryModal}
              onRestoreEditorFocus={restoreEditorFocus}
              isFloating={isPictureInPicture}
              onToggleFloat={isPictureInPictureSupported ? togglePictureInPicture : undefined}
            />
          }
          centerContent={
            isMobile || editorMode === "single" || isPictureInPicture ? null : (
              <DocumentDock
                onNew={() => openPage("new")}
                onNavigate={(index) => multiEditorRef.current?.navigateToDocument(index)}
              />
            )
          }
          rightContent={
            <>
              <HoursDisplay
                dateKey={editorMode === "multi" ? docs[index].dateKey : undefined}
                onOpen={isPictureInPicture ? undefined : () => openPage("calendar")}
              />
              <FooterButton>
                <Link to="/landing">SP</Link>
              </FooterButton>
            </>
          }
        />
        <LogDialog />
        <SyncCoordinator />
        {panel === "dashboard" ? (
          <Suspense fallback={null}>
            <Dashboard
              close={() => {
                setPanel(null);
                requestAnimationFrame(restoreEditorFocus);
              }}
            />
          </Suspense>
        ) : panel === "unfinished" ? (
          <Unfinished
            close={() => {
              setPanel(null);
              requestAnimationFrame(restoreEditorFocus);
            }}
            openToday={() => openPage("today")}
          />
        ) : panel === "goals" ? (
          <GoalsDialog
            close={() => {
              setPanel(null);
              requestAnimationFrame(restoreEditorFocus);
            }}
          />
        ) : panel === "calendar" ? (
          <Suspense fallback={null}>
            <Calendar
              entry={calendarEntry}
              initial={calendarEntry?.date || (editorMode === "multi" && docs[index].dateKey) || dateKey(new Date())}
              openPaper={(key) => openPage("today", key)}
              close={() => {
                setPanel(null);
                requestAnimationFrame(restoreEditorFocus);
              }}
            />
          </Suspense>
        ) : (
          panel && (
            <PageDialog
              initial={panel}
              close={() => {
                setPanel(null);
                requestAnimationFrame(restoreEditorFocus);
              }}
            />
          )
        )}
        <CommandMenu
          onPage={isPictureInPicture ? undefined : openPage}
          aria-modal="true"
          open={isCommandMenuOpen}
          onClose={handleCommandMenuClose}
          editorContent={
            editorMode === "multi"
              ? (multiEditorRef.current?.getCurrentContent() ?? "")
              : (singleEditorRef.current?.getCurrentContent() ?? editorContent)
          }
          editorView={
            editorMode === "multi" ? (multiEditorRef.current?.view ?? null) : (singleEditorRef.current?.view ?? null)
          }
          onOpenHistoryModal={openHistoryModal}
        />

        <HistoryModal
          isOpen={historyModalOpen}
          onClose={() => setHistoryModalOpen(false)}
          initialTabIndex={historyModalTabIndex}
        />
      </div>
    </LazyMotion>
  );
};
