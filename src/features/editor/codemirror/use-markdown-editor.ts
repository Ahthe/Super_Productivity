import { defaultKeymap, historyKeymap, history } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { Annotation, Compartment, EditorState, Prec, Transaction } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { useAtom, useAtomValue } from "jotai";
import { useRef, useEffect, useLayoutEffect } from "react";
import { showToast } from "../../../utils/components/toast";
import { useEditorWidth } from "../../../utils/hooks/use-editor-width";
import { useTheme } from "../../../utils/hooks/use-theme";
import { formatEditorView, useMarkdownFormatter } from "../markdown/formatter/format-editor";
import { taskStorage } from "../tasks/task-storage";
import { getDefaultStore } from "jotai";
import { documentsAtom } from "../../../utils/atoms/multi-document";
import { taskHistory } from "../../goals/tasks";
import { inlineModules } from "../../modules/extension";
import { paperLabels } from "./paper-labels";
import { tags } from "../../goals/model";
import { autocompletion } from "@codemirror/autocomplete";
import { createDefaultTaskHandler, createChecklistPlugin } from "./tasklist";
import { registerTaskHandler } from "./tasklist/task-close";
import { saveSnapshotWithToast } from "../../snapshots/snapshot-storage";
import { useEditorTheme } from "./use-editor-theme";
import { useTaskAutoFlush } from "../../../utils/hooks/use-task-auto-flush";
import { useMobileDetector } from "../../../utils/hooks/use-mobile-detector";
import { urlClickPlugin, urlHoverTooltip } from "./url-click";
import { useDebouncedCallback } from "use-debounce";
import { editorContentAtom } from "../../../utils/atoms/editor";
import { currentFontValueAtom } from "../../../utils/hooks/use-font";
import { cursorColorAtom, resolveCursorColor } from "../../../utils/hooks/use-cursor-color";
import { useCursorMotion } from "../../../utils/hooks/use-cursor-motion";
import { createCursorLayer } from "./cursor-layer";
import { useFocusMode } from "../../../utils/hooks/use-focus-mode";
import { focusModeExtension } from "./focus-mode";
import { typewriterPlaceholder } from "./typewriter-placeholder";
import { isPersistedEdit } from "./persisted-edit";
import { usePaperMode } from "../../../utils/hooks/use-paper-mode";
import { shouldAutoFocusEditorOnLoad } from "../../../utils/focus-policy";
import { consumeEditorCheckpoint } from "../../../utils/hooks/use-pwa";

export const remoteSyncAnnotation = Annotation.define<boolean>();

const useTaskHandler = (managed: boolean) => {
  const { taskAutoFlushMode } = useTaskAutoFlush();
  const handlerRef = useRef(createDefaultTaskHandler(taskStorage, taskAutoFlushMode, managed));
  useEffect(() => {
    handlerRef.current = createDefaultTaskHandler(taskStorage, taskAutoFlushMode, managed);
    registerTaskHandler(handlerRef.current);
    return () => registerTaskHandler(undefined);
  }, [taskAutoFlushMode, managed]);
  return handlerRef;
};

export const useMarkdownEditor = (
  initialContent?: string,
  documentId?: string,
  onChange?: (content: string, tr?: import("@codemirror/state").Transaction) => void,
) => {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  // Use initial content if provided, otherwise fall back to editorContentAtom for backwards compatibility
  const [globalContent, setGlobalContent] = useAtom(editorContentAtom);
  const content = documentId ? (initialContent ?? "") : globalContent;

  const formatterRef = useMarkdownFormatter();
  const taskHandlerRef = useTaskHandler(!!documentId);

  const { isDarkMode } = useTheme();
  const { isWideMode } = useEditorWidth();
  const currentFontValue = useAtomValue(currentFontValueAtom);
  const cursorColor = resolveCursorColor(useAtomValue(cursorColorAtom));
  const { effectiveCursorMotion } = useCursorMotion();
  const { paperMode } = usePaperMode();

  const { editorTheme, editorHighlightStyle } = useEditorTheme(
    isDarkMode,
    isWideMode,
    currentFontValue,
    cursorColor,
    paperMode,
  );
  const { isMobile } = useMobileDetector();

  const { isFocusMode } = useFocusMode();

  const themeCompartment = useRef(new Compartment()).current;
  const highlightCompartment = useRef(new Compartment()).current;
  const focusModeCompartment = useRef(new Compartment()).current;
  const cursorMotionCompartment = useRef(new Compartment()).current;

  // Tracks the last value the editor itself pushed into `content`. When the
  // sync effect below sees `content` equal this ref, it knows the value is its
  // own debounced echo (possibly already stale because the user kept typing)
  // and must not roll the editor back.
  const lastWroteFromEditorRef = useRef<string | null>(null);
  const deferredRemoteContentRef = useRef<string | null>(null);
  const pendingFlushRef = useRef<number | null>(null);
  const pendingEditRef = useRef<{ view: EditorView } | null>(null);

  const applyExternalContentToView = useRef<(view: EditorView, nextContent: string) => void>(() => {});
  applyExternalContentToView.current = (view: EditorView, nextContent: string) => {
    const currentDocContent = view.state.doc.toString();
    if (nextContent === currentDocContent) return;

    let from = 0;
    let to = currentDocContent.length;
    let end = nextContent.length;
    while (from < to && from < end && currentDocContent[from] === nextContent[from]) from++;
    while (to > from && end > from && currentDocContent[to - 1] === nextContent[end - 1]) {
      to--;
      end--;
    }
    const prevScrollTop = view.scrollDOM.scrollTop;
    const prevScrollLeft = view.scrollDOM.scrollLeft;
    lastWroteFromEditorRef.current = null;
    view.dispatch({
      changes: { from, to, insert: nextContent.slice(from, end) },
      annotations: [remoteSyncAnnotation.of(true), Transaction.addToHistory.of(false)],
    });
    // Preserve viewport scroll cleanly so background sync never jumps the user's reading position
    if (view.scrollDOM.scrollTop !== prevScrollTop) view.scrollDOM.scrollTop = prevScrollTop;
    if (view.scrollDOM.scrollLeft !== prevScrollLeft) view.scrollDOM.scrollLeft = prevScrollLeft;
  };

  const flushPendingMultiEdit = useRef<() => void>(() => {});
  flushPendingMultiEdit.current = () => {
    if (pendingFlushRef.current !== null) {
      window.clearTimeout(pendingFlushRef.current);
      pendingFlushRef.current = null;
    }
    const pending = pendingEditRef.current;
    if (!pending) return;
    pendingEditRef.current = null;
    const value = pending.view.state.doc.toString();
    lastWroteFromEditorRef.current = value;
    onChange?.(value);
  };

  const debouncedSetContent = useDebouncedCallback((newContent: string) => {
    lastWroteFromEditorRef.current = newContent;
    // Only update if content actually changed to prevent unnecessary updates
    if (!documentId) setGlobalContent(newContent);
    // Call onChange callback if provided (for multi-editor)
    onChange?.(newContent);
  }, 300);

  useEffect(() => {
    const flushNow = () => flushPendingMultiEdit.current();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushNow();
    };
    window.addEventListener("pagehide", flushNow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      flushNow();
      debouncedSetContent.cancel();
      window.removeEventListener("pagehide", flushNow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [debouncedSetContent]);

  const onFormat = async () => {
    const view = viewRef.current;
    if (!view) return false;
    if (!formatterRef.current) {
      showToast("Formatter not initialized yet", "error");
      return false;
    }
    try {
      const formattedText = await formatEditorView(view, formatterRef.current);
      if (formattedText !== null) {
        // Persist formatted content to state/storage and notify listeners
        lastWroteFromEditorRef.current = formattedText;
        if (!documentId) setGlobalContent(formattedText);
        onChange?.(formattedText);
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown";
      showToast(`Error formatting document: ${message}`, "error");
      return false;
    }
  };

  const onSaveSnapshot = async () => {
    const view = viewRef.current;
    if (!view) return false;
    return saveSnapshotWithToast(view.state.doc.toString());
  };

  useLayoutEffect(() => {
    if (!editorRef.current || viewRef.current) return;

    const state = EditorState.create({
      doc: content,
      extensions: [
        keymap.of(defaultKeymap),
        inlineModules(documentId),
        paperLabels,
        history({ minDepth: 50, newGroupDelay: 250 }),
        ...(documentId
          ? [
              taskHistory(() =>
                getDefaultStore()
                  .get(documentsAtom)
                  .find((d) => d.id === documentId),
              ),
              autocompletion({
                override: [
                  (ctx) => {
                    const hit = ctx.matchBefore(/#[\p{L}\d_-]*$/u);
                    if (!hit || ctx.state.doc.sliceString(ctx.state.doc.lineAt(ctx.pos).from, hit.from).trim())
                      return null;
                    return {
                      from: hit.from,
                      options: tags().map((t) => ({ label: "#" + t.alias, detail: t.goalId ? "Goal" : "Category" })),
                    };
                  },
                ],
              }),
            ]
          : []),
        keymap.of(historyKeymap),

        // Task key bindings with high priority BEFORE markdown extension
        Prec.high(createChecklistPlugin(taskHandlerRef.current)),

        markdown({
          base: markdownLanguage,
          codeLanguages: languages,
          addKeymap: true,
        }),

        EditorView.lineWrapping,
        // Keep ~2–3 comfortable lines of breathing room beneath the caret above footer/keyboard
        EditorView.scrollMargins.of((view) => ({
          top: 16,
          bottom: Math.min(96, Math.max(56, Math.round(view.dom.clientHeight * 0.22))),
        })),
        cursorMotionCompartment.of(createCursorLayer(effectiveCursorMotion)),
        EditorView.domEventHandlers({
          blur() {
            flushPendingMultiEdit.current();
          },
          compositionend(_event, view) {
            const deferred = deferredRemoteContentRef.current;
            if (deferred !== null) {
              deferredRemoteContentRef.current = null;
              applyExternalContentToView.current(view, deferred);
            }
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged) {
            const sel = update.state.selection.main;
            (window as unknown as { __SP_ACTIVE_SELECTION__?: { anchor: number; head: number } }).__SP_ACTIVE_SELECTION__ =
              { anchor: sel.anchor, head: sel.head };
          }
          // Skip programmatic changes (restore, external sync); save anything the user did, undo included
          const persistedTr = update.transactions.find(isPersistedEdit);
          if (!persistedTr) return;
          if (documentId && onChange) {
            // For large documents (> 6 KB) during ordinary single-line typing or backspace bursts,
            // coalesce full doc.toString() + React/IDB commit for 110ms so key-to-paint stays smooth
            // on both desktop and mobile. Structural, checkbox, label, undo, paste, blur, and
            // pagehide/visibilitychange transitions commit immediately.
            const isSingleLineInput =
              update.state.doc.length > 6144 &&
              (persistedTr.isUserEvent("input.type") || persistedTr.isUserEvent("delete.backward") || persistedTr.isUserEvent("delete.forward")) &&
              !persistedTr.isUserEvent("input.toggleTask") &&
              !persistedTr.isUserEvent("move.task") &&
              persistedTr.startState.doc.lines === persistedTr.newDoc.lines;

            let isLargePlainBurst = false;
            if (isSingleLineInput) {
              const head = persistedTr.newSelection.main.head;
              const newLine = persistedTr.newDoc.lineAt(head);
              const oldLine = persistedTr.startState.doc.line(newLine.number);
              const newTxt = newLine.text;
              const oldTxt = oldLine.text;
              const touchesSpecial =
                newTxt.includes("@") ||
                oldTxt.includes("@") ||
                newTxt.includes("#") ||
                oldTxt.includes("#") ||
                newTxt.includes("```") ||
                newTxt.includes("~~~") ||
                newTxt.trimStart().startsWith("/") ||
                oldTxt.trimStart().startsWith("/");
              const checkboxPrefix = (s: string) => s.match(/^\s*[-*]\s+\[[ xX]\]/)?.[0] ?? "";
              if (!touchesSpecial && checkboxPrefix(oldTxt) === checkboxPrefix(newTxt)) {
                isLargePlainBurst = true;
              }
            }

            if (isLargePlainBurst) {
              pendingEditRef.current = { view: update.view };
              if (pendingFlushRef.current !== null) window.clearTimeout(pendingFlushRef.current);
              pendingFlushRef.current = window.setTimeout(() => flushPendingMultiEdit.current(), 110);
              return;
            }

            if (pendingFlushRef.current !== null) {
              window.clearTimeout(pendingFlushRef.current);
              pendingFlushRef.current = null;
              pendingEditRef.current = null;
            }
            const value = update.state.doc.toString();
            lastWroteFromEditorRef.current = value;
            onChange(value, persistedTr);
          } else {
            debouncedSetContent(update.state.doc.toString());
          }
        }),

        themeCompartment.of(editorTheme),
        highlightCompartment.of(editorHighlightStyle),
        focusModeCompartment.of(isFocusMode ? focusModeExtension : []),
        // Only show placeholder on non-mobile devices
        ...(isMobile ? [] : [typewriterPlaceholder()]),

        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              void onFormat();
              return true;
            },
            preventDefault: true,
          },
          {
            key: "Mod-Shift-s",
            run: () => {
              void onSaveSnapshot();
              return true;
            },
            preventDefault: true,
          },
        ]),
        urlClickPlugin,
        urlHoverTooltip,
      ],
    });
    viewRef.current = new EditorView({ state, parent: editorRef.current });
    // Restore scroll position & selection after a deliberate PWA update reload (never summoning mobile keyboard)
    const checkpoint = consumeEditorCheckpoint(documentId);
    if (checkpoint && viewRef.current) {
      const view = viewRef.current;
      const len = view.state.doc.length;
      const anchor = Math.max(0, Math.min(len, checkpoint.selectionAnchor));
      const head = Math.max(0, Math.min(len, checkpoint.selectionHead));
      if (anchor !== 0 || head !== 0) {
        view.dispatch({ selection: { anchor, head } });
      }
      if (checkpoint.scrollTop > 0) {
        requestAnimationFrame(() => {
          if (view.dom.isConnected) view.scrollDOM.scrollTop = checkpoint.scrollTop;
        });
      }
    }
    if (shouldAutoFocusEditorOnLoad()) {
      viewRef.current.focus();
    }
    let alive = true;
    document.fonts?.ready.then(() => {
      if (alive) viewRef.current?.requestMeasure();
    });

    return () => {
      alive = false;
      flushPendingMultiEdit.current();
      lastWroteFromEditorRef.current = null;
      viewRef.current?.destroy();
      viewRef.current = null;
    };
  }, [documentId]); // Re-initialize when documentId changes

  // Update theme when dark mode changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [themeCompartment.reconfigure(editorTheme), highlightCompartment.reconfigure(editorHighlightStyle)],
    });
  }, [highlightCompartment.reconfigure, themeCompartment.reconfigure, editorTheme, editorHighlightStyle]);

  // Toggle focus mode (paragraph dimming)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: focusModeCompartment.reconfigure(isFocusMode ? focusModeExtension : []),
    });
  }, [focusModeCompartment.reconfigure, isFocusMode]);

  // Reconfigure cursor motion engine when user preference or reduced-motion changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: cursorMotionCompartment.reconfigure(createCursorLayer(effectiveCursorMotion)),
    });
  }, [cursorMotionCompartment, effectiveCursorMotion]);

  // Apply committed external/remote updates cleanly via minimal CodeMirror transactions
  // without interrupting IME composition, jumping scroll, polluting undo, or stealing focus.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;

    // Fast O(1) guard: if `content` is our own write echoing back, skip.
    if (content === lastWroteFromEditorRef.current) {
      return;
    }

    // Defer remote application during active IME composition or uncommitted large-doc burst;
    // it will apply immediately as soon as composition/burst settles.
    if (view.composing || pendingEditRef.current) {
      deferredRemoteContentRef.current = content;
      return;
    }

    deferredRemoteContentRef.current = null;
    applyExternalContentToView.current(view, content);
  }, [content, documentId]);

  return {
    editor: editorRef,
    view: viewRef,
    onFormat: viewRef.current ? () => onFormat() : undefined,
    onSaveSnapshot: viewRef.current ? () => onSaveSnapshot() : undefined,
  };
};
