import { useState, useEffect, useRef } from "react";
import { useAtomValue } from "jotai";
import { documentsAtom } from "../../utils/atoms/multi-document";
import { dayLabel } from "../pages/navigation";
import { type Block, DAY, shift, clock } from "./timeline";
import { resolveTimes, nextValid } from "./local-time";
import { setFocusIntent } from "../../utils/focus-policy";
const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));

export function BlockForm({
  toggle,
  initial,
  save,
  remove,
  close,
}: {
  initial: Block;
  toggle: (id: string) => void;
  save: (b: Block) => void;
  remove?: () => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, change] = useState(initial);
  const papers = useAtomValue(documentsAtom);
  const choices = papers.flatMap((p) =>
    (p.tasks ?? []).filter((t) => t.title).map((t) => ({ ...t, page: p.dateKey || p.title || "Paper" })),
  );
  const linked = choices.find((t) => t.id === draft.taskId);
  useEffect(() => {
    const node = dialog.current;
    setFocusIntent("form");
    node?.showModal();
    return () => {
      node?.close();
      setFocusIntent("dialog");
    };
  }, []);
  const times = resolveTimes(draft);
  const valid = times.valid && draft.title.trim() && draft.date;
  const occurrence = (label: string, field: "startAt" | "endAt", options: number[], minute: number) => {
    if (!draft.date) return null;
    if (!options.length)
      return (
        <p role="alert">
          {label} skips ahead here. Try {nextValid(draft.date, minute)}.
        </p>
      );
    if (options.length === 1) return null;
    return (
      <label className="sp-field">
        {label} occurs twice
        <select
          required
          value={options.find((at) => at === draft[field]) ?? ""}
          onChange={(e) => change({ ...draft, [field]: Number(e.target.value) })}
        >
          <option value="" disabled>
            Choose occurrence
          </option>
          {options.map((at, i) => (
            <option key={at} value={at}>
              {i ? "Second" : "First"} ·{" "}
              {new Date(at).toLocaleTimeString(undefined, {
                hour: "numeric",
                minute: "2-digit",
                timeZoneName: "short",
              })}
            </option>
          ))}
        </select>
      </label>
    );
  };
  return (
    <dialog
      className="sp-dialog"
      aria-label="Time block"
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
    >
      <header>
        <h2>{remove ? "Edit time block" : "New time block"}</h2>
      </header>
      <form
        className="cal-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) save({ ...draft, title: draft.title.trim() });
        }}
      >
        <label className="sp-field">
          <input
            placeholder="What are you making time for?"
            aria-label="Title"
            readOnly={!!linked}
            required
            value={draft.title}
            onChange={(e) => change({ ...draft, title: e.target.value })}
          />
        </label>
        <label className="sp-field">
          Task
          <select
            disabled={initial.id.startsWith("paper:") || (!!initial.taskId && !linked)}
            className="min-w-0 flex-1"
            value={draft.taskId ?? ""}
            onChange={(e) => {
              const task = choices.find((t) => t.id === e.target.value);
              change({ ...draft, taskId: task?.id, title: task?.title ?? draft.title });
            }}
          >
            <option value="">Standalone</option>
            {draft.taskId && !linked && <option value={draft.taskId}>Original task unavailable</option>}
            {choices.map((t, i) => (
              <option key={t.id} value={t.id}>
                {t.page} · {t.title} ({i + 1})
              </option>
            ))}
          </select>
        </label>
        {linked && (
          <button type="button" className="underline" onClick={() => toggle(linked.id)}>
            {linked.checked ? "Reopen task" : "Complete task"}
          </button>
        )}
        <label className="sp-field">
          Date
          <input type="date" required value={draft.date} onChange={(e) => change({ ...draft, date: e.target.value })} />
        </label>
        <label className="sp-field">
          Start
          <input
            type="time"
            required
            value={clock(draft.start)}
            onChange={(e) => {
              if (!e.target.value) return;
              const start = minutes(e.target.value);
              change({ ...draft, start, end: start + draft.end - draft.start });
            }}
          />
        </label>
        <label className="sp-field">
          End
          <input
            type="time"
            required
            value={clock(draft.end % DAY)}
            onChange={(e) => {
              if (e.target.value) {
                const end = minutes(e.target.value);
                change({ ...draft, end: end < draft.start ? end + DAY : end });
              }
            }}
          />
        </label>
        {occurrence("Start", "startAt", times.starts, draft.start)}
        {occurrence("End", "endAt", times.ends, draft.end)}
        {(import.meta.env.VITE_ENABLE_GOOGLE_CALENDAR === "true" || import.meta.env.VITE_ENABLE_WEB_PUSH === "true") && (
        <label className="sp-field">
          Reminder
          <select
            aria-label="Reminder"
            value={
              draft.reminderMinutes === undefined
                ? "default"
                : draft.reminderMinutes === null
                  ? "off"
                  : String(draft.reminderMinutes)
            }
            onChange={(e) => {
              const v = e.target.value;
              const reminderMinutes = v === "default" ? undefined : v === "off" ? null : Number(v);
              change({ ...draft, reminderMinutes });
            }}
          >
            <option value="default">Default</option>
            <option value="off">Off</option>
            <option value="0">At start</option>
            <option value="5">5 min before</option>
            <option value="10">10 min before</option>
            <option value="15">15 min before</option>
            <option value="30">30 min before</option>
          </select>
        </label>
        )}
        {draft.end <= draft.start ? (
          <p>Choose a different end time.</p>
        ) : (
          draft.date && draft.end >= DAY && <p>Ends tomorrow · {dayLabel(shift(draft.date, 1))}</p>
        )}
        {initial.taskId && !linked && !papers.some((p) => p.completed?.[initial.taskId ?? ""]) && (
          <p>Original task unavailable. Use Keep standalone in Calendar to unlink it.</p>
        )}
        <div className="sp-actions">
          {remove && (
            <button type="button" className="sp-danger mr-auto" onClick={remove}>
              Delete
            </button>
          )}
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="sp-primary" disabled={!valid}>
            Save block
          </button>
        </div>
      </form>
    </dialog>
  );
}
