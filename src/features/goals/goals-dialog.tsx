import { useState, useRef, useEffect, type ReactNode } from "react";
import { useAtom, useSetAtom } from "jotai";
import { XIcon, PlusIcon } from "@phosphor-icons/react";
import { documentsAtom } from "../../utils/atoms/multi-document";
import { dateKey } from "../pages/navigation";
import { goalsAtom, progress, promptAtom, type Goal, type Method } from "./model";
import { reconcile } from "./tasks";
import "./goals.css";

export function Sheet({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current;
    const previous = document.activeElement;
    node?.showModal();
    return () => {
      node?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={ref} className="sp-dialog goals" aria-label={title} onCancel={close}>
      <header>
        <h2>{title}</h2>
        <button type="button" aria-label="Close" onClick={close}>
          <XIcon />
        </button>
      </header>
      {children}
    </dialog>
  );
}
const aliasOf = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}0-9_-]+/gu, "");
const unitFor = (method: Method) =>
  ({ Completion: "sessions", Quantity: "steps", Duration: "minutes", Consistency: "days" })[method];
export function GoalsDialog({ close, initialGoal }: { close: () => void; initialGoal?: Goal }) {
  const [data, set] = useAtom(goalsAtom);
  const [docs, setDocs] = useAtom(documentsAtom);
  const log = useSetAtom(promptAtom);
  const [period, select] = useState<"weekly" | "monthly">("weekly");
  const [editing, edit] = useState<Goal | undefined>(initialGoal);
  const [category, group] = useState(() => data.categories.find((c) => c.id === initialGoal?.categoryId)?.name ?? "");
  const [error, report] = useState("");
  const [archived, toggle] = useState(false);
  const begin = (goal?: Goal) => {
    report("");
    group(data.categories.find((c) => c.id === goal?.categoryId)?.name ?? "");
    edit(goal ?? { name: "", id: "", categoryId: "", alias: "", unit: "steps", method: "Quantity" });
  };
  const save = (g: Goal) => {
    const label = category.trim();
    const old = data.categories.find((c) => c.name.toLowerCase() === label.toLowerCase());
    const cat = old ?? { name: label, id: crypto.randomUUID(), alias: aliasOf(label) };
    const alias = g.alias || aliasOf(g.name);
    const taken = [...data.categories, ...data.goals.filter((item) => item.id !== g.id)].map((c) => c.alias);
    if (!label || !g.name.trim() || !g.unit.trim() || !cat.alias || !alias)
      return report("Enter a name, category, unit and shortcut.");
    if ((!old && taken.includes(cat.alias)) || taken.includes(alias) || alias === cat.alias)
      return report("Use different, unique shortcuts for categories and goals.");
    if (!g.weekly && !g.monthly) return report("Set at least one weekly or monthly target.");
    if (g.method === "Consistency" && ((g.weekly ?? 0) > 7 || (g.monthly ?? 0) > 31))
      return report("Choose up to 7 days per week or 31 per month.");
    const goal = {
      ...g,
      name: g.name.trim(),
      unit: g.unit.trim(),
      alias,
      categoryId: cat.id,
      id: g.id || crypto.randomUUID(),
    };
    set({
      ...data,
      categories: old ? data.categories : [...data.categories, cat],
      goals: g.id ? data.goals.map((item) => (item.id === g.id ? goal : item)) : [...data.goals, goal],
    });
    if (!g.id)
      setDocs((prev) =>
        prev.map((d) => {
          if (!d.content.includes("#")) return d;
          const tasks = reconcile(d, d.content);
          return JSON.stringify(tasks) === JSON.stringify(d.tasks) ? d : { ...d, tasks };
        }),
      );
    select(goal[period] ? period : goal.weekly ? "weekly" : "monthly");
    if (initialGoal) {
      close();
      return;
    }
    edit(undefined);
  };
  const visible = data.goals.filter((g) => !!g.archived === archived);
  return (
    <Sheet title={editing ? (editing.id ? "Edit goal" : "New goal") : "Goals"} close={close}>
      {editing ? (
        <form
          className="goal-form"
          onSubmit={(e) => {
            e.preventDefault();
            save(editing);
          }}
        >
          <label className="sp-field">
            Name
            <input
              required
              placeholder="Walking"
              value={editing.name}
              onChange={(e) => edit({ ...editing, name: e.target.value })}
            />
          </label>
          <label className="sp-field">
            Category
            <input
              list="categories"
              placeholder="Gym"
              required
              disabled={!!editing.id}
              value={category}
              onChange={(e) => group(e.target.value)}
            />
          </label>
          <datalist id="categories">
            {data.categories.map((c) => (
              <option key={c.id} value={c.name} />
            ))}
          </datalist>
          <label className="sp-field">
            Shortcut
            <input
              disabled={!!editing.id}
              placeholder={"#" + (aliasOf(editing.name) || "walking")}
              value={editing.alias ? "#" + editing.alias : ""}
              onChange={(e) => edit({ ...editing, alias: aliasOf(e.target.value) })}
            />
          </label>
          <label className="sp-field">
            Track by
            <select
              disabled={!!editing.id}
              value={editing.method}
              onChange={(e) => {
                const method = e.target.value as Method;
                edit({ ...editing, method, unit: unitFor(method) });
              }}
            >
              {["Quantity", "Completion", "Duration", "Consistency"].map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          </label>
          {editing.method === "Quantity" && (
            <label className="sp-field">
              Unit
              <input
                required
                disabled={!!editing.id}
                value={editing.unit}
                onChange={(e) => edit({ ...editing, unit: e.target.value })}
              />
            </label>
          )}
          {(["weekly", "monthly"] as const).map((key) => (
            <label key={key} className="sp-field">
              {key === "weekly" ? "Weekly" : "Monthly"}
              <input
                type="number"
                min={editing.method === "Quantity" ? 0.0001 : 1}
                step={editing.method === "Quantity" ? 0.0001 : 1}
                placeholder="Optional"
                value={editing[key] ?? ""}
                onChange={(e) => edit({ ...editing, [key]: e.target.value ? Number(e.target.value) : undefined })}
              />
              {editing.unit}
            </label>
          ))}
          {error && <p role="alert">{error}</p>}
          {editing.id && data.entries.some((e) => e.goalId === editing.id) && (
            <details>
              <summary>Log history</summary>
              {data.entries
                .filter((e) => e.goalId === editing.id)
                .map((entry) => (
                  <div key={entry.id} className="sp-row">
                    {entry.date} · {entry.amount} {editing.unit}
                    <button
                      type="button"
                      className="ml-auto"
                      onClick={() => set({ ...data, entries: data.entries.filter((e) => e.id !== entry.id) })}
                    >
                      Undo
                    </button>
                  </div>
                ))}
            </details>
          )}
          <div className="sp-actions">
            {editing.id && (
              <button
                type="button"
                className="mr-auto"
                onClick={() => save({ ...editing, archived: !editing.archived })}
              >
                {editing.archived ? "Restore" : "Archive"}
              </button>
            )}
            <button type="button" onClick={() => edit(undefined)}>
              Cancel
            </button>
            <button type="submit" className="sp-primary">
              Save goal
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="sp-options">
            <button type="button" aria-pressed={period === "weekly"} onClick={() => select("weekly")}>
              This week
            </button>
            <button type="button" aria-pressed={period === "monthly"} onClick={() => select("monthly")}>
              This month
            </button>
          </div>
          <div className="sp-scroll">
            {visible.length === 0 && (
              <p>
                Start with a goal like walking 35,000 steps a week. Type its shortcut on paper and indent tasks beneath
                it.
              </p>
            )}
            {data.categories.map((c) => {
              const goals = visible.filter((g) => g.categoryId === c.id);
              if (!goals.length) return null;
              return (
                <section key={c.id}>
                  <h3>
                    {c.name} · #{c.alias}
                  </h3>
                  {goals.map((g) => {
                    const amount = progress(g, data, docs, period),
                      target = g[period];
                    return (
                      <div className="sp-row" key={g.id}>
                        <button type="button" onClick={() => begin(g)}>
                          <span className="w-full">
                            {g.name} <em>#{g.alias}</em>
                            <small>
                              {amount.toLocaleString()}
                              {target ? " / " + target.toLocaleString() : ""} {g.unit}
                            </small>
                            {target && <progress aria-label={g.name} value={Math.min(amount, target)} max={target} />}
                          </span>
                        </button>
                        {!archived && (
                          <button type="button" aria-label={"Log " + g.name} onClick={() => log({ goalId: g.id })}>
                            <PlusIcon />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </section>
              );
            })}
          </div>
          <div className="sp-actions">
            {data.goals.some((g) => g.archived) && (
              <button type="button" onClick={() => toggle(!archived)}>
                {archived ? "Active" : "Archived"}
              </button>
            )}
            <button type="button" className="sp-primary" onClick={() => begin()}>
              <PlusIcon />
              New goal
            </button>
          </div>
        </>
      )}
    </Sheet>
  );
}

export function LogDialog() {
  const [prompt, setPrompt] = useAtom(promptAtom);
  const [data, set] = useAtom(goalsAtom);
  const goal = data.goals.find((g) => g.id === prompt?.goalId);
  const today = dateKey(new Date());
  if (!goal || !prompt) return null;
  const close = () => setPrompt(null);
  const numeric = goal.method === "Duration" || goal.method === "Quantity";
  return (
    <Sheet title={"Log " + goal.name} close={close}>
      <form
        className="goal-form"
        onSubmit={(e) => {
          e.preventDefault();
          const values = new FormData(e.currentTarget);
          const amount = numeric ? Number(values.get("amount")) : 1;
          if (!(amount > 0)) return;
          set({
            ...data,
            entries: [
              ...data.entries,
              {
                id: crypto.randomUUID(),
                date: String(values.get("date")),
                amount,
                goalId: goal.id,
                taskId: prompt.taskId,
              },
            ],
          });
          close();
        }}
      >
        {numeric && (
          <label className="sp-field">
            {goal.unit}
            <input type="number" name="amount" required min="0.0001" step="0.0001" defaultValue={prompt.amount} />
          </label>
        )}
        <label className="sp-field">
          Date
          <input type="date" name="date" required max={today} defaultValue={today} />
        </label>
        <div className="sp-actions">
          <button type="button" onClick={close}>
            Skip
          </button>
          <button type="submit" className="sp-primary">
            Save entry
          </button>
        </div>
      </form>
    </Sheet>
  );
}
