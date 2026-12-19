import "../globals.css";
import { PictureInPictureIcon } from "@phosphor-icons/react";
import { getDefaultStore, useAtomValue, useSetAtom } from "jotai";
import { activeDocumentDateKeyAtom, activeDocumentIndexAtom, documentsAtom } from "../utils/atoms/multi-document";
import { PageDialog, SaveWarning } from "../features/pages/page-dialog";
import { GoalsDialog, LogDialog } from "../features/goals/goals-dialog";
import { Unfinished } from "../features/goals/unfinished";
import { resolveVerifiedNotificationDeepLink } from "../features/notifications/push-scheduler";
import { authStateAtom } from "../features/sync/auth";
import { accountIdFromScope, scope } from "../features/sync/scope";
import { SyncCoordinator } from "../features/sync/sync-coordinator";
import { dateKey, pageTitle, type PageAction } from "../features/pages/navigation";
import { lazy, Suspense } from "react";
import { domAnimation, LazyMotion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CodeMirrorEditor } from "../features/editor/codemirror/codemirror-editor";
import type { MultiEditorRef, SingleEditorRef } from "../features/editor/editor-ref";
import { DocumentDock } from "../features/editor/multi/dock-menu";
import { MultiDocumentEditor } from "../features/editor/multi/multi-editor";
import { HistoryModal } from "../features/history/history-modal";
import { CommandMenu } from "../features/menu/command-menu";
import { SystemMenu } from "../features/menu/system-menu";
import { useDocumentPictureInPicture } from "../features/picture-in-picture/use-document-picture-in-picture";
import { HoursDisplay } from "../features/time-display/hours-display";
import { MewPill, type MewCaptureProps } from "../features/companion/mew-pill";
import { minimalLineChanges } from "../features/companion/task-format";
import { BatcatButton } from "../features/companion/batcat-button";
import { editorContentAtom } from "../utils/atoms/editor";
import { Footer } from "../utils/components/footer";
import { useCommandK } from "../utils/hooks/use-command-k";
import { useEditorMode } from "../utils/hooks/use-editor-mode";
import { useMobileDetector } from "../utils/hooks/use-mobile-detector";
import { PAPER_SURFACE_CLASS } from "../utils/hooks/use-paper-mode";
import { useViewportSync } from "../utils/hooks/use-viewport";
import { usePwa } from "../utils/hooks/use-pwa";
import {
  blurEditorForNavigation,
  initFocusPolicy,
  isTouchInteraction,
  requestEditorFocus,
  type RestoreFocusReason,
} from "../utils/focus-policy";
import { initGlobalButtonHaptics } from "../utils/haptics";

const Calendar = lazy(() => import("../features/calendar/calendar"));
const Dashboard = lazy(() => import("../features/dashboard/dashboard"));
const FitnessPage = lazy(() => import("../features/fitness/fitness-page"));
const FocusSheet = lazy(() =>
  import("../features/focus/focus-sheet").then((m) => ({ default: m.FocusSheet })),
);

export const EditorPage = () => {
  useViewportSync();
  const { canInstallApp, installApp, installInstructions } = usePwa();

  useEffect(() => {
    initFocusPolicy();
    return initGlobalButtonHaptics();
  }, []);

  const { editorMode, setMultiMode } = useEditorMode();
  const activeDateKey = useAtomValue(activeDocumentDateKeyAtom);
  const setDocs = useSetAtom(documentsAtom);
  const setIndex = useSetAtom(activeDocumentIndexAtom);
  const [panel, setPanel] = useState<PageAction | null>(null);
  const [panelLeaving, setPanelLeaving] = useState(false);
  const [calendarEntry, setCalendarEntry] = useState<import("../features/calendar/timeline").CalendarEntry>();
  useEffect(() => {
    const show = (event: Event) => {
      setCalendarEntry((event as CustomEvent).detail);
      setPanelLeaving(false);
      setPanel("calendar");
    };
    const showFitness = () => {
      setPanelLeaving(false);
      setPanel("fitness");
    };
    window.addEventListener("sp-open-calendar", show);
    window.addEventListener("sp-open-fitness", showFitness);
    return () => {
      window.removeEventListener("sp-open-calendar", show);
      window.removeEventListener("sp-open-fitness", showFitness);
    };
  }, []);
  const swipe = useRef<{ x: number; y: number } | null>(null);

  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [historyModalTabIndex, setHistoryModalTabIndex] = useState(0);
  const [focusSheetOpen, setFocusSheetOpen] = useState(false);
  const [focusSheetMode, setFocusSheetMode] = useState<"pomodoro" | "deepwork">("pomodoro");
  const [systemMenuOpen, setSystemMenuOpen] = useState(false);
  // Track any modal being open (excluding a panel already dismissing while IDB flushes)
  const [capture, setCapture] = useState<Omit<MewCaptureProps, "dismiss"> | null>(null);
  const isAnyModalOpen = !!capture || historyModalOpen || focusSheetOpen || (!!panel && !panelLeaving);
  const { isCommandMenuOpen, closeCommandMenu } = useCommandK(isAnyModalOpen);
  const hasTransientOverlay = isAnyModalOpen || isCommandMenuOpen || systemMenuOpen;
  const multiEditorRef = useRef<MultiEditorRef>(null);
  const singleEditorRef = useRef<SingleEditorRef>(null);
  const editorSlotRef = useRef<HTMLDivElement>(null);
  const [editorSurface] = useState(() => {
    const surface = document.createElement("div");
    surface.className = "z-0 h-full min-h-0 w-full flex-1";
    return surface;
  });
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

  const blurEditor = useCallback(() => {
    blurEditorForNavigation(getEditorView());
  }, [getEditorView]);

  const restoreEditorFocus = useCallback(
    (reason: RestoreFocusReason = "dialog-close") => {
      requestEditorFocus(getEditorView, reason);
    },
    [getEditorView],
  );

  const openPage = (action: PageAction, today = dateKey(new Date())) => {
    setCalendarEntry(undefined);
    setPanelLeaving(false);
    if (isTouchInteraction()) {
      blurEditor();
    }
    if (action !== "today") {
      setPanel(action);
      return;
    }
    setPanel(null);
    const docs = getDefaultStore().get(documentsAtom);
    const found = docs.findIndex((doc) => doc.dateKey === today);
    if (found === -1)
      setDocs((prev) => [...prev, { id: crypto.randomUUID(), dateKey: today, content: "", lastModified: Date.now() }]);
    setMultiMode();
    setIndex(found === -1 ? docs.length : found);
  };

  const { closePictureInPicture, isPictureInPicture, isPictureInPictureSupported, openPictureInPicture } =
    useDocumentPictureInPicture({
      editorSlotRef,
      editorSurface,
      getEditorView,
    });

  const togglePictureInPicture = isPictureInPicture ? closePictureInPicture : openPictureInPicture;

  // Ownership-verified notification click deep-linking (URL query or SW postMessage)
  useEffect(() => {
    const openVerified = (input: { ownerId?: string | null; date?: string | null; blockId?: string | null }) => {
      const auth = getDefaultStore().get(authStateAtom);
      const verified = resolveVerifiedNotificationDeepLink(
        input,
        auth.status === "signed_in" ? (auth.user?.id ?? null) : null,
        accountIdFromScope(scope),
      );
      if (!verified) return;
      setCalendarEntry({ date: verified.date, blockId: verified.blockId });
      setPanel("calendar");
    };

    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      if (params.has("sp_cal_block") && params.has("sp_cal_date")) {
        openVerified({
          ownerId: params.get("sp_cal_owner"),
          date: params.get("sp_cal_date"),
          blockId: params.get("sp_cal_block"),
        });
        params.delete("sp_cal_owner");
        params.delete("sp_cal_date");
        params.delete("sp_cal_block");
        const nextQuery = params.toString();
        const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ""}${window.location.hash}`;
        window.history.replaceState(null, "", nextUrl);
      }
    }

    const onSwMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; ownerId?: string; date?: string; blockId?: string } | null;
      if (msg?.type === "sp-open-calendar-block") {
        openVerified(msg);
      }
    };
    navigator.serviceWorker?.addEventListener?.("message", onSwMessage);
    return () => {
      navigator.serviceWorker?.removeEventListener?.("message", onSwMessage);
    };
  }, []);

  // Unified snapshot restore event handler
  useEffect(() => {
    const handleContentRestored = (event: CustomEvent<{ content: string }>) => {
      const restoredContent = event.detail.content;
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

  const handleCommandMenuClose = useCallback(() => {
    closeCommandMenu();
    restoreEditorFocus("command-menu-close");
  }, [closeCommandMenu, restoreEditorFocus]);

  const openHistoryModal = (tabIndex: number) => {
    if (isTouchInteraction()) blurEditor();
    setHistoryModalTabIndex(tabIndex);
    setHistoryModalOpen(true);
  };

  const openFocusSheet = useCallback(
    (mode: "pomodoro" | "deepwork" = "pomodoro") => {
      if (isTouchInteraction()) blurEditor();
      setFocusSheetMode(mode);
      setFocusSheetOpen(true);
    },
    [blurEditor],
  );

  const closeFocusSheet = useCallback(() => {
    setFocusSheetOpen(false);
    restoreEditorFocus("dialog-close");
  }, [restoreEditorFocus]);

  const closePanel = useCallback(() => {
    setPanelLeaving(false);
    setPanel(null);
    restoreEditorFocus("dialog-close");
  }, [restoreEditorFocus]);

  // Dismiss open transient overlays on Android Back / browser Back before leaving the app
  useEffect(() => {
    if (window.location.pathname !== "/") return;
    const state = (window.history.state ?? {}) as Record<string, unknown>;
    if (hasTransientOverlay) {
      if (state.spOverlay === false) {
        window.history.replaceState({ ...state, spOverlay: true }, "");
      } else if (state.spOverlay !== true) {
        window.history.pushState({ ...state, spOverlay: true }, "");
      }
    } else if (state.spOverlay === true) {
      window.history.replaceState({ ...state, spOverlay: false }, "");
    }
  }, [hasTransientOverlay]);

  useEffect(() => {
    const onPopState = () => {
      if (capture) {
        setCapture(null);
        return;
      }
      if (isCommandMenuOpen) {
        closeCommandMenu();
        restoreEditorFocus("command-menu-close");
        return;
      }
      if (historyModalOpen) {
        setHistoryModalOpen(false);
        restoreEditorFocus("dialog-close");
        return;
      }
      if (focusSheetOpen) {
        closeFocusSheet();
        return;
      }
      if (panel) {
        closePanel();
        return;
      }
      if (systemMenuOpen) {
        window.dispatchEvent(new CustomEvent("sp-dismiss-transient"));
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [capture, isCommandMenuOpen, closeCommandMenu, restoreEditorFocus, historyModalOpen, focusSheetOpen, closeFocusSheet, panel, closePanel, systemMenuOpen]);

  return (
    <LazyMotion features={domAnimation} strict>
      <div className={`sp-app-shell antialiased ${PAPER_SURFACE_CLASS}`}>
        <SaveWarning />
        <div
          ref={editorSlotRef}
          className="relative flex min-h-0 flex-1 touch-pan-y touch-pinch-zoom overflow-hidden"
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
            <div className="flex flex-1 flex-col items-center justify-center gap-4 text-[var(--sp-text-secondary)]">
              <PictureInPictureIcon className="size-8" weight="regular" />
              <p className="text-sm">Editing in Picture-in-Picture</p>
              <button
                type="button"
                className="rounded-md px-3 py-2 text-sm text-[var(--sp-text)] transition-colors hover:bg-[var(--sp-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sp-focus-ring)]"
                onClick={closePictureInPicture}
              >
                Return editor
              </button>
            </div>
          ) : null}
        </div>

        <Footer
          autoHide={true}
          forceVisible={hasTransientOverlay}
          leftContent={
            <SystemMenu
              onPage={isPictureInPicture ? undefined : openPage}
              onOpenFocus={isPictureInPicture ? undefined : openFocusSheet}
              onOpenHistoryModal={openHistoryModal}
              onRestoreEditorFocus={restoreEditorFocus}
              onBlurEditor={blurEditor}
              isFloating={isPictureInPicture}
              onToggleFloat={isPictureInPictureSupported ? togglePictureInPicture : undefined}
              canInstallApp={canInstallApp}
              onInstallApp={() => void installApp()}
              installInstructions={installInstructions}
              onOpenChange={setSystemMenuOpen}
            />
          }
          centerContent={
            isMobile || editorMode === "single" || isPictureInPicture ? null : (
              <DocumentDock
                onNew={() => openPage("new")}
                onNavigate={(targetIndex) => multiEditorRef.current?.navigateToDocument(targetIndex)}
              />
            )
          }
          rightContent={
            <>
              <HoursDisplay
                dateKey={editorMode === "multi" ? activeDateKey : undefined}
                onOpen={isPictureInPicture ? undefined : () => openPage("calendar")}
              />
              <BatcatButton
                onClick={() => {
                  const view = getEditorView();
                  if (!view) return;
                  blurEditor();
                  const store = getDefaultStore();
                  const page = store.get(documentsAtom)[store.get(activeDocumentIndexAtom)];
                  const openedDocId = page?.id;
                  const canEditActiveView = (activeView: ReturnType<typeof getEditorView>) => {
                    if (!activeView?.dom.isConnected || activeView.state.readOnly) return false;
                    if (editorMode !== "multi") return activeView === view;
                    const currentPage = getDefaultStore().get(documentsAtom)[
                      getDefaultStore().get(activeDocumentIndexAtom)
                    ];
                    return Boolean(currentPage && (!openedDocId || currentPage.id === openedDocId));
                  };
                  setCapture({
                    destination: editorMode === "multi" && page ? pageTitle(page) : "this page",
                    readLiveContent: () => {
                      const activeView = getEditorView();
                      if (!canEditActiveView(activeView)) return null;
                      return activeView!.state.doc.toString();
                    },
                    add: (text) => {
                      const activeView = getEditorView();
                      if (!canEditActiveView(activeView)) return false;
                      const end = activeView!.state.doc.length;
                      const prefix = activeView!.state.doc.lineAt(end).length ? "\n" : "";
                      const task = prefix + "- [ ] " + text;
                      activeView!.dispatch({
                        changes: { from: end, insert: task },
                        selection: { anchor: end + task.length },
                        scrollIntoView: true,
                        userEvent: "input.paste",
                      });
                      return true;
                    },
                    applyContent: (nextContent, userEvent = "input.paste") => {
                      const activeView = getEditorView();
                      if (!canEditActiveView(activeView)) return false;
                      const currentText = activeView!.state.doc.toString();
                      const changes = minimalLineChanges(currentText, nextContent);
                      if (!changes.length) return true;
                      let shift = 0;
                      for (let i = 0; i < changes.length - 1; i++) {
                        shift += changes[i].insert.length - (changes[i].to - changes[i].from);
                      }
                      const last = changes[changes.length - 1];
                      const anchor = Math.max(0, Math.min(nextContent.length, last.from + shift + last.insert.length));
                      activeView!.dispatch({
                        changes,
                        selection: { anchor },
                        scrollIntoView: true,
                        userEvent,
                      });
                      return true;
                    },
                    removeLines: (lines, ids) => {
                      const activeView = getEditorView();
                      if (!activeView?.dom.isConnected || activeView.state.readOnly) return false;
                      const doc = activeView.state.doc;
                      const remaining = lines.map((l) => `- [ ] ${l}`);
                      const changes: { from: number; to: number }[] = [];
                      const store = getDefaultStore();
                      const page = store.get(documentsAtom)[store.get(activeDocumentIndexAtom)];
                      const offsets = new Set(page?.tasks?.filter(t=>ids.includes(t.id)).map(t=>t.from));
                      if(ids.length && page?.content !== doc.toString()) return false;
                      const allLines = ids.length ? [] : doc.toString().split("\n");
                      for (let lineNo = doc.lines; lineNo >= 1 && remaining.length > 0; lineNo--) {
                        const line = doc.line(lineNo);
                        if(ids.length && !offsets.has(line.from))continue;
                        const idx = remaining.indexOf(line.text);
                        if(idx>=0 && !ids.length && allLines.filter(x=>x===line.text).length!==1)continue;
                        if (idx === -1) continue;
                        remaining.splice(idx, 1);
                        const from = lineNo > 1 ? line.from - 1 : line.from;
                        const to = lineNo === 1 && doc.lines > 1 ? line.to + 1 : line.to;
                        changes.push({ from, to });
                      }
                      if (!changes.length || remaining.length) return false;
                      changes.sort((a, b) => a.from - b.from);
                      activeView.dispatch({ changes, userEvent: "delete.mewUndo" });
                      return true;
                    },
                    completeLine: (query,target) => {
                      const activeView = getEditorView();
                      if (!activeView?.dom.isConnected || activeView.state.readOnly) return null;
                      const doc = activeView.state.doc;
                      const terms = query
                        .toLowerCase()
                        .split(/\s+/)
                        .filter((w) => w.length > 1);
                      for (let lineNo = 1; lineNo <= doc.lines; lineNo++) {
                        const line = doc.line(lineNo);
                        if(target && line.from!==target.from)continue;
                        const match = /^(\s*[-*]\s)\[ \](\s+)(.+)$/.exec(line.text);
                        if (!match) continue;
                        const bodyLower = match[3].toLowerCase();
                        if (
                          !bodyLower.includes(query.toLowerCase()) &&
                          !(terms.length > 0 && terms.every((t) => bodyLower.includes(t)))
                        ) {
                          continue;
                        }
                        const updated = line.text.replace(/^(\s*[-*]\s)\[ \]/, "$1[x]");
                        activeView.dispatch({
                          changes: { from: line.from, to: line.to, insert: updated },
                          scrollIntoView: true,
                          userEvent: "input.mewComplete",
                        });
                        const originalText = line.text;
                        return {
                          title: match[3].trim(),
                          undo: () => {
                            const v = getEditorView();
                            if (!v?.dom.isConnected || v.state.readOnly) return false;
                            const store = getDefaultStore();
                            const page = store.get(documentsAtom)[store.get(activeDocumentIndexAtom)];
                            const completed = page?.tasks?.find(t=>t.id===target?.id);
                            if(target && (page?.id!==target.page || !completed || page.content!==v.state.doc.toString()))return false;
                            for (let n = 1; n <= v.state.doc.lines; n++) {
                              const l = v.state.doc.line(n);
                              if (l.text === updated && (!target || l.from===completed?.from)) {
                                v.dispatch({
                                  changes: { from: l.from, to: l.to, insert: originalText },
                                  userEvent: "delete.mewUndo",
                                });
                                return true;
                              }
                            }
                            return false;
                          },
                        };
                      }
                      return null;
                    },
                    openView: (target) => {
                      if (isPictureInPicture) return false;
                      if (target === "focus") {
                        openFocusSheet("pomodoro");
                        return true;
                      }
                      if (target === "deepwork") {
                        openFocusSheet("deepwork");
                        return true;
                      }
                      openPage(target);
                      return true;
                    },
                  });
                }}
              />
            </>
          }
        />
        {capture && <MewPill {...capture} dismiss={() => setCapture(null)} />}
        <LogDialog />
        <SyncCoordinator />
        {panel === "dashboard" ? (
          <Suspense fallback={null}>
            <Dashboard close={closePanel} />
          </Suspense>
        ) : panel === "fitness" ? (
          <Suspense fallback={null}>
            <FitnessPage close={closePanel} />
          </Suspense>
        ) : panel === "unfinished" ? (
          <Unfinished close={closePanel} openToday={() => openPage("today")} />
        ) : panel === "goals" ? (
          <GoalsDialog close={closePanel} />
        ) : panel === "calendar" ? (
          <Suspense fallback={null}>
            <Calendar
              entry={calendarEntry}
              initial={calendarEntry?.date || (editorMode === "multi" && activeDateKey) || dateKey(new Date())}
              openPaper={(key) => openPage("today", key)}
              onLeaving={() => setPanelLeaving(true)}
              close={closePanel}
            />
          </Suspense>
        ) : (
          panel && <PageDialog initial={panel} close={closePanel} />
        )}
        <CommandMenu
          onPage={isPictureInPicture ? undefined : openPage}
          onOpenFocus={isPictureInPicture ? undefined : openFocusSheet}
          aria-modal="true"
          open={isCommandMenuOpen}
          onClose={handleCommandMenuClose}
          editorContent={
            isCommandMenuOpen
              ? editorMode === "multi"
                ? (multiEditorRef.current?.getCurrentContent() ?? "")
                : (singleEditorRef.current?.getCurrentContent() ?? getDefaultStore().get(editorContentAtom))
              : ""
          }
          editorView={
            editorMode === "multi" ? (multiEditorRef.current?.view ?? null) : (singleEditorRef.current?.view ?? null)
          }
          onOpenHistoryModal={openHistoryModal}
        />

        <HistoryModal
          isOpen={historyModalOpen}
          onClose={() => {
            setHistoryModalOpen(false);
            restoreEditorFocus("dialog-close");
          }}
          initialTabIndex={historyModalTabIndex}
        />
        {focusSheetOpen && (
          <Suspense fallback={null}>
            <FocusSheet
              close={closeFocusSheet}
              initialMode={focusSheetMode}
              sourcePageId={
                editorMode === "multi"
                  ? getDefaultStore().get(documentsAtom)[getDefaultStore().get(activeDocumentIndexAtom)]?.id
                  : undefined
              }
            />
          </Suspense>
        )}
      </div>
    </LazyMotion>
  );
};
