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
import { useTextSize } from "../../../utils/hooks/use-text-size";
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
import { saveRecoveryEntry } from "../../sync/recovery-history";
import { reconcileDocumentText } from "../../sync/reconcile";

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
  const { metrics: textSizeMetrics } = useTextSize();
  const cursorColor = resolveCursorColor(useAtomValue(cursorColorAtom));
  const { effectiveCursorMotion } = useCursorMotion();
  const { paperMode } = usePaperMode();

  const { editorTheme, editorHighlightStyle } = useEditorTheme(
    isDarkMode,
    isWideMode,
    currentFontValue,
    cursorColor,
    paperMode,
    textSizeMetrics.fontSizePx,
    textSizeMetrics.lineHeightPx,
  );
  const { isMobile } = useMobileDetector();

  const { isFocusMode } = useFocusMode();

  const themeCompartment = useRef(new Compartment()).current;
  const highlightCompartment = useRef(new Compartment()).current;
  const focusModeCompartment = useRef(new Compartment()).current;
  const cursorMotionCompartment = useRef(new Compartment()).current;

  // Tracks the last value the editor itself pushed into `content` plus any
  // recent in-flight echoes during rapid typing bursts so interleaved renders
  // never roll back locally typed characters.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const lastWroteFromEditorRef = useRef<string | null>(null);
  const recentEditorWritesRef = useRef<Set<string>>(new Set());
  const deferredRemoteContentRef = useRef<string | null>(null);
  const preComposeBaseRef = useRef<string | null>(null);
  const pendingEditBaseRef = useRef<string | null>(null);
  const pendingFlushRef = useRef<number | null>(null);
  const pendingEditRef = useRef<{ view: EditorView } | null>(null);

  const recordEditorWrite = (value: string) => {
    lastWroteFromEditorRef.current = value;
    const recent = recentEditorWritesRef.current;
    recent.add(value);
    if (recent.size > 64) {
      const oldest = recent.values().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
  };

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
    recentEditorWritesRef.current.clear();
    view.dispatch({
      changes: { from, to, insert: nextContent.slice(from, end) },
      annotations: [remoteSyncAnnotation.of(true), Transaction.addToHistory.of(false)],
    });
    // Preserve viewport scroll cleanly so background sync never jumps the user's reading position
    if (view.scrollDOM.scrollTop !== prevScrollTop) view.scrollDOM.scrollTop = prevScrollTop;
    if (view.scrollDOM.scrollLeft !== prevScrollLeft) view.scrollDOM.scrollLeft = prevScrollLeft;
  };

  const recoveryRetry = useRef<{ base: string | null; timer: number } | null>(null);
  const reconcileDeferredRemote = useRef<(view: EditorView, baseText: string | null) => void>(() => {});
  reconcileDeferredRemote.current = (view, baseText) => {
    const deferred = deferredRemoteContentRef.current;
    if (deferred === null || view.composing) return;
    const retry = recoveryRetry.current;
    if (retry) {
      window.clearTimeout(retry.timer);
      baseText = retry.base;
    }
    const localValue = view.state.doc.toString();
    const result = reconcileDocumentText(baseText, localValue, deferred);
    const { merged } = result;
    const noticeId = "editor-recovery-" + (documentId ?? "single");
    if (result.kind === "merged_with_recovery") {
      try {
        // A hybrid merge can differ from BOTH originals. History deduplicates retries.
        for (const version of [localValue, deferred]) {
          if (version === merged || !version.trim()) continue;
          saveRecoveryEntry({
            documentId: documentId ?? "single",
            title: version.split("\n", 1)[0].trim().slice(0, 80) || "Page",
            content: version,
            kind: "overlapping_edit",
            summary: "Preserved overlapping edits received while typing.",
          });
        }
      } catch {
        // Retain the original common base and retry with the latest typed text.
        if (!retry) {
          showToast("Recovery storage unavailable. Keep this page open and free device space. Retrying…", "error", {
            id: noticeId,
            duration: Infinity,
          });
        }
        recoveryRetry.current = {
          base: baseText,
          timer: window.setTimeout(() => {
            if (viewRef.current === view) reconcileDeferredRemote.current(view, baseText);
          }, 3000),
        };
        return;
      }
      showToast("Alternate edits saved in History → Recovery.", "info", { id: noticeId, duration: 4000 });
    } else if (retry) {
      showToast("Edits reconciled.", "info", { id: noticeId, duration: 3000 });
    }

    recoveryRetry.current = null;
    deferredRemoteContentRef.current = null;
    if (merged !== localValue) applyExternalContentToView.current(view, merged);
    // A final IME write may have reached the page store after the remote
    // edit. Commit the winner even when it matches that deferred version.
    // saveDocument already ignores writes identical to the stored page.
    if (merged === deferred && localValue === baseText && content === merged) return;
    recordEditorWrite(merged);
    if (!documentId) setGlobalContent(merged);
    onChangeRef.current?.(merged);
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
    const baseText = pendingEditBaseRef.current;
    pendingEditBaseRef.current = null;

    // If a remote update arrived during the large-doc burst and composition is settled,
    // reconcile both cleanly instead of dropping either edit.
    if (deferredRemoteContentRef.current !== null && !pending.view.composing) {
      reconcileDeferredRemote.current(pending.view, baseText);
      return;
    }

    const value = pending.view.state.doc.toString();
    recordEditorWrite(value);
    onChangeRef.current?.(value);
  };

  const debouncedSetContent = useDebouncedCallback((newContent: string) => {
    recordEditorWrite(newContent);
    // Only update if content actually changed to prevent unnecessary updates
    if (!documentId) setGlobalContent(newContent);
    // Call onChange callback if provided (for multi-editor)
    onChangeRef.current?.(newContent);
  }, 300);

  useEffect(() => {
    const flushNow = () => {
      flushPendingMultiEdit.current();
      debouncedSetContent.flush();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushNow();
    };
    window.addEventListener("pagehide", flushNow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      flushNow();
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
        recordEditorWrite(formattedText);
        if (!documentId) setGlobalContent(formattedText);
        onChangeRef.current?.(formattedText);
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
          compositionstart(_event, view) {
            if (preComposeBaseRef.current === null) {
              preComposeBaseRef.current = pendingEditBaseRef.current ?? view.state.doc.toString();
            }
          },
          compositionend(_event, view) {
            const composeBase = preComposeBaseRef.current;
            preComposeBaseRef.current = null;
            // CodeMirror clears its composing flag after the DOM handler returns.
            queueMicrotask(() => {
              if (viewRef.current !== view || view.composing) return;
              if (pendingEditRef.current) {
                pendingEditBaseRef.current = composeBase ?? pendingEditBaseRef.current;
                flushPendingMultiEdit.current();
              } else {
                reconcileDeferredRemote.current(view, composeBase);
              }
            });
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
          if (documentId && onChangeRef.current) {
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
              if (!pendingEditRef.current) {
                pendingEditBaseRef.current = persistedTr.startState.doc.toString();
              }
              pendingEditRef.current = { view: update.view };
              if (pendingFlushRef.current !== null) window.clearTimeout(pendingFlushRef.current);
              pendingFlushRef.current = window.setTimeout(() => flushPendingMultiEdit.current(), 110);
              return;
            }

            const interruptedBase = pendingEditBaseRef.current;
            if (pendingFlushRef.current !== null) {
              window.clearTimeout(pendingFlushRef.current);
              pendingFlushRef.current = null;
              pendingEditRef.current = null;
              pendingEditBaseRef.current = null;
            }
            if (deferredRemoteContentRef.current !== null && !update.view.composing) {
              // Never dispatch a merge from inside another CodeMirror update.
              queueMicrotask(() => {
                if (viewRef.current === update.view) {
                  reconcileDeferredRemote.current(update.view, interruptedBase ?? persistedTr.startState.doc.toString());
                }
              });
              return;
            }
            const value = update.state.doc.toString();
            recordEditorWrite(value);
            onChangeRef.current(value, persistedTr);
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
      if (recoveryRetry.current) window.clearTimeout(recoveryRetry.current.timer);
      recoveryRetry.current = null;
      lastWroteFromEditorRef.current = null;
      recentEditorWritesRef.current.clear();
      deferredRemoteContentRef.current = null;
      preComposeBaseRef.current = null;
      pendingEditBaseRef.current = null;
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

    // Fast O(1) guard: if `content` is our own latest write echoing back, clear pending echoes and skip.
    if (content === lastWroteFromEditorRef.current) {
      recentEditorWritesRef.current.clear();
      return;
    }

    // If `content` is an earlier echo from a rapid typing burst, never roll the editor backward.
    if (recentEditorWritesRef.current.has(content)) {
      return;
    }

    // Defer remote application during active IME composition or uncommitted large-doc burst;
    // it will reconcile cleanly once both composition and burst settle.
    if (view.composing || pendingEditRef.current || recoveryRetry.current) {
      deferredRemoteContentRef.current = content;
      return;
    }

    if (content === view.state.doc.toString()) {
      deferredRemoteContentRef.current = null;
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
