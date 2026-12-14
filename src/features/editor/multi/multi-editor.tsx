import { useAtom } from "jotai";
import { activeDocumentIndexAtom, documentsAtom } from "../../../utils/atoms/multi-document";
import { CodeMirrorEditor } from "../codemirror/codemirror-editor";
import { useRef, useEffect, useImperativeHandle, useCallback } from "react";
import { DocumentNavigation } from "./document-navigation";
import { MultiDocumentProvider } from "./multi-context";
import type { SingleEditorRef, MultiEditorRef } from "../editor-ref";
import { m } from "motion/react";
import { updatePaper } from "../../goals/tasks";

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

  const activeId = documents[activeIndex].id;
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
      if (index >= 0 && index < documents.length) setActiveIndex(index);
    },
    [documents.length, setActiveIndex],
  );

  useImperativeHandle(
    ref,
    () => ({
      get view() {
        return editorRef.current?.view ?? null;
      },
      getCurrentContent: () => editorRef.current?.getCurrentContent() ?? documents[activeIndex].content,
      setContent: (content: string) => {
        saveDocument(content);
        editorRef.current?.setContent(content);
      },
      navigateToDocument,
    }),
    [navigateToDocument, documents, activeIndex, saveDocument],
  );

  useEffect(() => {
    if (activeId) editorRef.current?.view?.focus();
  }, [activeId]);

  return (
    <div className="relative h-full w-full overflow-hidden">
      <m.div
        key={documents[activeIndex].id}
        className="h-full w-full"
        initial={transitionsEnabled ? { opacity: 0 } : false}
        animate={{ opacity: 1 }}
        exit={transitionsEnabled ? { opacity: 0 } : undefined}
        transition={{ duration: transitionsEnabled ? 0.14 : 0, ease: "easeInOut" }}
      >
        <CodeMirrorEditor
          ref={editorRef}
          initialContent={documents[activeIndex].content}
          documentId={documents[activeIndex].id}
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
