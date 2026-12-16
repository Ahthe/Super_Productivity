import { useState, useRef, useEffect, type ReactNode } from "react";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { XIcon, PlusIcon } from "@phosphor-icons/react";
import { completedActivityDocsAtom, documentsAtom } from "../../utils/atoms/multi-document";
import { dateKey } from "../pages/navigation";
import { historicalActivityAtom } from "./historical-activity";
import { goalsAtom, progress, promptAtom, type Goal, type Method, type TargetPeriod } from "./model";
import {
  applyTargetChange,
  nextPeriod,
  periodRangeLabel,
  targetFor,
  targetVersionFor,
  upcomingTargetFor,
} from "./targets";
import { reconcile } from "./tasks";
import {
  categoryColorsAtom,
  ColorChoices,
  palette,
  resolveCategoryColor,
  type CategoryColor,
} from "./category-colors";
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

type CadenceDraft = {
  amount: string;
  oneTime: boolean;
  effective: "current" | "next";
};

function initialDraft(goal: Goal | undefined, period: TargetPeriod, today: string): CadenceDraft {
  if (!goal?.id) return { amount: "", oneTime: false, effective: "current" };
  const upcoming = upcomingTargetFor(goal, period, today);
  if (upcoming) {
    return {
      amount: String(upcoming.amount),
      oneTime: upcoming.to === upcoming.from,
      effective: "next",
    };
  }
  const activeVersion = targetVersionFor(goal, period, today);
  const currentTarget = targetFor(goal, period, today);
  if (currentTarget !== undefined) {
    return {
      amount: String(currentTarget),
      oneTime: Boolean(activeVersion && activeVersion.to === activeVersion.from),
      effective: "next",
    };
  }
  return { amount: "", oneTime: false, effective: "current" };
}

function sameDraft(a: CadenceDraft, b: CadenceDraft): boolean {
  return a.amount.trim() === b.amount.trim() && a.oneTime === b.oneTime && a.effective === b.effective;
}

function buildPreview(
  name: string,
  category: string,
  unit: string,
  drafts: Record<TargetPeriod, CadenceDraft>,
  existingActive: Record<TargetPeriod, boolean>,
  isEditing: boolean,
): string {
  const parts: string[] = [];
  for (const period of ["weekly", "monthly"] as const) {
    const draft = drafts[period];
    const num = Number(draft.amount);
    if (!draft.amount.trim() || !Number.isFinite(num) || num <= 0) continue;
    const isNext = isEditing && existingActive[period] && draft.effective === "next";
    const cadence = draft.oneTime
      ? period === "weekly"
        ? isNext
          ? "next week only"
          : "this week only"
        : isNext
          ? "next month only"
          : "this month only"
      : period === "weekly"
        ? "every week"
        : "every month";
    const unitLabel = num === 1 ? unit.trim().replace(/s$/, "") : unit.trim();
    parts.push(`${num.toLocaleString()} ${unitLabel} ${cadence}`.trim());
  }
  const subject = name.trim();
  const group = category.trim();
  if (!parts.length) {
    if (!isEditing) return "";
    return `${subject || "Goal"}${group ? ` in ${group}` : ""} · No active target`;
  }
  return `${subject || "Goal"} ${parts.join(" and ")}${group ? ` in ${group}` : ""}`;
}

export function GoalsDialog({
  close,
  initialGoal,
  initialCategoryId,
}: {
  close: () => void;
  initialGoal?: Goal;
  initialCategoryId?: string;
}) {
  const [data, set] = useAtom(goalsAtom);
  const setDocs = useSetAtom(documentsAtom);
  const activityDocs = useAtomValue(completedActivityDocsAtom);
  const historical = useAtomValue(historicalActivityAtom);
  const log = useSetAtom(promptAtom);
  const today = dateKey(new Date());

  const [period, select] = useState<TargetPeriod>("weekly");
  const [colors, setColors] = useAtom(categoryColorsAtom);
  const [colorEditor, setColorEditor] = useState("");
  const [newColor, setNewColor] = useState<CategoryColor>("Jade");
  const [creatingCategory, setCreatingCategory] = useState(false);
  const [catName, setCatName] = useState("");
  const [catAlias, setCatAlias] = useState("");

  const [editing, edit] = useState<Goal | undefined>(() => {
    if (initialGoal) return initialGoal;
    if (initialCategoryId) {
      return { name: "", id: "", categoryId: initialCategoryId, alias: "", unit: "steps", method: "Quantity" };
    }
    return undefined;
  });
  const [category, group] = useState(() => {
    const cid = initialGoal?.categoryId ?? initialCategoryId;
    return data.categories.find((c) => c.id === cid)?.name ?? "";
  });
  const [drafts, setDrafts] = useState<Record<TargetPeriod, CadenceDraft>>(() => ({
    weekly: initialDraft(initialGoal, "weekly", today),
    monthly: initialDraft(initialGoal, "monthly", today),
  }));
  const [baseDrafts, setBaseDrafts] = useState<Record<TargetPeriod, CadenceDraft>>(() => ({
    weekly: initialDraft(initialGoal, "weekly", today),
    monthly: initialDraft(initialGoal, "monthly", today),
  }));
  const [error, report] = useState("");
  const [archived, toggle] = useState(false);

  const reconcileTaggedDocs = () => {
    setDocs((prev) =>
      prev.map((d) => {
        if (!d.content.includes("#")) return d;
        const tasks = reconcile(d, d.content);
        return JSON.stringify(tasks) === JSON.stringify(d.tasks) ? d : { ...d, tasks };
      }),
    );
  };

  const begin = (goal?: Goal, prefillCategoryId?: string) => {
    report("");
    setCreatingCategory(false);
    const cid = goal?.categoryId ?? prefillCategoryId ?? "";
    group(data.categories.find((c) => c.id === cid)?.name ?? "");
    const nextEditing = goal ?? { name: "", id: "", categoryId: cid, alias: "", unit: "steps", method: "Quantity" };
    const nextDrafts = {
      weekly: initialDraft(goal, "weekly", today),
      monthly: initialDraft(goal, "monthly", today),
    };
    setDrafts(nextDrafts);
    setBaseDrafts(nextDrafts);
    edit(nextEditing);
  };

  const beginCategory = () => {
    report("");
    edit(undefined);
    setNewColor("Jade");
    setCatName("");
    setCatAlias("");
    setCreatingCategory(true);
  };

  const updateDraft = (key: TargetPeriod, patch: Partial<CadenceDraft>) => {
    setDrafts((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  };

  const saveCategory = () => {
    const label = catName.trim();
    const alias = catAlias || aliasOf(label);
    if (!label || !alias) return report("Enter a category name and shortcut.");
    if (data.categories.some((c) => c.name.toLowerCase() === label.toLowerCase())) {
      return report("That category already exists.");
    }
    const taken = [...data.categories, ...data.goals].map((c) => c.alias);
    if (taken.includes(alias)) return report("Use a unique shortcut for each category and goal.");
    const nextCat = {
      id: crypto.randomUUID(),
      name: label,
      alias,
      ...(newColor !== "Jade" ? { color: newColor } : {}),
    };
    set({ ...data, categories: [...data.categories, nextCat] });
    if (newColor !== "Jade") setColors((prev) => ({ ...prev, [nextCat.id]: newColor }));
    reconcileTaggedDocs();
    setCreatingCategory(false);
    report("");
  };

  const save = (g: Goal, overrideArchived?: boolean) => {
    const label = category.trim();
    const old = data.categories.find((c) => c.name.toLowerCase() === label.toLowerCase());
    const cat = old ?? { name: label, id: crypto.randomUUID(), alias: aliasOf(label) };
    const alias = g.alias || aliasOf(g.name);
    const taken = [...data.categories, ...data.goals.filter((item) => item.id !== g.id)].map((c) => c.alias);
    if (!label || !g.name.trim() || !g.unit.trim() || !cat.alias || !alias)
      return report("Enter a name, category, unit and shortcut.");
    if ((!old && taken.includes(cat.alias)) || taken.includes(alias) || alias === cat.alias)
      return report("Use different, unique shortcuts for categories and goals.");

    const parsed: Record<TargetPeriod, number | undefined> = {
      weekly: drafts.weekly.amount.trim() ? Number(drafts.weekly.amount) : undefined,
      monthly: drafts.monthly.amount.trim() ? Number(drafts.monthly.amount) : undefined,
    };
    for (const p of ["weekly", "monthly"] as const) {
      const val = parsed[p];
      if (val !== undefined && (!Number.isFinite(val) || val <= 0)) {
        return report("Enter a positive target amount.");
      }
    }
    if (!g.id && !parsed.weekly && !parsed.monthly) {
      return report("Set at least one weekly or monthly target.");
    }
    if (g.method === "Consistency" && ((parsed.weekly ?? 0) > 7 || (parsed.monthly ?? 0) > 31)) {
      return report("Choose up to 7 days per week or 31 per month.");
    }

    let goal: Goal = {
      ...g,
      name: g.name.trim(),
      unit: g.unit.trim(),
      alias,
      categoryId: cat.id,
      id: g.id || crypto.randomUUID(),
      ...(overrideArchived !== undefined ? { archived: overrideArchived } : {}),
    };

    if (overrideArchived === undefined) {
      for (const p of ["weekly", "monthly"] as const) {
        if (!g.id) {
          if (parsed[p] !== undefined) {
            goal = applyTargetChange(goal, {
              period: p,
              amount: parsed[p],
              oneTime: drafts[p].oneTime,
              effective: "current",
              today,
            });
          }
        } else if (!sameDraft(drafts[p], baseDrafts[p])) {
          const hadTarget = targetFor(g, p, today) !== undefined || upcomingTargetFor(g, p, today) !== undefined;
          goal = applyTargetChange(goal, {
            period: p,
            amount: parsed[p],
            oneTime: drafts[p].oneTime,
            effective: hadTarget ? drafts[p].effective : "current",
            today,
          });
        }
      }
    }

    set({
      ...data,
      categories: old ? data.categories : [...data.categories, cat],
      goals: g.id ? data.goals.map((item) => (item.id === g.id ? goal : item)) : [...data.goals, goal],
    });
    if (!g.id) reconcileTaggedDocs();

    const activeWeekly = targetFor(goal, "weekly", today);
    const activeMonthly = targetFor(goal, "monthly", today);
    select(
      (period === "weekly" ? activeWeekly : activeMonthly)
        ? period
        : activeWeekly
          ? "weekly"
          : activeMonthly
            ? "monthly"
            : period,
    );
    if (initialGoal || initialCategoryId) {
      close();
      return;
    }
    edit(undefined);
  };

  const visible = data.goals.filter((g) => !!g.archived === archived);
  const existingActive: Record<TargetPeriod, boolean> = {
    weekly: Boolean(editing?.id && (targetFor(editing, "weekly", today) !== undefined || upcomingTargetFor(editing, "weekly", today) !== undefined)),
    monthly: Boolean(editing?.id && (targetFor(editing, "monthly", today) !== undefined || upcomingTargetFor(editing, "monthly", today) !== undefined)),
  };
  const preview = editing
    ? buildPreview(editing.name, category, editing.unit, drafts, existingActive, Boolean(editing.id))
    : "";

  const sheetTitle = creatingCategory ? "New category" : editing ? (editing.id ? "Edit goal" : "New goal") : "Goals";

  return (
    <Sheet title={sheetTitle} close={close}>
      {creatingCategory ? (
        <form
          className="goal-form"
          onSubmit={(e) => {
            e.preventDefault();
            saveCategory();
          }}
        >
          <label className="sp-field">
            Name
            <input
              required
              placeholder="Gym"
              value={catName}
              onChange={(e) => setCatName(e.target.value)}
            />
          </label>
          <label className="sp-field">
            Shortcut
            <input
              placeholder={"#" + (aliasOf(catName) || "gym")}
              value={catAlias ? "#" + catAlias : ""}
              onChange={(e) => setCatAlias(aliasOf(e.target.value))}
            />
          </label>
          <ColorChoices value={newColor} choose={setNewColor} />
          {error && <p role="alert">{error}</p>}
          <div className="sp-actions">
            <button type="button" onClick={() => setCreatingCategory(false)}>
              Cancel
            </button>
            <button type="submit" className="sp-primary">
              Save category
            </button>
          </div>
        </form>
      ) : editing ? (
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
          {(["weekly", "monthly"] as const).map((key) => {
            const draft = drafts[key];
            const hasExisting = existingActive[key];
            const dirty = !sameDraft(draft, baseDrafts[key]);
            const isNext = Boolean(editing.id && hasExisting && draft.effective === "next");
            const rangeDate = isNext ? nextPeriod(today, key) : today;
            const upcoming = editing.id ? upcomingTargetFor(editing, key, today) : undefined;
            return (
              <div key={key} className="goal-cadence">
                <label className="sp-field">
                  <span>{key === "weekly" ? "Every week" : "Every month"}</span>
                  <input
                    type="number"
                    aria-label={key === "weekly" ? "Every week (Weekly)" : "Every month (Monthly)"}
                    min={editing.method === "Quantity" ? 0.0001 : 1}
                    step={editing.method === "Quantity" ? 0.0001 : 1}
                    placeholder="Optional"
                    value={draft.amount}
                    onChange={(e) => updateDraft(key, { amount: e.target.value })}
                  />
                  <span>{editing.unit}</span>
                </label>
                <div className="goal-cadence-meta">
                  <small className="goal-range">{periodRangeLabel(rangeDate, key)}</small>
                  {draft.amount.trim() !== "" && (
                    <label className="goal-check">
                      <input
                        type="checkbox"
                        checked={draft.oneTime}
                        onChange={(e) => updateDraft(key, { oneTime: e.target.checked })}
                      />
                      {key === "weekly"
                        ? isNext
                          ? "Next week only"
                          : "This week only"
                        : isNext
                          ? "Next month only"
                          : "This month only"}
                    </label>
                  )}
                </div>
                {editing.id && hasExisting && dirty && (
                  <fieldset
                    className="goal-effective"
                    aria-label={key === "weekly" ? "Weekly change timing" : "Monthly change timing"}
                  >
                    <button
                      type="button"
                      aria-pressed={draft.effective === "next"}
                      onClick={() => updateDraft(key, { effective: "next" })}
                    >
                      {key === "weekly" ? "Next week" : "Next month"}
                    </button>
                    <button
                      type="button"
                      aria-pressed={draft.effective === "current"}
                      onClick={() => updateDraft(key, { effective: "current" })}
                    >
                      Apply to current period
                    </button>
                  </fieldset>
                )}
                {editing.id && upcoming && !dirty && (
                  <small className="goal-upcoming">
                    Scheduled {key === "weekly" ? "next week" : "next month"}: {upcoming.amount.toLocaleString()}{" "}
                    {editing.unit}
                    {upcoming.to === upcoming.from ? " (one period)" : ""}
                  </small>
                )}
              </div>
            );
          })}
          {preview && <p className="goal-preview">{preview}</p>}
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
                onClick={() => save(editing, !editing.archived)}
              >
                {editing.archived ? "Restore" : "Archive"}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (initialGoal || initialCategoryId) close();
                else edit(undefined);
              }}
            >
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
            {visible.length === 0 && (archived || data.categories.length === 0) && (
              <p>
                Start with a goal like walking 35,000 steps a week. Type its shortcut on paper and indent tasks beneath
                it.
              </p>
            )}
            {data.categories.map((c) => {
              const goals = visible.filter((g) => g.categoryId === c.id);
              if (!goals.length && archived) return null;
              return (
                <section key={c.id}>
                  <div className="category-label">
                    <h3>{c.name} · #{c.alias}</h3>
                    <button type="button" aria-label={`Change color for ${c.name}, ${resolveCategoryColor(c, colors)}`}
                      title="Change category color" aria-expanded={colorEditor === c.id}
                      onClick={() => setColorEditor(colorEditor === c.id ? "" : c.id)}>
                      <span style={{ backgroundColor: palette[resolveCategoryColor(c, colors)] }} />
                    </button>
                  </div>
                  {colorEditor === c.id && (
                    <ColorChoices value={resolveCategoryColor(c, colors)} choose={(name) => {
                      setColors((prev) => {
                        const next = { ...prev };
                        if (name === "Jade") delete next[c.id];
                        else next[c.id] = name;
                        return next;
                      });
                      set({
                        ...data,
                        categories: data.categories.map((cat) =>
                          cat.id === c.id ? { ...cat, color: name } : cat,
                        ),
                      });
                    }} />
                  )}
                  {goals.length === 0 && (
                    <div className="sp-row goal-empty-cat">
                      <small>No goals yet</small>
                      <button type="button" onClick={() => begin(undefined, c.id)}>
                        Add goal
                      </button>
                    </div>
                  )}
                  {goals.map((g) => {
                    const amount = progress(g, data, activityDocs, period, new Date(), historical);
                    const target = targetFor(g, period, today);
                    const upcoming = upcomingTargetFor(g, period, today);
                    return (
                      <div className="sp-row" key={g.id}>
                        <button type="button" onClick={() => begin(g)}>
                          <span className="w-full">
                            {g.name} <em>#{g.alias}</em>
                            <small>
                              {amount.toLocaleString()}
                              {target ? " / " + target.toLocaleString() : ""} {g.unit}
                              {!target ? " · No active target" : ""}
                              {upcoming
                                ? ` · Next ${period === "weekly" ? "week" : "month"}: ${upcoming.amount.toLocaleString()}`
                                : ""}
                            </small>
                            {target && (
                              <progress
                                aria-label={g.name}
                                value={Math.min(amount, target)}
                                max={target}
                                style={{ color: palette[resolveCategoryColor(c, colors)] }}
                              />
                            )}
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
            <button type="button" onClick={beginCategory}>
              New category
            </button>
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
