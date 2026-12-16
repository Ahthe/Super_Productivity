import { getDefaultStore, useAtom, useAtomValue } from "jotai";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  CalendarBlankIcon,
  FileTextIcon,
  MagnifyingGlassIcon,
  PushPinIcon,
  XIcon,
  PlusIcon,
  PencilSimpleIcon,
  WarningIcon,
  DotsThreeIcon,
  TrashIcon,
  ArrowCounterClockwiseIcon,
} from "@phosphor-icons/react";
import {
  documentsAtom,
  trashedDocumentsAtom,
  activeDocumentIndexAtom,
  saveStatusAtom,
  movePageToTrash,
  restoreTrashedPage,
  permanentlyDeleteTrashedPage,
  type Document,
} from "../../utils/atoms/multi-document";
import { useEditorMode } from "../../utils/hooks/use-editor-mode";
import { dateKey, dayLabel, humanPreview, pageTitle, type PageAction } from "./navigation";
import { scheduledBlocks } from "../calendar/schedule";
import { storage as openCalendarDB } from "../calendar/storage";
import "./pages.css";

export function SaveWarning() {
  const state = useAtomValue(saveStatusAtom);
  useEffect(() => {
    if (state === "saved") return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state]);
  if (state !== "error") return null;
  const download = () => {
    const docs = getDefaultStore().get(documentsAtom);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([JSON.stringify({ version: 1, pages: docs })], { type: "application/json" }),
    );
    link.download = "super-productivity-pages.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  return (
    <div
      role="alert"
      aria-live="assertive"
      className="fixed inset-x-0 top-0 z-50 flex flex-wrap items-center justify-center gap-2 border-b border-[var(--sp-border-strong)] bg-[var(--sp-menu)] px-4 pt-[calc(0.75rem+env(safe-area-inset-top))] pb-3 text-center text-sm text-[var(--sp-text)] shadow-[var(--sp-shadow-menu)]"
    >
      <WarningIcon size={16} weight="fill" className="shrink-0 text-[var(--sp-warning)]" aria-hidden="true" />
      <span>Couldn't save changes — edits exist only in this tab.</span>
      <button
        type="button"
        className="rounded-[var(--sp-radius-xs)] border border-[var(--sp-border-strong)] bg-[var(--sp-surface)] px-2.5 py-1 text-xs font-medium text-[var(--sp-text)] hover:bg-[var(--sp-hover)]"
        onClick={download}
      >
        Download pages
      </button>
    </div>
  );
}

function trashedPageTitle(doc: Document): string {
  if (doc.trashedDateKey) return dayLabel(doc.trashedDateKey);
  return pageTitle(doc);
}

function formatDeletedMeta(trashedAt?: number): string {
  if (!trashedAt) return "Deleted";
  const deletedDate = new Date(trashedAt).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  return `Deleted ${deletedDate}`;
}

type PendingTrashInfo = {
  doc: Document;
  activityCount: number;
  calendarBlockCount: number;
};

type CollisionState = {
  existing: Document;
  trashed: Document;
  comparing: boolean;
};

export function PageDialog({ initial, close }: { initial: PageAction; close: () => void }) {
  const [docs, setDocs] = useAtom(documentsAtom);
  const trashedDocs = useAtomValue(trashedDocumentsAtom);
  const [index, setIndex] = useAtom(activeDocumentIndexAtom);
  const { setMultiMode, isMultiMode } = useEditorMode();
  const [action, setAction] = useState(initial);
  const [browseTab, setBrowseTab] = useState<"active" | "trash">("active");
  const [filter, setFilter] = useState("");
  const [daily, setDaily] = useState(true);
  const [day, setDay] = useState(dateKey(new Date()));
  const [title, setTitle] = useState("");
  const [editing, setEditing] = useState<string>();
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [pendingTrash, setPendingTrash] = useState<PendingTrashInfo | null>(null);
  const [pendingPermanent, setPendingPermanent] = useState<Document | null>(null);
  const [dateCollision, setDateCollision] = useState<CollisionState | null>(null);
  const [lastTrashed, setLastTrashed] = useState<{
    id: string;
    name: string;
    previousIndex: number;
    wasPinned: boolean;
    fallbackId?: string;
  } | null>(null);
  const ref = useRef<HTMLDialogElement>(null);

  const existing = daily ? docs.find((d) => d.dateKey === day && d.id !== editing) : undefined;
  const pinned = docs.filter((d) => d.pinned).length;

  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    if (initial === "browse" && matchMedia("(pointer: fine)").matches) dialog?.querySelector("input")?.focus();
    return () => dialog?.close();
  }, [initial]);

  useLayoutEffect(() => {
    if (!openMenuId) return;
    const menu = ref.current?.querySelector<HTMLElement>(".sp-row-menu");
    const trigger = menu?.previousElementSibling;
    if (!menu || !(trigger instanceof HTMLButtonElement)) return;
    // Keep the menu in the dialog's DOM for focus and event handling, but
    // paint above scroll containers even while an ancestor is transformed.
    menu.showPopover?.();
    const viewport = window.visualViewport;
    const position = () => {
      const anchor = trigger.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const left = viewport?.offsetLeft ?? 0;
      const vh = viewport?.height ?? innerHeight;
      const vw = viewport?.width ?? innerWidth;
      const bottom = top + vh - 8;
      const right = left + vw - 8;
      const availableH = Math.max(0, bottom - top - 8);
      menu.style.maxHeight = availableH + "px";
      const constrainedMobile = vh < 260 && vw < 520;
      if (constrainedMobile) {
        menu.dataset.sheet = "true";
        menu.style.top = "auto";
        menu.style.bottom = "calc(8px + env(safe-area-inset-bottom, 0px))";
        menu.style.left = left + 8 + "px";
        menu.style.right = "8px";
      } else {
        delete menu.dataset.sheet;
        menu.style.bottom = "auto";
        menu.style.right = "auto";
        const y = anchor.bottom + 4 + menu.offsetHeight <= bottom ? anchor.bottom + 4 : anchor.top - 4 - menu.offsetHeight;
        menu.style.top = Math.max(top + 8, Math.min(y, bottom - menu.offsetHeight)) + "px";
        menu.style.left = Math.max(left + 8, Math.min(anchor.right, right) - menu.offsetWidth) + "px";
      }
    };
    position();
    menu.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    const list = trigger.closest(".sp-scroll");
    list?.addEventListener("scroll", position);
    window.addEventListener("resize", position);
    window.addEventListener("orientationchange", position);
    viewport?.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    return () => {
      if (menu.isConnected) menu.hidePopover?.();
      list?.removeEventListener("scroll", position);
      window.removeEventListener("resize", position);
      window.removeEventListener("orientationchange", position);
      viewport?.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
    };
  }, [openMenuId]);

  useEffect(() => {
    if (!openMenuId) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-row-menu]")) return;
      setOpenMenuId(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [openMenuId]);

  const open = (id: string) => {
    const position = docs.findIndex((d) => d.id === id);
    if (position < 0) return;
    setMultiMode();
    setIndex(position);
    close();
  };

  const submit = () => {
    if (existing) {
      open(existing.id);
      return;
    }
    if (daily && !day) return;
    const data = {
      dateKey: daily ? day : undefined,
      title: daily ? undefined : title.trim(),
      lastModified: Date.now(),
    };
    if (editing) {
      setDocs((prev) => prev.map((d) => (d.id === editing ? { ...d, ...data } : d)));
      setEditing(undefined);
      setAction("browse");
      return;
    }
    const created: Document = { ...data, id: crypto.randomUUID(), content: "" };
    setDocs((prev) => [...prev, created]);
    setMultiMode();
    setIndex(docs.length);
    close();
  };

  const requestMoveToTrash = async (doc: Document) => {
    setOpenMenuId(null);
    const activityCount = Object.keys(doc.completed ?? {}).length;
    const inlineCount = scheduledBlocks([doc]).length;
    let storedLinked = 0;
    try {
      const taskIds = new Set((doc.tasks ?? []).map((t) => t.id));
      if (taskIds.size > 0) {
        const db = await openCalendarDB();
        try {
          const allBlocks = await db.getAll("blocks");
          storedLinked = allBlocks.filter((b) => b.taskId && taskIds.has(b.taskId)).length;
        } finally {
          db.close();
        }
      }
    } catch {
      // Calendar DB unavailable; proceed with inline count
    }
    setPendingTrash({ doc, activityCount, calendarBlockCount: inlineCount + storedLinked });
  };

  const undoTrashedItem = (info: {
    id: string;
    previousIndex: number;
    wasPinned: boolean;
    fallbackId?: string;
  }) => {
    const undone = restoreTrashedPage(info.id, {
      restoreAtIndex: info.previousIndex,
      restorePinned: info.wasPinned,
      removeEmptyFallbackId: info.fallbackId,
    });
    if (undone.status === "date_collision") {
      restoreTrashedPage(info.id, {
        asRegularNamed: true,
        restoreAtIndex: info.previousIndex,
        restorePinned: info.wasPinned,
      });
    }
    setLastTrashed((prev) => (prev?.id === info.id ? null : prev));
  };

  const confirmMoveToTrash = () => {
    if (!pendingTrash) return;
    const target = pendingTrash.doc;
    const name = pageTitle(target);
    const result = movePageToTrash(target.id);
    setPendingTrash(null);
    if (!result) return;

    const undoPayload = {
      id: result.trashed.id,
      name,
      previousIndex: result.previousIndex,
      wasPinned: result.wasPinned,
      fallbackId: result.fallbackId,
    };
    setLastTrashed(undoPayload);

    toast(`Moved “${name}” to Trash`, {
      duration: 6000,
      action: {
        label: "Undo",
        onClick: () => undoTrashedItem(undoPayload),
      },
    });
  };

  const handleRestore = (doc: Document, asRegularNamed = false) => {
    const result = restoreTrashedPage(doc.id, { asRegularNamed });
    if (result.status === "date_collision") {
      setDateCollision({ existing: result.existing, trashed: result.trashed, comparing: false });
      return;
    }
    if (result.status === "restored") {
      setDateCollision(null);
      setMultiMode();
      toast(`Restored “${pageTitle(result.doc)}”`);
    }
  };

  const confirmPermanentDelete = () => {
    if (!pendingPermanent) return;
    const name = trashedPageTitle(pendingPermanent);
    permanentlyDeleteTrashedPage(pendingPermanent.id);
    setPendingPermanent(null);
    toast(`Permanently deleted “${name}”`);
  };

  const handleCancel = (e: React.SyntheticEvent<HTMLDialogElement>) => {
    if (openMenuId) {
      e.preventDefault();
      ref.current?.querySelector<HTMLButtonElement>('[data-row-menu] [aria-expanded="true"]')?.focus();
      setOpenMenuId(null);
      return;
    }
    if (pendingTrash) {
      e.preventDefault();
      setPendingTrash(null);
      return;
    }
    if (pendingPermanent) {
      e.preventDefault();
      setPendingPermanent(null);
      return;
    }
    if (dateCollision) {
      e.preventDefault();
      setDateCollision(null);
      return;
    }
    close();
  };

  const groups = new Map<string, Document[]>();
  const rows = docs
    .filter((d) =>
      [pageTitle(d), d.dateKey, d.content].join(" ").toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()),
    )
    .sort(
      (a, b) =>
        Number(!!b.pinned) - Number(!!a.pinned) ||
        (b.dateKey ?? "").localeCompare(a.dateKey ?? "") ||
        b.lastModified - a.lastModified,
    );
  for (const doc of rows) {
    const group = doc.pinned
      ? "Pinned"
      : doc.dateKey
        ? new Date(doc.dateKey + "T12:00:00").toLocaleDateString(undefined, { month: "long", year: "numeric" })
        : "Regular pages";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)?.push(doc);
  }

  const filteredTrashed = trashedDocs.filter((d) =>
    [trashedPageTitle(d), d.trashedDateKey, d.content]
      .join(" ")
      .toLocaleLowerCase()
      .includes(filter.trim().toLocaleLowerCase()),
  );

  const headingText = pendingTrash
    ? "Move to trash"
    : pendingPermanent
      ? "Delete permanently"
      : dateCollision
        ? "Daily page already exists"
        : action === "browse"
          ? "Pages"
          : editing
            ? "Edit page"
            : "New page";

  return (
    <dialog ref={ref} className="sp-dialog" onCancel={handleCancel} aria-labelledby="page-dialog-title">
      <header>
        <h2 id="page-dialog-title">{headingText}</h2>
        {action === "browse" && !pendingTrash && !pendingPermanent && !dateCollision && (
          <button
            type="button"
            onClick={() => {
              setDay(dateKey(new Date()));
              setTitle("");
              setDaily(true);
              setEditing(undefined);
              setAction("new");
            }}
          >
            <PlusIcon />
            New page
          </button>
        )}
        <button type="button" aria-label="Close" onClick={close}>
          <XIcon />
        </button>
      </header>

      {pendingTrash ? (
        <section className="sp-confirm-box" aria-label="Confirm move to trash">
          <h3>Move “{pageTitle(pendingTrash.doc)}” to Trash?</h3>
          <p>
            This page will be removed from your workspace. You can restore it from Recently deleted.
          </p>
          {(pendingTrash.activityCount > 0 || pendingTrash.calendarBlockCount > 0) && (
            <div className="sp-confirm-note">
              {pendingTrash.activityCount > 0 && (
                <div>
                  • {pendingTrash.activityCount} completed{" "}
                  {pendingTrash.activityCount === 1 ? "activity" : "activities"} will remain in your goal and streak
                  history.
                </div>
              )}
              {pendingTrash.calendarBlockCount > 0 && (
                <div>
                  • {pendingTrash.calendarBlockCount} linked calendar{" "}
                  {pendingTrash.calendarBlockCount === 1 ? "block" : "blocks"}: standalone calendar entries stay
                  preserved, and inline paper times return if you restore this page.
                </div>
              )}
            </div>
          )}
          <div className="sp-actions">
            <button type="button" onClick={() => setPendingTrash(null)}>
              Cancel
            </button>
            <button type="button" className="sp-danger" onClick={confirmMoveToTrash}>
              Move to trash
            </button>
          </div>
        </section>
      ) : pendingPermanent ? (
        <section className="sp-confirm-box" aria-label="Confirm permanent deletion">
          <h3>Delete “{trashedPageTitle(pendingPermanent)}” permanently?</h3>
          <p>
            This permanently deletes the page and its note content and cannot be undone. Earned streaks and goal
            progress stay preserved without retaining your note text.
          </p>
          <div className="sp-actions">
            <button type="button" onClick={() => setPendingPermanent(null)}>
              Cancel
            </button>
            <button type="button" className="sp-danger" onClick={confirmPermanentDelete}>
              Delete permanently
            </button>
          </div>
        </section>
      ) : dateCollision ? (
        <section className="sp-confirm-box" aria-label="Resolve duplicate daily page">
          <h3>A page already exists for {dayLabel(dateCollision.trashed.trashedDateKey ?? "")}</h3>
          <p>
            Restoring directly would create a duplicate daily page. Choose how you would like to recover this page:
          </p>
          {dateCollision.comparing && (
            <div className="sp-compare-grid">
              <div className="sp-compare-card">
                <strong>Current active page</strong>
                <pre>{humanPreview(dateCollision.existing.content, 8, 400) || "(Empty page)"}</pre>
              </div>
              <div className="sp-compare-card">
                <strong>Deleted version</strong>
                <pre>{humanPreview(dateCollision.trashed.content, 8, 400) || "(Empty page)"}</pre>
              </div>
            </div>
          )}
          <div className="sp-actions" style={{ flexWrap: "wrap" }}>
            <button type="button" onClick={() => setDateCollision(null)}>
              Cancel
            </button>
            <button
              type="button"
              onClick={() =>
                setDateCollision((prev) => (prev ? { ...prev, comparing: !prev.comparing } : null))
              }
            >
              {dateCollision.comparing ? "Hide comparison" : "Compare both versions"}
            </button>
            <button
              type="button"
              className="sp-primary"
              onClick={() => handleRestore(dateCollision.trashed, true)}
            >
              Restore as regular page
            </button>
          </div>
        </section>
      ) : action === "browse" ? (
        <>
          <div className="sp-page-tabs" role="tablist" aria-label="Page sections">
            <button
              type="button"
              role="tab"
              aria-selected={browseTab === "active"}
              onClick={() => {
                setBrowseTab("active");
                setOpenMenuId(null);
              }}
            >
              Pages
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={browseTab === "trash"}
              onClick={() => {
                setBrowseTab("trash");
                setOpenMenuId(null);
              }}
            >
              Recently deleted{trashedDocs.length > 0 ? ` (${trashedDocs.length})` : ""}
            </button>
          </div>

          <label className="sp-field">
            <MagnifyingGlassIcon />
            <input
              aria-label="Search pages"
              type="search"
              placeholder={browseTab === "active" ? "Search pages and notes" : "Search recently deleted"}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </label>

          {lastTrashed && browseTab === "active" && (
            <div className="sp-undo-banner" role="status" aria-live="polite">
              <span>Moved “{lastTrashed.name}” to Trash</span>
              <button type="button" onClick={() => undoTrashedItem(lastTrashed)}>
                Undo
              </button>
            </div>
          )}

          {browseTab === "active" ? (
            <div className="sp-scroll">
              {rows.length === 0 && <p>No matching pages</p>}
              {[...groups].map(([group, papers]) => (
                <section key={group}>
                  <h3>{group}</h3>
                  {papers.map((d) => {
                    const name = pageTitle(d);
                    const previewLine = (d.title || d.dateKey) && d.content.trim() ? humanPreview(d.content, 1, 96) : "";
                    const menuOpen = openMenuId === d.id;
                    return (
                      <div key={d.id} className="sp-row" aria-current={isMultiMode && docs[index]?.id === d.id}>
                        <button type="button" onClick={() => open(d.id)}>
                          {d.dateKey ? <CalendarBlankIcon /> : <FileTextIcon />}
                          <span>
                            {name}
                            {previewLine && <small>{previewLine}</small>}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={!d.pinned && pinned >= 4}
                          aria-label={(d.pinned ? "Unpin " : "Pin ") + name}
                          aria-pressed={!!d.pinned}
                          onClick={() =>
                            setDocs((prev) =>
                              prev.map((row) => (row.id === d.id ? { ...row, pinned: !row.pinned } : row)),
                            )
                          }
                        >
                          <PushPinIcon weight={d.pinned ? "fill" : "regular"} />
                        </button>
                        <div className="relative" data-row-menu>
                          <button
                            type="button"
                            aria-label={"More actions for " + name}
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            onClick={() => setOpenMenuId(menuOpen ? null : d.id)}
                          >
                            <DotsThreeIcon weight="bold" />
                          </button>
                          {menuOpen && (
                            <div className="sp-row-menu" popover="manual" role="menu" aria-label={"Actions for " + name}>
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  setEditing(d.id);
                                  setDaily(!!d.dateKey);
                                  setDay(d.dateKey ?? "");
                                  setTitle(d.title ?? "");
                                  setAction("new");
                                }}
                              >
                                <PencilSimpleIcon />
                                <span>{d.dateKey ? "Edit date" : "Rename"}</span>
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                disabled={!d.pinned && pinned >= 4}
                                onClick={() => {
                                  setOpenMenuId(null);
                                  setDocs((prev) =>
                                    prev.map((row) => (row.id === d.id ? { ...row, pinned: !row.pinned } : row)),
                                  );
                                }}
                              >
                                <PushPinIcon weight={d.pinned ? "fill" : "regular"} />
                                <span>{d.pinned ? "Unpin" : "Pin"}</span>
                              </button>
                              <button
                                type="button"
                                role="menuitem"
                                className="sp-menu-danger"
                                onClick={() => void requestMoveToTrash(d)}
                              >
                                <TrashIcon />
                                <span>Move to trash</span>
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </section>
              ))}
              {pinned >= 4 && <p>Unpin a page to make room for another.</p>}
            </div>
          ) : (
            <div className="sp-scroll">
              <p>Deleted pages stay here until you permanently delete them.</p>
              {filteredTrashed.length === 0 ? (
                <p>{trashedDocs.length === 0 ? "Recently deleted is empty." : "No matching deleted pages."}</p>
              ) : (
                filteredTrashed.map((d) => {
                  const name = trashedPageTitle(d);
                  const snippet = humanPreview(d.content, 1, 80);
                  return (
                    <div key={d.id} className="sp-trash-row">
                      <div className="sp-trash-info">
                        <strong>{name}</strong>
                        <small>{formatDeletedMeta(d.trashedAt)}</small>
                        {snippet && <small>{snippet}</small>}
                      </div>
                      <div className="sp-trash-actions">
                        <button
                          type="button"
                          aria-label={"Restore " + name}
                          onClick={() => handleRestore(d)}
                        >
                          <ArrowCounterClockwiseIcon />
                          <span>Restore</span>
                        </button>
                        <button
                          type="button"
                          className="sp-danger"
                          aria-label={"Delete permanently " + name}
                          onClick={() => setPendingPermanent(d)}
                        >
                          <TrashIcon />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          {!editing && (
            <div className="sp-options">
              <button type="button" aria-pressed={daily} onClick={() => setDaily(true)}>
                <CalendarBlankIcon />
                Daily page
              </button>
              <button type="button" aria-pressed={!daily} onClick={() => setDaily(false)}>
                <FileTextIcon />
                Regular page
              </button>
            </div>
          )}
          <label className="sp-field" htmlFor="paper-detail">
            {daily ? "Date" : "Name"}
            {daily ? (
              <input
                aria-label="Page date"
                id="paper-detail"
                type="date"
                min="0001-01-01"
                max="9999-12-31"
                value={day}
                required
                onChange={(e) => setDay(e.target.value)}
              />
            ) : (
              <input
                aria-label="Page name"
                id="paper-detail"
                placeholder="Untitled"
                maxLength={120}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            )}
          </label>
          {existing ? (
            <p aria-live="polite">A page already exists for this date. Open it or choose another date.</p>
          ) : editing && daily ? (
            <p>Scheduled times and past activity keep their original dates.</p>
          ) : null}
          <div className="sp-actions">
            <button type="button" onClick={close}>
              Cancel
            </button>
            <button type="submit" className="sp-primary">
              {existing ? "Open existing page" : editing ? "Save changes" : "Create page"}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
