import { scoped } from "../features/sync/scope";
export const LOCAL_STORAGE_KEYS = {
  EDITOR_CONTENT: scoped("ephe:editor-content"),
  COMPLETED_TASKS: scoped("ephe:completed-tasks"),
  SNAPSHOTS: scoped("ephe:snapshots"),
  THEME: "ephe:theme",
  EDITOR_WIDTH: "ephe:editor-width",
  PAPER_MODE: "ephe:paper-mode",
  PREVIEW_MODE: "ephe:preview-mode",
  TOC_MODE: "ephe:toc-mode",
  TASK_AUTO_FLUSH_MODE: "ephe:task-auto-flush-mode",
  FOCUS_MODE: "ephe:focus-mode",
  FONT_FAMILY: "ephe:font-family",
  CURSOR_COLOR: "ephe:cursor-color",
  CURSOR_POSITION: "ephe:cursor-position",
  DOCUMENTS: scoped("ephe:documents"),
  ACTIVE_DOCUMENT_INDEX: scoped("ephe:active-document-index"),
  EDITOR_MODE: "ephe:editor-mode",
} as const satisfies Record<string, string>;
