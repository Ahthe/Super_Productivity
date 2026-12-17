import {
  Dialog,
  DialogPanel,
  Tab,
  TabGroup,
  TabList,
  TabPanel,
  TabPanels,
  Transition,
  TransitionChild,
} from "@headlessui/react";
import { XIcon } from "@phosphor-icons/react";
import { useAtomValue, useSetAtom } from "jotai";
import { Fragment, useEffect, useState } from "react";
import { activeDocumentIndexAtom, documentsAtom } from "../../utils/atoms/multi-document";
import { showToast } from "../../utils/components/toast";
import type { Snapshot } from "../snapshots/snapshot-storage";
import {
  clearRecoveryHistory,
  deleteRecoveryEntry,
  recoveryHistoryAtom,
  refreshRecoveryHistoryAtom,
  type RecoveryEntry,
} from "../sync/recovery-history";
import { useHistoryData } from "./use-history-data";

type HistoryModalProps = {
  isOpen: boolean;
  onClose: () => void;
  initialTabIndex?: number;
};

const formatDate = (dateString: string) => {
  const date = new Date(dateString);
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
};

const getSnapshotLineEntries = (content: string) => {
  const lineOccurrences = new Map<string, number>();

  return content.split("\n").map((line) => {
    const occurrenceCount = (lineOccurrences.get(line) ?? 0) + 1;
    lineOccurrences.set(line, occurrenceCount);

    return {
      key: `${line}-${occurrenceCount}`,
      line,
    };
  });
};

const BUTTON_STYLES = {
  primary:
    "inline-flex min-h-10 items-center justify-center rounded-[9px] bg-[var(--sp-primary-button)] px-3.5 py-1.5 text-sm font-semibold text-[var(--sp-primary-button-text)] shadow-[var(--sp-shadow-btn-primary)] transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:-translate-y-0.5 hover:bg-[var(--sp-primary-button-hover)] active:translate-y-0 active:scale-[0.965] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-focus-ring)]",
  danger:
    "inline-flex min-h-9 items-center justify-center rounded-[9px] bg-[var(--sp-danger-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--sp-danger)] transition-[background-color,opacity,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:opacity-90 active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-focus-ring)]",
  close:
    "inline-flex min-h-10 items-center justify-center rounded-[9px] border border-[var(--sp-border)] bg-[var(--sp-secondary-button)] px-4 py-1.5 text-sm font-medium text-[var(--sp-secondary-button-text)] transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:bg-[var(--sp-secondary-button-hover)] active:scale-[0.965] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sp-focus-ring)]",
} as const;

export const HistoryModal = ({ isOpen, onClose, initialTabIndex = 0 }: HistoryModalProps) => {
  const [selectedSnapshot, setSelectedSnapshot] = useState<Snapshot | null>(null);
  const [selectedRecovery, setSelectedRecovery] = useState<RecoveryEntry | null>(null);
  const recoveryEntries = useAtomValue(recoveryHistoryAtom);
  const setDocuments = useSetAtom(documentsAtom);
  const setActiveIndex = useSetAtom(activeDocumentIndexAtom);
  const {
    snapshots,
    tasks,
    isLoading,
    handleRestoreSnapshot,
    handleDeleteSnapshot,
    handleDeleteAllSnapshots,
    handleDeleteTask,
    handleDeleteAllTasks,
  } = useHistoryData(isOpen);

  useEffect(() => {
    if (isOpen) {
      refreshRecoveryHistoryAtom();
    }
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && snapshots.length > 0 && !selectedSnapshot) {
      setSelectedSnapshot(snapshots[0]);
    }
  }, [isOpen, snapshots, selectedSnapshot]);

  useEffect(() => {
    if (isOpen && recoveryEntries.length > 0 && (!selectedRecovery || !recoveryEntries.some((r) => r.id === selectedRecovery.id))) {
      setSelectedRecovery(recoveryEntries[0]);
    } else if (recoveryEntries.length === 0 && selectedRecovery) {
      setSelectedRecovery(null);
    }
  }, [isOpen, recoveryEntries, selectedRecovery]);

  const handleRestoreRecoveryAsPage = (entry: RecoveryEntry) => {
    const newId = crypto.randomUUID();
    let newIndex = 0;
    setDocuments((prev) => {
      newIndex = prev.length;
      return [
        ...prev,
        {
          id: newId,
          title: `${entry.title} (recovered)`,
          content: entry.content,
          lastModified: Date.now(),
        },
      ];
    });
    setActiveIndex(newIndex);
    showToast("Restored recovered version as a new page");
    onClose();
  };

  const handleSnapshotClick = (snapshot: Snapshot) => {
    setSelectedSnapshot(snapshot);
  };

  const handleKeyDown = (e: React.KeyboardEvent, snapshot: Snapshot) => {
    if (e.key === "Enter" || e.key === " ") {
      handleSnapshotClick(snapshot);
    }
  };

  const handleRestore = () => {
    if (selectedSnapshot) {
      handleRestoreSnapshot(selectedSnapshot);
      onClose();
    }
  };

  const handleDelete = () => {
    if (selectedSnapshot && confirm("Are you sure you want to delete this snapshot?")) {
      handleDeleteSnapshot(selectedSnapshot.id);

      if (snapshots.length > 1) {
        const newSelectedIndex = snapshots.findIndex((s) => s.id === selectedSnapshot.id);
        const nextIndex = newSelectedIndex === 0 ? 1 : newSelectedIndex - 1;
        setSelectedSnapshot(snapshots[Math.max(nextIndex, 0)]);
      } else {
        setSelectedSnapshot(null);
      }
    }
  };

  const handleDeleteAll = () => {
    if (
      snapshots.length > 0 &&
      confirm("Are you sure you want to delete all snapshots? This action cannot be undone.")
    ) {
      handleDeleteAllSnapshots();
      setSelectedSnapshot(null);
    }
  };

  const handleDeleteAllTasksClick = () => {
    if (tasks.length > 0 && confirm("Are you sure you want to delete all tasks? This action cannot be undone.")) {
      handleDeleteAllTasks();
    }
  };

  return (
    <Transition appear show={isOpen} as={Fragment}>
      <Dialog as="div" className="relative z-50" onClose={onClose}>
        <TransitionChild
          as={Fragment}
          enter="ease-out duration-200"
          enterFrom="opacity-0"
          enterTo="opacity-100"
          leave="ease-in duration-150"
          leaveFrom="opacity-100"
          leaveTo="opacity-0"
        >
          <div className="fixed inset-0 bg-[var(--sp-backdrop)] backdrop-blur-[3px]" />
        </TransitionChild>

        <div className="fixed inset-0 overflow-y-auto">
          <div className="flex min-h-full items-center justify-center p-3 text-center sm:p-4">
            <TransitionChild
              as={Fragment}
              enter="ease-out duration-200"
              enterFrom="opacity-0 scale-[0.98]"
              enterTo="opacity-100 scale-100"
              leave="ease-in duration-150"
              leaveFrom="opacity-100 scale-100"
              leaveTo="opacity-0 scale-[0.98]"
            >
              <DialogPanel className="w-full max-w-4xl transform overflow-hidden rounded-[var(--sp-radius-lg)] border border-[var(--sp-border)] bg-[var(--sp-elevated)] p-4 text-left align-middle text-[var(--sp-text)] shadow-[var(--sp-shadow-dialog)] transition-all sm:p-6">
                <TabGroup key={initialTabIndex} defaultIndex={initialTabIndex}>
                  <div className="flex items-center justify-between gap-3 border-b border-[var(--sp-border)] pb-3">
                    <TabList className="inline-flex gap-1 rounded-[10px] border border-[var(--sp-border)] bg-[var(--sp-input-bg)] p-1 shadow-[var(--sp-shadow-well)]">
                      <Tab
                        className={({ selected }) =>
                          `min-h-8 rounded-[7px] px-3.5 text-sm font-medium transition-[background-color,color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-[var(--sp-focus-ring)] ${
                            selected
                              ? "bg-[var(--sp-elevated)] font-semibold text-[var(--sp-text)] shadow-[var(--sp-shadow-pill)]"
                              : "text-[var(--sp-text-secondary)] hover:text-[var(--sp-text)]"
                          }`
                        }
                      >
                        Tasks
                      </Tab>
                      <Tab
                        className={({ selected }) =>
                          `min-h-8 rounded-[7px] px-3.5 text-sm font-medium transition-[background-color,color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-[var(--sp-focus-ring)] ${
                            selected
                              ? "bg-[var(--sp-elevated)] font-semibold text-[var(--sp-text)] shadow-[var(--sp-shadow-pill)]"
                              : "text-[var(--sp-text-secondary)] hover:text-[var(--sp-text)]"
                          }`
                        }
                      >
                        Snapshots
                      </Tab>
                      <Tab
                        className={({ selected }) =>
                          `min-h-8 rounded-[7px] px-3.5 text-sm font-medium transition-[background-color,color,box-shadow,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] active:scale-[0.96] focus-visible:outline-2 focus-visible:outline-[var(--sp-focus-ring)] ${
                            selected
                              ? "bg-[var(--sp-elevated)] font-semibold text-[var(--sp-text)] shadow-[var(--sp-shadow-pill)]"
                              : "text-[var(--sp-text-secondary)] hover:text-[var(--sp-text)]"
                          }`
                        }
                      >
                        Recovery{recoveryEntries.length > 0 ? ` (${recoveryEntries.length})` : ""}
                      </Tab>
                    </TabList>
                    <button
                      type="button"
                      aria-label="Close history"
                      onClick={onClose}
                      className="inline-flex size-10 items-center justify-center rounded-[9px] text-[var(--sp-text-secondary)] transition-[background-color,color,transform] duration-150 hover:bg-[var(--sp-hover)] hover:text-[var(--sp-text)] focus-visible:outline-2 focus-visible:outline-[var(--sp-focus-ring)] active:scale-[0.93]"
                    >
                      <XIcon size={18} />
                    </button>
                  </div>

                  <TabPanels className="mt-4">
                    <TabPanel>
                      {tasks.length > 0 && (
                        <div className="mb-3 flex items-center justify-end">
                          <button type="button" onClick={handleDeleteAllTasksClick} className={BUTTON_STYLES.danger}>
                            Delete All
                          </button>
                        </div>
                      )}
                      <div className="h-[58dvh] overflow-y-auto overscroll-contain">
                        {isLoading ? (
                          <div className="flex h-full items-center justify-center">
                            <div className="py-10 text-center text-sm text-[var(--sp-text-secondary)]">
                              Loading tasks…
                            </div>
                          </div>
                        ) : tasks.length > 0 ? (
                          <div className="divide-y divide-[var(--sp-border)]">
                            {tasks.map((task) => (
                              <div key={task.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                                <div className="min-w-0 flex-1">
                                  <span className="mr-1.5 text-sm text-[var(--sp-text)]">{task.content}</span>
                                  {task.section && (
                                    <span className="text-xs text-[var(--sp-text-secondary)]">{task.section}</span>
                                  )}
                                </div>
                                <div className="flex items-center gap-3">
                                  <span className="text-xs text-[var(--sp-text-secondary)] tabular-nums">
                                    {formatDate(task.completedAt)}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (confirm("Are you sure you want to delete this task?")) {
                                        handleDeleteTask(task.id);
                                      }
                                    }}
                                    className={BUTTON_STYLES.danger}
                                  >
                                    Delete
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="flex h-full items-center justify-center">
                            <div className="py-10 text-center text-sm text-[var(--sp-text-secondary)]">
                              <p>No completed tasks recorded yet.</p>
                              <p className="mt-1 text-xs">
                                Create tasks with <code>- [ ]</code> and complete them with <code>- [x]</code>.
                              </p>
                            </div>
                          </div>
                        )}
                      </div>
                    </TabPanel>

                    <TabPanel>
                      {snapshots.length > 0 && (
                        <div className="mb-3 flex justify-end">
                          <button type="button" onClick={handleDeleteAll} className={BUTTON_STYLES.danger}>
                            Delete All
                          </button>
                        </div>
                      )}
                      <div className="flex h-[58dvh] flex-col gap-4 md:flex-row">
                        <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:border-r md:border-[var(--sp-border)] md:pr-4">
                          {snapshots.length === 0 ? (
                            <div className="flex h-full items-center justify-center">
                              <div className="text-center text-sm text-[var(--sp-text-secondary)]">
                                No snapshots saved yet.
                                <br />
                                Press{" "}
                                <kbd className="rounded border border-[var(--sp-border)] bg-[var(--sp-surface)] px-1.5 py-0.5 text-xs font-medium text-[var(--sp-text)]">
                                  Cmd/Ctrl + Shift + S
                                </kbd>{" "}
                                in the editor to capture one.
                              </div>
                            </div>
                          ) : isLoading ? (
                            <div className="flex h-full items-center justify-center">
                              <div className="text-center text-sm text-[var(--sp-text-secondary)]">
                                Loading snapshots…
                              </div>
                            </div>
                          ) : selectedSnapshot ? (
                            <div className="flex h-full min-h-0 flex-col">
                              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                <h4 className="text-sm font-medium text-[var(--sp-text)] tabular-nums">
                                  {formatDate(selectedSnapshot.timestamp)}
                                </h4>
                                <div className="flex gap-2">
                                  <button type="button" onClick={handleRestore} className={BUTTON_STYLES.primary}>
                                    Restore
                                  </button>
                                  <button type="button" onClick={handleDelete} className={BUTTON_STYLES.danger}>
                                    Delete
                                  </button>
                                </div>
                              </div>
                              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-[var(--sp-radius-sm)] border border-[var(--sp-border)] bg-[var(--sp-surface)] p-4 font-mono text-xs leading-relaxed text-[var(--sp-text)]">
                                {getSnapshotLineEntries(selectedSnapshot.content).map(({ key, line }) => (
                                  <div
                                    key={`${selectedSnapshot.id}-${key}`}
                                    className={line.trim() === "" ? "h-4" : ""}
                                  >
                                    {line}
                                  </div>
                                ))}
                              </div>
                            </div>
                          ) : (
                            <div className="flex h-full items-center justify-center">
                              <div className="text-center text-sm text-[var(--sp-text-secondary)]">
                                No snapshot selected
                              </div>
                            </div>
                          )}
                        </div>
                        {snapshots.length > 0 && (
                          <div className="max-h-40 overflow-y-auto overscroll-contain border-t border-[var(--sp-border)] pt-2 md:max-h-none md:w-56 md:border-t-0 md:pt-0">
                            {isLoading ? (
                              <div className="py-8 text-center text-sm text-[var(--sp-text-secondary)]">Loading…</div>
                            ) : (
                              <div className="flex flex-col gap-1">
                                {snapshots.map((snapshot) => (
                                  <button
                                    key={snapshot.id}
                                    className={`w-full cursor-pointer rounded-[var(--sp-radius-sm)] px-3 py-2.5 text-left text-xs tabular-nums transition-colors ${
                                      selectedSnapshot?.id === snapshot.id
                                        ? "bg-[var(--sp-selected)] font-medium text-[var(--sp-text)]"
                                        : "text-[var(--sp-text-secondary)] hover:bg-[var(--sp-hover)] hover:text-[var(--sp-text)]"
                                    }`}
                                    onClick={() => handleSnapshotClick(snapshot)}
                                    onKeyDown={(e) => handleKeyDown(e, snapshot)}
                                    aria-label={`Select snapshot: ${formatDate(snapshot.timestamp)}`}
                                    type="button"
                                  >
                                    <span className="block truncate">{formatDate(snapshot.timestamp)}</span>
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </TabPanel>
                    <TabPanel>
                      {recoveryEntries.length > 0 && (
                        <div className="mb-3 flex items-center justify-end">
                          <button
                            type="button"
                            onClick={() => {
                              if (confirm("Clear all saved recovery versions? This cannot be undone.")) {
                                clearRecoveryHistory();
                                setSelectedRecovery(null);
                              }
                            }}
                            className={BUTTON_STYLES.danger}
                          >
                            Clear all
                          </button>
                        </div>
                      )}
                      <div className="flex h-[58dvh] flex-col gap-4 md:flex-row">
                        <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:border-r md:border-[var(--sp-border)] md:pr-4">
                          {recoveryEntries.length === 0 ? (
                            <div className="flex h-full items-center justify-center">
                              <div className="text-center text-sm text-[var(--sp-text-secondary)]">
                                No recovery versions saved.
                                <br />
                                Alternate edits from simultaneous device changes appear here automatically.
                              </div>
                            </div>
                          ) : selectedRecovery ? (
                            <div className="flex h-full min-h-0 flex-col">
                              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                <div>
                                  <h4 className="text-sm font-medium text-[var(--sp-text)]">{selectedRecovery.title}</h4>
                                  <p className="text-xs text-[var(--sp-text-secondary)] tabular-nums">
                                    {formatDate(selectedRecovery.savedAt)} · {selectedRecovery.summary}
                                  </p>
                                </div>
                                <div className="flex gap-2">
                                  <button
                                    type="button"
                                    onClick={() => handleRestoreRecoveryAsPage(selectedRecovery)}
                                    className={BUTTON_STYLES.primary}
                                  >
                                    Restore as page
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      deleteRecoveryEntry(selectedRecovery.id);
                                      setSelectedRecovery(null);
                                    }}
                                    className={BUTTON_STYLES.danger}
                                  >
                                    Delete
                                  </button>
                                </div>
                              </div>
                              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-[var(--sp-radius-sm)] border border-[var(--sp-border)] bg-[var(--sp-surface)] p-4 font-mono text-xs leading-relaxed text-[var(--sp-text)]">
                                {getSnapshotLineEntries(selectedRecovery.content).map(({ key, line }) => (
                                  <div
                                    key={`${selectedRecovery.id}-${key}`}
                                    className={line.trim() === "" ? "h-4" : ""}
                                  >
                                    {line}
                                  </div>
                                ))}
                              </div>
                            </div>
                          ) : null}
                        </div>
                        {recoveryEntries.length > 0 && (
                          <div className="max-h-40 overflow-y-auto overscroll-contain border-t border-[var(--sp-border)] pt-2 md:max-h-none md:w-56 md:border-t-0 md:pt-0">
                            <div className="flex flex-col gap-1">
                              {recoveryEntries.map((entry) => (
                                <button
                                  key={entry.id}
                                  type="button"
                                  className={`w-full cursor-pointer rounded-[var(--sp-radius-sm)] px-3 py-2.5 text-left text-xs transition-colors ${
                                    selectedRecovery?.id === entry.id
                                      ? "bg-[var(--sp-selected)] font-medium text-[var(--sp-text)]"
                                      : "text-[var(--sp-text-secondary)] hover:bg-[var(--sp-hover)] hover:text-[var(--sp-text)]"
                                  }`}
                                  onClick={() => setSelectedRecovery(entry)}
                                >
                                  <span className="block truncate font-medium text-[var(--sp-text)]">{entry.title}</span>
                                  <span className="mt-0.5 block truncate text-[11px] tabular-nums opacity-80">
                                    {formatDate(entry.savedAt)}
                                  </span>
                                </button>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    </TabPanel>
                  </TabPanels>
                </TabGroup>

                <div className="mt-5 flex justify-end border-t border-[var(--sp-border)] pt-3">
                  <button type="button" className={BUTTON_STYLES.close} onClick={onClose}>
                    Close
                  </button>
                </div>
              </DialogPanel>
            </TransitionChild>
          </div>
        </div>
      </Dialog>
    </Transition>
  );
};
