"use client";

import { Command } from "cmdk";
import { pageCommands, type OpenPage, type PageAction } from "../pages/navigation";
import { useEffect, useRef, useState } from "react";
import { useTheme } from "../../utils/hooks/use-theme";
import { showToast } from "../../utils/components/toast";
import { usePaperMode } from "../../utils/hooks/use-paper-mode";
import { COLOR_THEME } from "../../utils/theme-initializer";
import { useEditorWidth } from "../../utils/hooks/use-editor-width";
import { FONT_FAMILIES, fontFamilyAtom, nextFontFamily } from "../../utils/hooks/use-font";
import type { EditorView } from "@codemirror/view";
import { fetchGitHubIssuesTaskList } from "../integration/github/github-api";
import { formatEditorView, useMarkdownFormatter } from "../editor/markdown/formatter/format-editor";
import { Transaction } from "@codemirror/state";
import {
  BarbellIcon,
  CheckCircleIcon,
  ChartBarIcon,
  CalendarBlankIcon,
  CalendarCheckIcon,
  TargetIcon,
  PlusIcon,
  FilesIcon,
  FileIcon,
  LinkIcon,
  MagnifyingGlassIcon,
  FloppyDiskIcon,
  SunIcon,
  MoonIcon,
  DesktopIcon,
  ArrowsHorizontalIcon,
  CodeBlockIcon,
  TextAaIcon,
  NotebookIcon,
  GithubLogoIcon,
  CrosshairSimpleIcon,
  SpeakerHighIcon,
  SpeakerSlashIcon,
  TimerIcon,
} from "@phosphor-icons/react";
import { haptic } from "../../utils/haptics";
import { getAmbienceController, soundLabel, useAmbienceState } from "../focus/ambience-engine";
import { saveSnapshotWithToast } from "../snapshots/snapshot-storage";
import { useFocusMode } from "../../utils/hooks/use-focus-mode";
import { useAtom } from "jotai";
import { isMac } from "../../utils/platform";

type CommandMenuProps = {
  onPage?: OpenPage;
  onOpenFocus?: (mode?: "pomodoro" | "deepwork") => void;
  open: boolean;
  onClose?: () => void;
  editorContent?: string;
  editorView: EditorView | null;
  onOpenHistoryModal?: (tabIndex: number) => void;
};

type CommandItem = {
  id: string;
  name: string;
  icon?: React.ReactNode;
  shortcut?: string;
  perform: () => void;
};

const INTERFACE_IDS = new Set(["theme-toggle", "paper-mode", "editor-width", "font-family", "focus-mode"]);
const OPERATION_IDS = new Set([
  "export-markdown",
  "format-document",
  "insert-github-issues",
  "open-tasks",
  "open-snapshots",
  "save-snapshot",
]);
const NAVIGATION_IDS = new Set(["github-repo", "history"]);
const PAGE_ICONS: Record<PageAction, typeof FileIcon> = {
  dashboard: ChartBarIcon,
  calendar: CalendarBlankIcon,
  goals: TargetIcon,
  fitness: BarbellIcon,
  unfinished: CheckCircleIcon,
  new: PlusIcon,
  browse: FilesIcon,
  today: CalendarCheckIcon,
};

const CMD_ITEM_CLASS =
  "group my-0.5 flex min-h-10 cursor-pointer items-center justify-between gap-2 rounded-[9px] px-2.5 py-2 text-sm font-normal tracking-normal text-[var(--sp-text)] normal-case transition-[background-color,color,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:bg-[var(--sp-hover)] active:scale-[0.99] aria-selected:bg-[var(--sp-selected)] aria-selected:shadow-[inset_2.5px_0_0_var(--sp-accent)]";

export const CommandMenu = ({
  onPage,
  onOpenFocus,
  open,
  onClose = () => {},
  editorContent = "",
  editorView,
  onOpenHistoryModal,
}: CommandMenuProps) => {
  const { nextTheme, cycleTheme } = useTheme();
  const { paperMode: currentPaperMode, cyclePaperMode } = usePaperMode();
  const { editorWidth: currentEditorWidth, toggleEditorWidth } = useEditorWidth();
  const formatterRef = useMarkdownFormatter();
  const [inputValue, setInputValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [fontFamily, setFontFamily] = useAtom(fontFamilyAtom);
  const { focusMode, toggleFocusMode } = useFocusMode();
  const ambience = useAmbienceState();

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) {
      // Clear input only when closed and non-empty; never depend on unstable callbacks
      setInputValue((prev) => (prev === "" ? prev : ""));
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // Focus the input after the menu mounts. Replaces the autoFocus attribute,
    // which trips jsx-a11y/no-autofocus.
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" || (e.key === "k" && (isMac() ? e.metaKey : e.ctrlKey))) {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    document.addEventListener("keydown", handleKeyDown, true); // Use capture phase
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  const cyclePaperModeThenClose = () => {
    cyclePaperMode();
    onClose();
  };

  const toggleEditorWidthThenClose = () => {
    toggleEditorWidth();
    onClose();
  };

  const toggleFocusModeThenClose = () => {
    toggleFocusMode();
    onClose();
  };

  const cycleFont = () => {
    setFontFamily(nextFontFamily(fontFamily));
    onClose();
  };

  const openHistoryTab = (tabIndex: number) => {
    if (!onOpenHistoryModal) return;
    onClose(); // Close command menu first
    // Use requestAnimationFrame to ensure command menu has completed its close animation
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        onOpenHistoryModal(tabIndex);
      });
    });
  };

  const handleExportMarkdown = () => {
    if (!editorContent) {
      showToast("No content to export", "error");
      onClose();
      return;
    }
    try {
      const blob = new Blob([editorContent], { type: "text/markdown" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const date = new Date().toISOString().split("T")[0];
      a.href = url;
      a.download = `super-productivity_${date}.md`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      showToast("Markdown exported", "success");
    } catch (error) {
      console.error("Export failed:", error);
      showToast("Failed to export markdown", "error");
    } finally {
      onClose();
    }
  };

  const handleFormatDocument = async () => {
    if (!editorView || !formatterRef.current) {
      showToast("Editor or markdown formatter not available", "error");
      onClose();
      return;
    }
    try {
      await formatEditorView(editorView, formatterRef.current, Transaction.userEvent.of("input"));
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown";
      showToast(`Error formatting document: ${message}`, "error");
      console.error("Formatting error:", error);
    } finally {
      onClose();
    }
  };

  const handleInsertGitHubIssues = async () => {
    if (!editorView) {
      showToast("Editor not available", "error");
      onClose();
      return;
    }
    try {
      const github_user_id = prompt("Enter GitHub User ID:");
      if (!github_user_id) {
        onClose();
        return;
      }
      const issuesTaskList = await fetchGitHubIssuesTaskList(github_user_id);
      const state = editorView.state;
      const cursorPos = state.selection.main.head;

      editorView.dispatch({
        changes: { from: cursorPos, to: cursorPos, insert: issuesTaskList },
        selection: { anchor: cursorPos + issuesTaskList.length },
      });

      showToast(`Inserted GitHub issues for ${github_user_id}`, "success");
    } catch (error) {
      console.error("Error inserting GitHub issues:", error);
      showToast("Failed to insert GitHub issues", "error");
    } finally {
      onClose();
    }
  };

  const goToGitHubRepo = () => {
    window.open("https://github.com/Ahthe/Super_Productivity", "_blank");
    onClose();
  };

  const cycleThemeThenClose = () => {
    cycleTheme();
    onClose();
  };

  const handleSaveSnapshot = () => {
    saveSnapshotWithToast(editorContent);
    onClose();
  };

  const commandsList = (): CommandItem[] => {
    const list: CommandItem[] = [
      {
        id: "theme-toggle",
        name: `Switch to ${nextTheme} mode`,
        icon:
          nextTheme === COLOR_THEME.LIGHT ? (
            <SunIcon className="size-4" weight="light" />
          ) : nextTheme === COLOR_THEME.DARK ? (
            <MoonIcon className="size-4" weight="light" />
          ) : (
            <DesktopIcon className="size-4" weight="light" />
          ),
        perform: cycleThemeThenClose,
      },
    ];

    list.push({
      id: "paper-mode",
      name: "Cycle paper mode",
      icon: <NotebookIcon className="size-4" weight="light" />, // changed from Newspaper
      perform: cyclePaperModeThenClose,
    });

    list.push({
      id: "editor-width",
      name: "Toggle editor width",
      icon: <ArrowsHorizontalIcon className="size-4" weight="light" />, // changed from Columns
      perform: toggleEditorWidthThenClose,
    });

    list.push({
      id: "font-family",
      name: "Change font",
      icon: <TextAaIcon className="size-4" weight="light" />, // changed from FileText
      perform: cycleFont,
    });

    list.push({
      id: "focus-mode",
      name: "Toggle focus mode",
      icon: <CrosshairSimpleIcon className="size-4" weight="light" />,
      perform: toggleFocusModeThenClose,
    });
    list.push({
      id: "export-markdown",
      name: "Export markdown",
      icon: <FileIcon className="size-4" weight="light" />,
      perform: handleExportMarkdown,
    });

    if (editorView && formatterRef.current) {
      list.push({
        id: "format-document",
        name: "Format document",
        icon: <CodeBlockIcon className="size-4" weight="light" />,
        shortcut: "⌘S",
        perform: handleFormatDocument,
      });
    }

    if (editorView) {
      list.push({
        id: "insert-github-issues",
        name: "Create GitHub issue list (Public Repos)",
        icon: <GithubLogoIcon className="size-4" weight="light" />,
        perform: handleInsertGitHubIssues,
      });
    }

    list.push({
      id: "open-tasks",
      name: "Open task modal",
      icon: <CheckCircleIcon className="size-4" weight="light" />,
      perform: () => openHistoryTab(0),
    });

    list.push({
      id: "open-snapshots",
      name: "Open snapshot modal",
      icon: <FileIcon className="size-4" weight="light" />,
      perform: () => openHistoryTab(1),
    });

    list.push({
      id: "save-snapshot",
      name: "Save snapshot",
      icon: <FloppyDiskIcon className="size-4" weight="light" />,
      perform: handleSaveSnapshot,
    });
    list.push({
      id: "github-repo",
      name: "Go to Super Productivity GitHub Repo",
      icon: <LinkIcon className="size-4" weight="light" />,
      perform: goToGitHubRepo,
    });

    return list;
  };

  return (
    <>
      {open && (
        <>
          <div
            className="fixed inset-0 z-40 bg-[var(--sp-backdrop)] backdrop-blur-[4px]"
            style={{ animation: "sp-backdrop-in 150ms var(--sp-ease-snappy)" }}
            onClick={(e) => {
              // Only close if clicking on the backdrop itself, not its children
              if (e.target === e.currentTarget) {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              }
            }}
            aria-hidden="true"
          />

          <Command
            role="dialog"
            label="Command Menu"
            className="fixed top-[13%] left-1/2 z-50 w-[min(92vw,580px)] -translate-x-1/2 overflow-hidden rounded-[18px] border border-[var(--sp-border-strong)] bg-[color-mix(in_srgb,var(--sp-menu)_95%,transparent)] text-[var(--sp-text)] shadow-[var(--sp-shadow-dialog)] backdrop-blur-2xl"
            style={{ animation: "sp-cmd-dialog-in 190ms var(--sp-ease-spring)" }}
            onClick={(e) => {
              // Prevent clicks inside the command menu from closing it
              e.stopPropagation();
            }}
          >
            <div className="relative border-b border-[var(--sp-border)]">
              <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-4 text-[var(--sp-text-secondary)]">
                <MagnifyingGlassIcon className="size-4" weight="bold" />
              </div>
              <Command.Input
                ref={inputRef}
                value={inputValue}
                onValueChange={setInputValue}
                placeholder="Type a command or search..."
                className="w-full border-none bg-transparent py-3.5 pr-4 pl-11 text-base text-[var(--sp-text)] outline-none placeholder:text-[var(--sp-text-muted)] focus:ring-0 sm:text-[14.5px]"
              />
            </div>

            <Command.List
              ref={listRef}
              className="max-h-[min(calc(var(--sp-app-height,100dvh)*0.56),400px)] overflow-y-auto overscroll-contain p-2"
            >
              <Command.Empty className="py-8 text-center text-sm text-[var(--sp-text-secondary)]">
                No matching commands.
              </Command.Empty>

              {onPage && (
                <Command.Group
                  heading="Pages"
                  className="mb-2 px-1 text-[11px] font-semibold tracking-wider text-[var(--sp-text-muted)] uppercase"
                >
                  {Object.entries(pageCommands).map(([action, name]) => {
                    const Icon = PAGE_ICONS[action as PageAction] ?? FileIcon;
                    return (
                      <Command.Item
                        key={action}
                        value={name}
                        className={CMD_ITEM_CLASS}
                        onSelect={() => {
                          haptic("light");
                          onClose();
                          onPage(action as PageAction);
                        }}
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <div className="flex size-5 shrink-0 items-center justify-center text-[var(--sp-text-secondary)] group-aria-selected:text-[var(--sp-accent)]">
                            <Icon className="size-4" weight="regular" />
                          </div>
                          <span className="truncate font-[480]">{name}</span>
                        </div>
                      </Command.Item>
                    );
                  })}
                </Command.Group>
              )}
              {onOpenFocus && (
                <Command.Group
                  heading="Focus"
                  className="mb-2 px-1 text-[11px] font-semibold tracking-wider text-[var(--sp-text-muted)] uppercase"
                >
                  <Command.Item
                    value="Focus timer Pomodoro"
                    className={CMD_ITEM_CLASS}
                    onSelect={() => {
                      haptic("light");
                      onClose();
                      onOpenFocus("pomodoro");
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div className="flex size-5 shrink-0 items-center justify-center text-[var(--sp-text-secondary)] group-aria-selected:text-[var(--sp-accent)]">
                        <TimerIcon className="size-4" weight="regular" />
                      </div>
                      <span className="truncate font-[480]">Focus timer (Pomodoro)</span>
                    </div>
                  </Command.Item>
                  <Command.Item
                    value="Deep Work preset focus session"
                    className={CMD_ITEM_CLASS}
                    onSelect={() => {
                      haptic("light");
                      onClose();
                      onOpenFocus("deepwork");
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div className="flex size-5 shrink-0 items-center justify-center text-[var(--sp-text-secondary)] group-aria-selected:text-[var(--sp-accent)]">
                        <CrosshairSimpleIcon className="size-4" weight="regular" />
                      </div>
                      <span className="truncate font-[480]">Deep Work preset</span>
                    </div>
                  </Command.Item>
                  <Command.Item
                    value="Ambient sounds rain noise"
                    className={CMD_ITEM_CLASS}
                    onSelect={() => {
                      haptic("light");
                      onClose();
                      onOpenFocus();
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div className="flex size-5 shrink-0 items-center justify-center text-[var(--sp-text-secondary)] group-aria-selected:text-[var(--sp-accent)]">
                        <SpeakerHighIcon className="size-4" weight="regular" />
                      </div>
                      <span className="truncate font-[480]">Ambient sounds</span>
                    </div>
                  </Command.Item>
                  {ambience.status === "playing" && (
                    <Command.Item
                      value={`Stop ambience ${soundLabel(ambience.sound)}`}
                      className={CMD_ITEM_CLASS}
                      onSelect={() => {
                        haptic("light");
                        getAmbienceController().stop();
                        onClose();
                      }}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <div className="flex size-5 shrink-0 items-center justify-center text-[var(--sp-text-secondary)] group-aria-selected:text-[var(--sp-accent)]">
                          <SpeakerSlashIcon className="size-4" weight="regular" />
                        </div>
                        <span className="truncate font-[480]">Stop ambience ({soundLabel(ambience.sound)})</span>
                      </div>
                    </Command.Item>
                  )}
                </Command.Group>
              )}
              <Command.Group
                heading="Interface"
                className="mb-1.5 px-1 text-[11px] font-semibold tracking-wider text-[var(--sp-text-muted)] uppercase"
              >
                {commandsList().flatMap((command) =>
                  INTERFACE_IDS.has(command.id)
                    ? [
                        <Command.Item
                          key={command.id}
                          value={command.name}
                          onSelect={command.perform}
                          className={CMD_ITEM_CLASS}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <div className="flex size-5 flex-shrink-0 items-center justify-center text-[var(--sp-text-secondary)] group-aria-selected:text-[var(--sp-accent)]">
                              {command.icon}
                            </div>
                            <span className="flex-grow truncate">
                              {command.name}
                              {command.id === "paper-mode" && currentPaperMode && (
                                <span className="ml-1.5 text-xs text-[var(--sp-text-secondary)]">
                                  ({currentPaperMode})
                                </span>
                              )}
                              {command.id === "editor-width" && currentEditorWidth && (
                                <span className="ml-1.5 text-xs text-[var(--sp-text-secondary)]">
                                  ({currentEditorWidth})
                                </span>
                              )}
                              {command.id === "font-family" && (
                                <span className="ml-1.5 text-xs text-[var(--sp-text-secondary)]">
                                  ({FONT_FAMILIES[fontFamily].displayValue})
                                </span>
                              )}
                              {command.id === "focus-mode" && (
                                <span className="ml-1.5 text-xs text-[var(--sp-text-secondary)]">({focusMode})</span>
                              )}
                            </span>
                          </div>
                          {command.shortcut && (
                            <kbd className="hidden flex-shrink-0 rounded border border-[var(--sp-border)] bg-[var(--sp-surface)] px-1.5 py-0.5 text-xs font-medium text-[var(--sp-text-secondary)] select-none sm:inline-block">
                              {command.shortcut}
                            </kbd>
                          )}
                        </Command.Item>,
                      ]
                    : [],
                )}
              </Command.Group>

              <Command.Group
                heading="Operations"
                className="mb-1.5 px-1 text-[11px] font-semibold tracking-wider text-[var(--sp-text-muted)] uppercase"
              >
                {commandsList().flatMap((command) =>
                  OPERATION_IDS.has(command.id)
                    ? [
                        <Command.Item
                          key={command.id}
                          value={command.name}
                          onSelect={command.perform}
                          className={CMD_ITEM_CLASS}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <div className="flex size-5 flex-shrink-0 items-center justify-center text-[var(--sp-text-secondary)] group-aria-selected:text-[var(--sp-accent)]">
                              {command.icon}
                            </div>
                            <span className="flex-grow truncate">{command.name}</span>
                          </div>
                          {command.shortcut && (
                            <kbd className="hidden flex-shrink-0 rounded border border-[var(--sp-border)] bg-[var(--sp-surface)] px-1.5 py-0.5 text-xs font-medium text-[var(--sp-text-secondary)] select-none sm:inline-block">
                              {command.shortcut}
                            </kbd>
                          )}
                        </Command.Item>,
                      ]
                    : [],
                )}
              </Command.Group>

              <Command.Group
                heading="Navigation"
                className="mb-1.5 px-1 text-[11px] font-semibold tracking-wider text-[var(--sp-text-muted)] uppercase"
              >
                {commandsList().flatMap((command) =>
                  NAVIGATION_IDS.has(command.id)
                    ? [
                        <Command.Item
                          key={command.id}
                          value={command.name}
                          onSelect={command.perform}
                          className={CMD_ITEM_CLASS}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <div className="flex size-5 flex-shrink-0 items-center justify-center text-[var(--sp-text-secondary)] group-aria-selected:text-[var(--sp-accent)]">
                              {command.icon}
                            </div>
                            <span className="flex-grow truncate">{command.name}</span>
                          </div>
                          {command.shortcut && (
                            <kbd className="hidden flex-shrink-0 rounded border border-[var(--sp-border)] bg-[var(--sp-surface)] px-1.5 py-0.5 text-xs font-medium text-[var(--sp-text-secondary)] select-none sm:inline-block">
                              {command.shortcut}
                            </kbd>
                          )}
                        </Command.Item>,
                      ]
                    : [],
                )}
              </Command.Group>
            </Command.List>

            <div className="flex items-center justify-between border-t border-[var(--sp-border)] bg-[color-mix(in_srgb,var(--sp-surface)_70%,transparent)] px-3.5 py-2.5 text-xs text-[var(--sp-text-secondary)]">
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-[var(--sp-border)] bg-[var(--sp-elevated)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--sp-text-secondary)] shadow-[var(--sp-shadow-subtle)]">
                    ↑↓
                  </kbd>
                  <span>move</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="rounded border border-[var(--sp-border)] bg-[var(--sp-elevated)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--sp-text-secondary)] shadow-[var(--sp-shadow-subtle)]">
                    ↵
                  </kbd>
                  <span>select</span>
                </span>
              </div>
              <span className="inline-flex items-center gap-1">
                <kbd className="rounded border border-[var(--sp-border)] bg-[var(--sp-elevated)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--sp-text-secondary)] shadow-[var(--sp-shadow-subtle)]">
                  Esc
                </kbd>
                <span className="hidden sm:inline">close</span>
              </span>
            </div>
          </Command>
        </>
      )}
    </>
  );
};
