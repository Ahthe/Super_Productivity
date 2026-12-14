import { useAtom, useAtomValue } from "jotai";
import { useEffect, useRef, useState } from "react";
import {
  CalendarBlankIcon,
  FileTextIcon,
  MagnifyingGlassIcon,
  PushPinIcon,
  XIcon,
  PlusIcon,
  PencilSimpleIcon,
} from "@phosphor-icons/react";
import {
  documentsAtom,
  activeDocumentIndexAtom,
  saveStatusAtom,
  type Document,
} from "../../utils/atoms/multi-document";
import { useEditorMode } from "../../utils/hooks/use-editor-mode";
import { dateKey, pageTitle, type PageAction } from "./navigation";
import "./pages.css";

export function SaveWarning() {
  const state = useAtomValue(saveStatusAtom);
  const docs = useAtomValue(documentsAtom);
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
    const link = document.createElement("a");
    link.href = URL.createObjectURL(
      new Blob([JSON.stringify({ version: 1, pages: docs })], { type: "application/json" }),
    );
    link.download = "super-productivity-pages.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
  return (
    <div role="alert" className="fixed inset-x-0 top-0 z-50 bg-amber-100 p-3 text-center text-sm text-amber-950">
      Edits are only in this tab.{" "}
      <button type="button" className="underline" onClick={download}>
        Download pages
      </button>{" "}
      before reloading.
    </div>
  );
}

export function PageDialog({ initial, close }: { initial: PageAction; close: () => void }) {
  const [docs, setDocs] = useAtom(documentsAtom);
  const [index, setIndex] = useAtom(activeDocumentIndexAtom);
  const { setMultiMode, isMultiMode } = useEditorMode();
  const [action, setAction] = useState(initial);
  const [filter, setFilter] = useState("");
  const [daily, setDaily] = useState(true);
  const [day, setDay] = useState(dateKey(new Date()));
  const [title, setTitle] = useState("");
  const [editing, setEditing] = useState<string>();
  const ref = useRef<HTMLDialogElement>(null);
  const existing = daily ? docs.find((d) => d.dateKey === day && d.id !== editing) : undefined;
  const pinned = docs.filter((d) => d.pinned).length;
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    if (initial === "browse") dialog?.querySelector("input")?.focus();
    return () => dialog?.close();
  }, [initial]);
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
  return (
    <dialog ref={ref} className="sp-dialog" onCancel={close} aria-labelledby="page-dialog-title">
      <header>
        <h2 id="page-dialog-title">{action === "browse" ? "Pages" : editing ? "Edit page" : "New page"}</h2>
        {action === "browse" && (
          <button
            type="button"
            onClick={() => {
              setDay(dateKey(new Date()));
              setTitle("");
              setDaily(true);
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
      {action === "browse" ? (
        <>
          <label className="sp-field">
            <MagnifyingGlassIcon />
            <input
              aria-label="Search pages"
              type="search"
              placeholder="Search pages and notes"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </label>
          <div className="sp-scroll">
            {rows.length === 0 && <p>No matching pages</p>}
            {[...groups].map(([group, papers]) => (
              <section key={group}>
                <h3>{group}</h3>
                {papers.map((d) => (
                  <div key={d.id} className="sp-row" aria-current={isMultiMode && docs[index].id === d.id}>
                    <button type="button" onClick={() => open(d.id)}>
                      {d.dateKey ? <CalendarBlankIcon /> : <FileTextIcon />}
                      <span>
                        {pageTitle(d)}
                        {(d.title || d.dateKey) && d.content.trim() && <small>{d.content.trim().split("\n")[0]}</small>}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={"Edit " + pageTitle(d)}
                      onClick={() => {
                        setEditing(d.id);
                        setDaily(!!d.dateKey);
                        setDay(d.dateKey ?? "");
                        setTitle(d.title ?? "");
                        setAction("new");
                      }}
                    >
                      <PencilSimpleIcon />
                    </button>
                    <button
                      type="button"
                      disabled={!d.pinned && pinned >= 4}
                      aria-label={(d.pinned ? "Unpin " : "Pin ") + pageTitle(d)}
                      aria-pressed={!!d.pinned}
                      onClick={() =>
                        setDocs((prev) => prev.map((row) => (row.id === d.id ? { ...row, pinned: !row.pinned } : row)))
                      }
                    >
                      <PushPinIcon weight={d.pinned ? "fill" : "regular"} />
                    </button>
                  </div>
                ))}
              </section>
            ))}
            {pinned >= 4 && <p>Unpin a page to make room for another.</p>}
          </div>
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
