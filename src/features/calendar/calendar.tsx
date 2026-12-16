import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { useAtom, useAtomValue } from "jotai";
import { EditorState } from "@codemirror/state";
import { updatePaper } from "../goals/tasks";
import { scheduleSuffix, scheduledBlocks, timeRange } from "./schedule";
import { storage } from "./storage";
import { notifyLocalSyncChange } from "../sync/events";
import { ArrowLeftIcon, CaretLeftIcon, CaretRightIcon, PlusIcon, FileTextIcon } from "@phosphor-icons/react";
import { documentsAtom, saveStatusAtom } from "../../utils/atoms/multi-document";
import { dateKey, dayLabel } from "../pages/navigation";
import { asDay, clock, DAY, daysFor, layout, shift, SNAP, timeAt, type Block } from "./timeline";
import { blockTime, snapStart, segments, type CalendarEntry } from "./timeline";
import { goalsAtom } from "../goals/model";
import { BlockForm } from "./block-form";
import { resolveTimes, stamped } from "./local-time";
import "./calendar.css";

const views = ["Day", "Week", "Month"] as const;
type View = (typeof views)[number];
const fresh = (date: string, start: number): Block => ({
  id: crypto.randomUUID(),
  title: "",
  date,
  start,
  end: start + 30,
});
type Drag = {
  original: Block;
  mode: "create" | "move" | "resize" | "drop";
  second?: boolean;
  offset: number;
  x: number;
  y: number;
};

export default function Calendar({
  initial,
  entry,
  close,
  openPaper,
  onLeaving,
}: {
  initial: string;
  entry?: CalendarEntry;
  close: () => void;
  openPaper: (key: string) => void;
  onLeaving?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [pages, setPages] = useAtom(documentsAtom);
  const saveStatus = useAtomValue(saveStatusAtom);
  const [leaving, leave] = useState(false);
  const back = () => {
    if (saveStatus === "saving") {
      leave(true);
      onLeaving?.();
    } else {
      close();
    }
  };
  useEffect(() => {
    if (leaving && saveStatus !== "saving") close();
  }, [leaving, saveStatus, close]);
  const toggleTask = (id: string) => {
    setPages((prev) =>
      prev.map((doc) => {
        const task = doc.tasks?.find((t) => t.id === id);
        if (!task) return doc;
        const state = EditorState.create({ doc: doc.content });
        const line = state.doc.lineAt(task.from);
        const from = task.from + line.text.indexOf("[") + 1;
        const tr = state.update({
          changes: { from, to: from + 1, insert: task.checked ? " " : "x" },
          userEvent: "input.toggleTask",
        });
        return updatePaper(doc, tr.newDoc.toString(), tr);
      }),
    );
    edit(null);
  };
  const [tray, showTray] = useState(false);
  const [picked, pick] = useState("");
  const [filter, setFilter] = useState(entry);
  const [agenda, list] = useState(false);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30000);
    return () => clearInterval(timer);
  }, []);
  const goals = useAtomValue(goalsAtom);
  const scope =
    goals.goals.find((g) => g.id === filter?.goalId) ?? goals.categories.find((c) => c.id === filter?.categoryId);
  const match = (t?: { categoryId?: string; goalId?: string }) =>
    !scope || (filter?.goalId ? t?.goalId === filter.goalId : t?.categoryId === filter?.categoryId);
  const [date, setDate] = useState(initial);
  const [view, setView] = useState<View>(() => (window.innerWidth < 720 || entry ? "Day" : "Week"));
  const [stored, setBlocks] = useState<Block[]>([]);
  const { byId, completed, blocks } = useMemo(() => {
    const byId = new Map(pages.flatMap((p) => p.tasks ?? []).map((t) => [t.id, t]));
    const completed = new Map(pages.flatMap((p) => Object.entries(p.completed ?? {})));
    const blocks = stored
      .map((b) => {
        if (!b.taskId) return b;
        const task = byId.get(b.taskId) ?? completed.get(b.taskId);
        return task?.title ? { ...b, title: timeRange(task.title)?.title ?? task.title } : b;
      })
      .concat(scheduledBlocks(pages));
    return { byId, completed, blocks };
  }, [pages, stored]);
  const [editing, edit] = useState<Block | null>(null);
  const [preview, setPreview] = useState<Block | null>(null);
  const [error, setError] = useState(false);
  const [undo, setUndo] = useState<{ prior?: Block; id: string; owner?: string } | null>(null);
  const today = dateKey(now);
  const dates = useMemo(() => daysFor(date, view), [date, view]);
  const month = view === "Month";
  const paper = pages.find((p) => p.dateKey === date);
  const source = entry?.page && date === initial ? (pages.find((p) => p.id === entry.page) ?? paper) : paper;
  const tasks = (source?.tasks ?? []).filter((t) => t.title && !t.checked && match(t));
  const unscheduled = tasks.filter((t) => !blocks.some((b) => b.taskId === t.id));
  const active = byId.get(picked);
  useEffect(() => {
    pick("");
    showTray(false);
  }, [date]);
  useEffect(() => {
    if (!unscheduled.length) showTray(false);
  }, [unscheduled.length]);
  const opened = useRef(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!ready || opened.current || !entry) return;
    opened.current = true;
    const chosen = entry.taskId && byId.get(entry.taskId);
    if (chosen) edit({ ...fresh(date, 540), taskId: chosen.id, title: chosen.title });
    else if (entry.blockId) edit(blocks.find((b) => b.id === entry.blockId) ?? null);
  }, [ready, entry, blocks, byId, date]);
  const visible = useMemo(
    () =>
      blocks.filter((b) => {
        if (!scope) return true;
        const t = b.taskId ? (byId.get(b.taskId) ?? completed.get(b.taskId)) : undefined;
        return filter?.goalId ? t?.goalId === filter.goalId : t?.categoryId === filter?.categoryId;
      }),
    [blocks, scope, byId, completed, filter],
  );
  const missing = visible.find(
    (b) =>
      b.taskId &&
      !byId.has(b.taskId) &&
      !completed.has(b.taskId) &&
      dates.some((d) => d === b.date || (b.end > DAY && d === shift(b.date, 1))),
  );
  const unresolved = useMemo(
    () => visible.find((b) => b.id.startsWith("paper:") && dates.includes(b.date) && !resolveTimes(b).valid),
    [dates, visible],
  );
  const selected = segments(visible, date);
  const getBlock = (segment: Block) => blocks.find((b) => b.id === segment.id) ?? segment;
  const done = (b: Block) => !!b.taskId && (byId.get(b.taskId)?.checked || completed.has(b.taskId));
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    node?.focus({ preventScroll: true });
    let live = true;
    const load = async () => {
      const db = await storage();
      const all = await db.getAll("blocks");
      db.close();
      if (live) {
        setBlocks(all);
        setReady(true);
      }
    };
    void load().catch(() => setError(true));
    const onExternalChange = () => {
      void load().catch(() => undefined);
    };
    window.addEventListener("sp-calendar-change", onExternalChange);
    return () => {
      live = false;
      window.removeEventListener("sp-calendar-change", onExternalChange);
      node?.close();
    };
  }, []);
  useEffect(() => {
    if (scroller.current && !month) {
      scroller.current.scrollTop = 7 * 60;
      if (view === "Week" && window.innerWidth < 720) {
        const day = scroller.current.querySelector<HTMLElement>(`[data-day="${date}"]`);
        if (day)
          scroller.current.scrollLeft =
            day.getBoundingClientRect().left - scroller.current.getBoundingClientRect().left - 48;
      }
    }
  }, [month, agenda, view, date]);
  const commit = async (id: string, next?: Block, reverting = false) => {
    const prior = blocks.find((b) => b.id === id);
    if (next && !reverting) {
      if (!resolveTimes(next).valid) {
        edit(next);
        return;
      }
      next = stamped(next);
      if (scope && !match(next.taskId ? byId.get(next.taskId) : undefined)) setFilter(undefined);
    }
    if (id.startsWith("paper:")) {
      const taskId = id.slice(6);
      setPages((prev) =>
        prev.map((doc) => {
          const task = doc.tasks?.find((t) => t.id === taskId);
          if (!task) {
            if (!doc.retainedBlocks?.[id] && !(reverting && undo?.owner === doc.id)) return doc;
            const retainedBlocks = { ...doc.retainedBlocks };
            if (next) retainedBlocks[id] = next;
            else delete retainedBlocks[id];
            return { ...doc, retainedBlocks };
          }
          const state = EditorState.create({ doc: doc.content });
          const line = state.doc.lineAt(task.from);
          const index = line.text.indexOf(task.title, line.text.indexOf("]") + 1);
          if (index < 0) return doc;
          const title = timeRange(task.title)?.title ?? task.title;
          const from = line.from + index + title.length;
          const tr = state.update({
            changes: { from, to: line.from + index + task.title.length, insert: next ? scheduleSuffix(next) : "" },
          });
          const updated = updatePaper(doc, tr.newDoc.toString(), tr);
          if (next && next.date !== doc.dateKey)
            updated.scheduleDates = { ...updated.scheduleDates, [taskId]: next.date };
          else if (updated.scheduleDates) delete updated.scheduleDates[taskId];
          updated.scheduleInstants = { ...updated.scheduleInstants };
          if (next) {
            updated.scheduleInstants[taskId] = {
              startAt: next.startAt,
              endAt: next.endAt,
              zone: next.zone,
              ...(next.reminderMinutes !== undefined ? { reminderMinutes: next.reminderMinutes } : {}),
            };
          } else delete updated.scheduleInstants[taskId];
          return updated;
        }),
      );
      setUndo(reverting ? null : { prior, id, owner: pages.find((p) => p.retainedBlocks?.[id])?.id });
      edit(null);
      return;
    }
    try {
      const db = await storage();
      if (next) await db.put("blocks", next);
      else await db.delete("blocks", id);
      const all = await db.getAll("blocks");
      db.close();
      setBlocks(all);
      window.dispatchEvent(new Event("sp-calendar-change"));
      notifyLocalSyncChange({
        entityType: "calendar_block",
        entityId: id,
        action: next ? "upsert" : "delete",
        payload: next ? (next as unknown as Record<string, unknown>) : { id },
      });
      setUndo(reverting ? null : { prior, id });
      setError(false);
      edit(null);
    } catch {
      setError(true);
    }
  };
  const step = (dir: number) => {
    if (month) {
      const d = asDay(date);
      d.setDate(1);
      d.setMonth(d.getMonth() + dir);
      setDate(dateKey(d));
    } else setDate(shift(date, dir * dates.length));
  };
  const select = (key: string) => {
    setDate(key);
    list(false);
    setView("Day");
  };
  const projected = useRef<Block | null>(null);
  const animation = useRef(0);
  const edgeSince = useRef(0);
  const stop = () => {
    cancelAnimationFrame(animation.current);
    edgeSince.current = 0;
    drag.current = null;
    projected.current = null;
    setPreview(null);
  };
  useEffect(() => () => cancelAnimationFrame(animation.current), []);
  const begin = (e: PointerEvent<HTMLDivElement>, key: string) => {
    if (e.button !== 0 || !e.isPrimary) return;
    const el = e.target as HTMLElement;
    const rect = e.currentTarget.getBoundingClientRect();
    const start = snapStart(e.clientY, rect.top, rect.height);
    const found = blocks.find((b) => b.id === el.closest<HTMLElement>("[data-block]")?.dataset.block);
    if (e.pointerType === "touch" && found && !el.closest(".cal-handle,.cal-grip")) return;
    const original = found ?? { ...fresh(key, start), title: active?.title ?? "", taskId: active?.id };
    const second = original.date !== key;
    drag.current = {
      original,
      second,
      mode: found ? (el.closest(".cal-handle") ? "resize" : "move") : active ? "drop" : "create",
      offset: e.clientY - rect.top - (second ? 0 : original.start),
      x: e.clientX,
      y: e.clientY,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const project = (x: number, y: number) => {
    const d = drag.current;
    if (!d) return;
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-day]");
    if (!el) {
      edgeSince.current = 0;
      if (d.mode === "drop") {
        projected.current = null;
        setPreview(null);
      }
      return;
    }
    const rect = el.getBoundingClientRect();
    const time = timeAt(y, rect.top, rect.height, d.mode === "move" ? d.offset : 0);
    const { start, end, date } = d.original;
    const day = el.dataset.day ?? date;
    let result = d.original;
    if (d.mode === "move" || d.mode === "drop") {
      const raw = Math.min(time, DAY - SNAP) - (d.second ? DAY - start : 0);
      const next = (raw + DAY) % DAY;
      result = { ...result, date: raw < 0 ? shift(day, -1) : day, start: next, end: next + end - start };
    } else if (d.mode === "resize") {
      result = { ...result, end: Math.min(start + DAY, Math.max(start + SNAP, time + (day > date ? DAY : 0))) };
    } else
      result = { ...result, start: Math.min(start, time), end: Math.max(start, time === start ? start + SNAP : time) };
    const prev = projected.current;
    if (!prev || prev.start !== result.start || prev.end !== result.end || prev.date !== result.date) {
      projected.current = result;
      setPreview(result);
    }
    const wrap = scroller.current;
    if (!wrap) return;
    const frame = wrap.getBoundingClientRect();
    const dy = y < frame.top + 80 ? -8 : y > frame.bottom - 28 ? 8 : 0;
    const dx = x < frame.left + 36 ? -7 : x > frame.right - 36 ? 7 : 0;
    // Crossing the tray boundary must not scroll the drop target out from under the pointer.
    if (!dx && !dy) {
      edgeSince.current = 0;
      return;
    }
    if (!edgeSince.current) edgeSince.current = performance.now();
    animation.current = requestAnimationFrame(() => {
      if (performance.now() - edgeSince.current < 260) {
        project(x, y);
        return;
      }
      const beforeX = wrap.scrollLeft,
        beforeY = wrap.scrollTop;
      wrap.scrollBy(dx, dy);
      if (beforeX !== wrap.scrollLeft || beforeY !== wrap.scrollTop) project(x, y);
    });
  };
  const move = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || !e.currentTarget.hasPointerCapture(e.pointerId) || Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5)
      return;
    cancelAnimationFrame(animation.current);
    project(e.clientX, e.clientY);
  };
  const finish = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    const value = projected.current;
    stop();
    if (!d) return;
    if (value) e.preventDefault();
    if (d.mode === "drop") {
      if (value || e.currentTarget.dataset.day) {
        const slot = value ?? d.original;
        pick("");
        showTray(false);
        void commit(slot.id, slot);
      } else if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) {
        pick(d.original.taskId ?? "");
        showTray(false);
        list(false);
        if (month) setView("Day");
      }
    } else if (d.mode === "create" || !value) edit(value ?? d.original);
    else void commit(value.id, value);
  };
  const displayed = preview ? [...visible.filter((b) => b.id !== preview.id), preview] : visible;
  const changeToDay = () => {
    setView("Day");
    list(false);
  };
  const changeView = (v: View) => {
    setView(v);
    list(false);
    showTray(false);
    pick("");
  };
  const showAgenda = () => {
    setView("Day");
    list(true);
    showTray(false);
    pick("");
  };
  const renderAgenda = () => (
    <div className="cal-agenda">
      <h2>{dayLabel(date)}</h2>
      {selected.length === 0 && <p>No blocks planned</p>}
      {selected.map((b) => (
        <button key={b.id} type="button" onClick={() => edit(getBlock(b))}>
          <time>
            {clock(b.start)} – {clock(b.end)}
          </time>
          <strong>
            {done(b) ? "✓ " : ""}
            {b.title}
          </strong>
        </button>
      ))}
    </div>
  );
  const colStyle = { gridTemplateColumns: "48px repeat(" + dates.length + ", minmax(0,1fr))" };
  return (
    <dialog
      className="calendar"
      ref={dialog}
      aria-label="Calendar"
      onCancel={(e) => {
        if (e.target !== dialog.current) return;
        if (drag.current || active || tray) {
          e.preventDefault();
          stop();
          pick("");
          showTray(false);
          return;
        }
        e.preventDefault();
        back();
      }}
    >
      <div className="cal-shell">
        <header>
          <button type="button" onClick={back} aria-label="Back to paper">
            <ArrowLeftIcon />
          </button>
          <h1>
            <label>
              {asDay(date).toLocaleDateString(undefined, { month: "long", year: "numeric" })} <span>⌄</span>
              <input
                type="date"
                aria-label="Jump to date"
                value={date}
                onClick={(e) => e.currentTarget.showPicker?.()}
                onChange={(e) => {
                  if (e.target.value) select(e.target.value);
                }}
              />
            </label>
          </h1>
          <button type="button" aria-label="Previous" onClick={() => step(-1)}>
            <CaretLeftIcon />
          </button>
          <button type="button" onClick={() => setDate(today)}>
            Today
          </button>
          <button type="button" aria-label="Next" onClick={() => step(1)}>
            <CaretRightIcon />
          </button>
          <div className="cal-switch">
            {views.map((v) => (
              <button
                type="button"
                key={v}
                aria-pressed={!agenda && v === view}
                onPointerUp={(e) => {
                  if (e.pointerType === "touch") changeView(v);
                }}
                onClick={() => changeView(v)}
              >
                {v}
              </button>
            ))}
            <button
              type="button"
              aria-pressed={agenda}
              onPointerUp={(e) => {
                if (e.pointerType === "touch") showAgenda();
              }}
              onClick={showAgenda}
            >
              Agenda
            </button>
          </div>
          <button type="button" className="cal-new" onClick={() => edit(fresh(date, 540))}>
            <PlusIcon />
            Block
          </button>
        </header>
        {missing && (
          <div className="cal-notice">
            <span>Task removed · {missing.title}</span>
            <button type="button" onClick={() => void commit(missing.id, { ...missing, taskId: undefined })}>
              Keep standalone
            </button>
            <button type="button" onClick={() => void commit(missing.id)}>
              Remove block
            </button>
          </div>
        )}
        {unresolved && (
          <div className="cal-notice">
            <span>Check local time · {unresolved.title}</span>
            <button type="button" onClick={() => edit(unresolved)}>
              Resolve time
            </button>
          </div>
        )}
        {scope && (
          <div className="cal-notice">
            <button type="button" onClick={() => setFilter(undefined)} aria-label="Clear filter">
              {scope.name} ×
            </button>
          </div>
        )}
        {active && (
          <div className="cal-notice">
            <span>Tap a time for {active.title}</span>
            <button type="button" onClick={() => pick("")}>
              Cancel
            </button>
          </div>
        )}
        {agenda ? (
          renderAgenda()
        ) : month ? (
          <div className="cal-month">
            {dates.slice(0, 7).map((k) => (
              <span key={k}>{asDay(k).toLocaleDateString(undefined, { weekday: "short" })}</span>
            ))}
            {dates.map((k) => {
              const list = segments(visible, k);
              return (
                <button
                  type="button"
                  key={k}
                  aria-label={dayLabel(k)}
                  aria-current={k === today ? "date" : undefined}
                  className={k.slice(0, 7) === date.slice(0, 7) ? "" : "cal-muted"}
                  onClick={() => select(k)}
                >
                  <span>{asDay(k).getDate()}</span>
                  {list.slice(0, 2).map((b) => (
                    <small key={b.id}>
                      {clock(b.start)} {b.title}
                    </small>
                  ))}
                  {list.length > 2 && <small>+{list.length - 2}</small>}
                  {pages.some((p) => p.dateKey === k) && <FileTextIcon aria-label="Paper" />}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="cal-scroll" ref={scroller}>
            <div className="cal-grid" style={{ minWidth: view === "Week" ? 680 : 0 }}>
              <div className="cal-head" style={colStyle}>
                <span />
                {dates.map((k) => (
                  <button
                    type="button"
                    aria-current={k === today ? "date" : undefined}
                    key={k}
                    onClick={() => select(k)}
                  >
                    {asDay(k).toLocaleDateString(undefined, { weekday: view === "Day" ? "long" : "short" })}{" "}
                    {asDay(k).getDate()}
                  </button>
                ))}
              </div>
              <div className="cal-body" style={colStyle}>
                <div>
                  {Array.from({ length: 24 }, (_, h) => clock(h * 60)).map((hour) => (
                    <div className="cal-hour" key={hour}>
                      {hour}
                    </div>
                  ))}
                </div>
                {dates.map((key) => (
                  <div
                    key={key}
                    data-day={key}
                    className="cal-day"
                    onPointerDown={(e) => begin(e, key)}
                    onPointerMove={move}
                    onPointerUp={finish}
                    onPointerCancel={stop}
                  >
                    {key === today && (
                      <div className="cal-now" style={{ top: now.getHours() * 60 + now.getMinutes() }} />
                    )}
                    {layout(segments(displayed, key)).map(({ block: b, column, count }) => (
                      <button
                        key={b.id}
                        data-block={b.id}
                        type="button"
                        className="cal-block"
                        title={b.title + " · " + blockTime(getBlock(b))}
                        data-compact={b.end - b.start <= 30}
                        data-done={!!done(b)}
                        data-dragging={preview?.id === b.id}
                        aria-label={b.title + " " + blockTime(getBlock(b))}
                        onClick={(e) => {
                          if (
                            !e.detail ||
                            (e.nativeEvent instanceof PointerEvent && e.nativeEvent.pointerType === "touch")
                          )
                            edit(getBlock(b));
                        }}
                        style={{
                          top: b.start,
                          height: b.end - b.start,
                          left: (column / count) * 100 + "%",
                          width: 100 / count + "%",
                        }}
                      >
                        <strong>
                          {b.taskId && (byId.get(b.taskId)?.checked || completed.has(b.taskId)) ? "✓ " : ""}
                          {b.title || "New block"}
                        </strong>
                        <span>
                          {clock(b.start)} – {clock(b.end)}
                        </span>
                        <span className="cal-grip" />
                        {(b.end < DAY || getBlock(b).end <= DAY) && <span className="cal-handle" />}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
        {preview && <output className="cal-preview">{blockTime(preview)}</output>}
        {tray && (
          <section className="cal-tray" aria-label="Unscheduled tasks">
            <p>Drag to a time or choose a task, then tap a slot.</p>
            {unscheduled.map((t) => (
              <div key={t.id}>
                <button
                  type="button"
                  onPointerDown={(e) => {
                    if (e.button !== 0 || !e.isPrimary) return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    drag.current = {
                      mode: "drop",
                      original: { ...fresh(date, 540), title: t.title, taskId: t.id },
                      x: e.clientX,
                      y: e.clientY,
                      offset: 0,
                    };
                  }}
                  onPointerMove={move}
                  onPointerUp={finish}
                  onPointerCancel={stop}
                  onClick={(e) => {
                    if (!e.detail) {
                      pick(t.id);
                      showTray(false);
                      changeToDay();
                    }
                  }}
                >
                  <span aria-hidden="true">⠿</span> {t.title}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    showTray(false);
                    edit({ ...fresh(date, 540), title: t.title, taskId: t.id });
                  }}
                >
                  Schedule
                </button>
              </div>
            ))}
          </section>
        )}
        <footer className="cal-footer">
          {unscheduled.length > 0 && (
            <button
              type="button"
              aria-expanded={tray}
              onClick={() => {
                showTray(!tray);
                pick("");
                if (month || agenda) changeToDay();
              }}
            >
              Unscheduled · {unscheduled.length}
            </button>
          )}
          <button type="button" onClick={() => openPaper(date)}>
            <FileTextIcon />
            {paper ? "Open paper" : "Create paper"}
          </button>
          {tasks.length > 0 && (
            <select
              aria-label="Block time for a task"
              value=""
              onChange={(e) => {
                const task = byId.get(e.target.value);
                if (task) edit({ ...fresh(date, 540), title: task.title, taskId: task.id });
              }}
            >
              <option value="" disabled>
                Block time for a task
              </option>
              {tasks.map((task, i) => (
                <option key={task.id} value={task.id}>
                  {task.title}
                  {tasks.some((other) => other.id !== task.id && other.title === task.title) ? " · " + (i + 1) : ""}
                </option>
              ))}
            </select>
          )}
          {undo && (
            <button type="button" onClick={() => void commit(undo.id, undo.prior, true)}>
              Undo
            </button>
          )}
          {error && <span role="alert">Check device storage. Calendar changes could not be verified.</span>}
        </footer>
        {editing && (
          <BlockForm
            toggle={toggleTask}
            initial={editing}
            save={(b) => void commit(b.id, b)}
            close={() => edit(null)}
            remove={blocks.some((b) => b.id === editing.id) ? () => void commit(editing.id) : undefined}
          />
        )}
      </div>
    </dialog>
  );
}
