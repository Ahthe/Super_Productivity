import { useAtom, useAtomValue, getDefaultStore } from "jotai";
import { useState } from "react";
import { documentsAtom, type Document } from "../../utils/atoms/multi-document";
import { dateKey, dayLabel } from "../pages/navigation";
import { goalsAtom, tags } from "./model";
import { Sheet } from "./goals-dialog";
import { type Task } from "./tasks";
import { parseTasks } from "./parse";

function move(docs: Document[], today: string, selected: Set<string>) {
  const moved: Task[] = [];
  const result = docs.map((doc) => {
    if (!doc.dateKey || doc.dateKey >= today || !doc.tasks?.some((t) => selected.has(t.id))) return doc;
    const byLine = new Map(doc.tasks.map((t) => [t.from, t]));
    const tasks: Task[] = [];
    let before = 0,
      after = 0;
    const lines = doc.content.split("\n").filter((line) => {
      const task = byLine.get(before);
      before += line.length + 1;
      if (task && selected.has(task.id) && !task.checked) {
        moved.push(task);
        return false;
      }
      if (task) tasks.push({ ...task, from: after });
      after += line.length + 1;
      return true;
    });
    return { ...doc, tasks, content: lines.join("\n"), lastModified: Date.now() };
  });
  if (!moved.length) return docs;
  const dest = result.find((d) => d.dateKey === today) ?? {
    id: crypto.randomUUID(),
    dateKey: today,
    content: "",
    tasks: [],
    lastModified: Date.now(),
  };
  const registry = tags();
  let content = dest.content;
  const tasks = [...(dest.tasks ?? [])];
  for (const task of moved) {
    const alias = registry.find((t) => t.categoryId === task.categoryId && t.goalId === task.goalId)?.alias;
    if (content && !content.endsWith("\n")) content += "\n";
    tasks.push({ ...task, from: content.length });
    content += "- [ ] " + task.title + (alias ? " #" + alias : "");
  }
  const parsed = parseTasks(content, registry);
  if (parsed.length !== tasks.length || parsed.some((t, i) => t.from !== tasks[i].from)) return docs;
  const next = { ...dest, tasks, content, lastModified: Date.now() };
  return result.includes(dest) ? result.map((d) => (d === dest ? next : d)) : [...result, next];
}

export function Unfinished({ close, openToday }: { close: () => void; openToday: () => void }) {
  const [docs, set] = useAtom(documentsAtom);
  const goals = useAtomValue(goalsAtom);
  const [selected, select] = useState(new Set<string>());
  const [undo, remember] = useState<{ before: Document[]; after: string } | null>(null);
  const [error, report] = useState(false);
  const today = dateKey(new Date());
  const past = docs
    .filter((d) => d.dateKey && d.dateKey < today && d.tasks?.some((t) => !t.checked && t.title))
    .sort((a, b) => (b.dateKey ?? "").localeCompare(a.dateKey ?? ""));
  const allUnfinishedIds = past.flatMap((d) => (d.tasks ?? []).filter((t) => !t.checked && t.title).map((t) => t.id));
  const allSelected = allUnfinishedIds.length > 0 && selected.size === allUnfinishedIds.length;
  return (
    <Sheet title="Review unfinished" close={close}>
      {undo ? (
        <>
          <p>Moved to today. Scheduled times are unchanged.</p>
          <div className="sp-actions">
            <button
              type="button"
              disabled={undo.after !== JSON.stringify(docs.map((d) => d.version))}
              onClick={() => {
                set(undo.before);
                remember(null);
                select(new Set());
              }}
            >
              Undo
            </button>
            <button type="button" className="sp-primary" onClick={openToday}>
              Open today
            </button>
          </div>
        </>
      ) : (
        <>
          {allUnfinishedIds.length > 1 && (
            <div className="mb-2 flex items-center justify-between px-1 text-xs text-[var(--sp-text-secondary)]">
              <span className="tabular-nums">
                {selected.size > 0
                  ? `${selected.size} of ${allUnfinishedIds.length} selected`
                  : `${allUnfinishedIds.length} unfinished tasks`}
              </span>
              <button
                type="button"
                className="!min-h-7 !min-w-0 px-2.5 text-xs font-medium text-[var(--sp-accent)]"
                onClick={() => select(allSelected ? new Set() : new Set(allUnfinishedIds))}
              >
                {allSelected ? "Clear all" : "Select all"}
              </button>
            </div>
          )}
          <div className="sp-scroll">
            {!past.length && <p>All clear — no unfinished tasks on earlier days.</p>}
            {past.map((d) => (
              <section key={d.id}>
                <h3>{dayLabel(d.dateKey ?? "")}</h3>
                {d.tasks
                  ?.filter((t) => !t.checked && t.title)
                  .map((t) => {
                    const isChecked = selected.has(t.id);
                    const goalName = goals.goals.find((g) => g.id === t.goalId)?.name;
                    return (
                      <label
                        key={t.id}
                        className={`my-1 flex min-h-11 cursor-pointer items-center gap-3 rounded-[var(--sp-radius-sm)] border px-3 py-2 text-sm transition-[background-color,border-color,transform] duration-150 active:scale-[0.99] ${
                          isChecked
                            ? "border-[color-mix(in_srgb,var(--sp-accent)_45%,transparent)] bg-[var(--sp-accent-soft)] text-[var(--sp-text)]"
                            : "border-transparent hover:bg-[var(--sp-hover)]"
                        }`}
                      >
                        <input
                          type="checkbox"
                          className="size-4 shrink-0 cursor-pointer accent-[var(--sp-accent)]"
                          checked={isChecked}
                          onChange={() => {
                            const next = new Set(selected);
                            if (!next.delete(t.id)) next.add(t.id);
                            select(next);
                          }}
                        />
                        <span className="min-w-0 flex-1 break-words">{t.title}</span>
                        {goalName && (
                          <small className="shrink-0 rounded-md bg-[var(--sp-hover)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--sp-text-secondary)]">
                            {goalName}
                          </small>
                        )}
                      </label>
                    );
                  })}
              </section>
            ))}
          </div>
          {error && <p role="alert">Check for an unclosed code block on today's paper before moving tasks.</p>}
          {past.length > 0 && (
            <div className="sp-actions">
              <button type="button" onClick={close}>
                Cancel
              </button>
              <button
                type="button"
                className="sp-primary"
                disabled={!selected.size}
                onClick={() => {
                  const next = move(docs, today, selected);
                  if (next === docs) {
                    report(true);
                    return;
                  }
                  set(next);
                  remember({
                    before: docs,
                    after: JSON.stringify(
                      getDefaultStore()
                        .get(documentsAtom)
                        .map((d) => d.version),
                    ),
                  });
                }}
              >
                {selected.size > 0 ? `Move to today (${selected.size})` : "Move to today"}
              </button>
            </div>
          )}
        </>
      )}
    </Sheet>
  );
}
