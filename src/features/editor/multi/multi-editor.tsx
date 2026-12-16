import { getDefaultStore, useAtom } from "jotai";
import { activeDocumentIndexAtom, documentsAtom } from "../../../utils/atoms/multi-document";
import { CodeMirrorEditor } from "../codemirror/codemirror-editor";
import { useRef, useEffect, useImperativeHandle, useCallback } from "react";
import { DocumentNavigation } from "./document-navigation";
import { MultiDocumentProvider } from "./multi-context";
import type { SingleEditorRef, MultiEditorRef } from "../editor-ref";
import { m } from "motion/react";
import { updatePaper } from "../../goals/tasks";
import { requestEditorFocus } from "../../../utils/focus-policy";

type MultiDocumentEditorProps = {
  ref?: React.Ref<MultiEditorRef>;
  transitionsEnabled?: boolean;
  navigationEnabled?: boolean;
};

export const MultiDocumentEditor = ({
  ref,
  transitionsEnabled = true,
  navigationEnabled = true,
}: MultiDocumentEditorProps) => {
  const [activeIndex, setActiveIndex] = useAtom(activeDocumentIndexAtom);
  const [documents, setDocuments] = useAtom(documentsAtom);
  const editorRef = useRef<SingleEditorRef | null>(null);

  const activeDoc = documents[activeIndex] ?? documents[0];
  const activeId = activeDoc?.id ?? "";
  const saveDocument = useCallback(
    (content: string, tr?: import("@codemirror/state").Transaction) => {
      setDocuments((prev) => {
        const index = prev.findIndex((d) => d.id === activeId);
        if (index < 0 || (prev[index].content === content && !tr?.isUserEvent("move.task"))) return prev;
        const updated = [...prev];
        updated[index] = updatePaper(prev[index], content, tr);
        return updated;
      });
    },
    [activeId, setDocuments],
  );

  const navigateToDocument = useCallback(
    (index: number) => {
      const count = getDefaultStore().get(documentsAtom).length;
      if (index >= 0 && index < count) setActiveIndex(index);
    },
    [setActiveIndex],
  );

  useImperativeHandle(
    ref,
    () => ({
      get view() {
        return editorRef.current?.view ?? null;
      },
      getCurrentContent: () => {
        if (editorRef.current) return editorRef.current.getCurrentContent();
        const store = getDefaultStore();
        const docs = store.get(documentsAtom);
        const idx = store.get(activeDocumentIndexAtom);
        return (docs[idx] ?? docs[0])?.content ?? "";
      },
      setContent: (content: string) => {
        saveDocument(content);
        editorRef.current?.setContent(content);
      },
      navigateToDocument,
    }),
    [navigateToDocument, saveDocument],
  );

  useEffect(() => {
    if (!activeId) return;
    requestEditorFocus(() => editorRef.current?.view, "page-switch", { immediate: true });
  }, [activeId]);

  return (
    <div className="relative h-full w-full overflow-hidden">
      <m.div
        key={activeId}
        className="h-full w-full"
        initial={transitionsEnabled ? { opacity: 0 } : false}
        animate={{ opacity: 1 }}
        exit={transitionsEnabled ? { opacity: 0 } : undefined}
        transition={{ duration: transitionsEnabled ? 0.14 : 0, ease: "easeInOut" }}
      >
        <CodeMirrorEditor
          ref={editorRef}
          initialContent={activeDoc?.content ?? ""}
          documentId={activeId}
          onChange={saveDocument}
        />
      </m.div>

      {navigationEnabled && (
        <MultiDocumentProvider navigateToDocument={navigateToDocument}>
          <DocumentNavigation />
        </MultiDocumentProvider>
      )}
    </div>
  );
};
