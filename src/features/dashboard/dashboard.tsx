import { useEffect, useMemo, useRef, useState } from "react";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { ArrowLeftIcon, SlidersHorizontalIcon } from "@phosphor-icons/react";
import { useTheme } from "../../utils/hooks/use-theme";
import { completedActivityDocsAtom } from "../../utils/atoms/multi-document";
import { historicalActivityAtom } from "../goals/historical-activity";
import { goalsAtom, promptAtom } from "../goals/model";
import { Sheet, GoalsDialog } from "../goals/goals-dialog";
import { dateKey, dayLabel } from "../pages/navigation";
import { activity, type Period } from "./activity";
import ArdeoStreak from "../../components/ui/ardeo-streak";
import "./dashboard.css";

export default function Dashboard({ close }: { close: () => void }) {
  const root = useRef<HTMLDialogElement>(null);
  const [data, setData] = useAtom(goalsAtom);
  const docs = useAtomValue(completedActivityDocsAtom);
  const historical = useAtomValue(historicalActivityAtom);
  const prompt = useSetAtom(promptAtom);
  const { isDarkMode } = useTheme();
  const [category, setCategory] = useState("");
  const [choices, choose] = useState<Record<string, string>>({});
  const [period, setPeriod] = useState<Period>("weekly");
  const [detail, inspect] = useState("");
  const [manage, setManage] = useState<boolean | "selected">(false);
  const [picker, pick] = useState(false);
  const [today, setToday] = useState(() => dateKey(new Date()));
  useEffect(() => {
    const el = root.current;
    el?.showModal();
    const refresh = () => setToday(dateKey(new Date()));
    const timer = setInterval(refresh, 30000);
    window.addEventListener("focus", refresh);
    return () => {
      el?.close();
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  const tabs = [{ id: "", name: "Overview" }, ...data.categories];
  const active = tabs.find((t) => t.id === category) ?? tabs[0];
  const goals = data.goals.filter((g) => !g.archived);
  const available = goals.filter((g) => g.categoryId === active.id);
  const goal = available.find((g) => g.id === choices[category]) ?? available[0];
  const selected: Period = goal?.[period] ? period : goal?.weekly ? "weekly" : goal?.monthly ? "monthly" : "weekly";
  const activeCategoryId = active.id;
  const stats = useMemo(
    () => activity(data, docs, today, activeCategoryId, goal, selected, historical),
    [data, docs, today, activeCategoryId, goal, selected, historical],
  );
  const change = (id: string) => {
    setCategory(id);
    inspect("");
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || !/^\d$/.test(e.key)) return;
      const target = e.target as HTMLElement;
      if (
        target.matches("input,select,textarea,[contenteditable=true]") ||
        manage ||
        picker ||
        detail ||
        document.querySelector("dialog[open]:not(.dashboard)")
      )
        return;
      const index = Number(e.key);
      const id = index === 0 ? "" : data.categories[index - 1]?.id;
      if (id !== undefined) setCategory(id);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [manage, picker, detail, data.categories]);
  useEffect(() => {
    if (!category) return;
    const nav = root.current?.querySelector<HTMLElement>("nav");
    const activeBtn = nav?.querySelector<HTMLElement>("[aria-pressed=true]");
    if (!nav || !activeBtn) return;
    // Scroll only the horizontal tab strip — never shift vertical dialog scroll position
    const btnLeft = activeBtn.offsetLeft;
    const btnRight = btnLeft + activeBtn.offsetWidth;
    if (btnLeft < nav.scrollLeft) nav.scrollLeft = btnLeft;
    else if (btnRight > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = btnRight - nav.clientWidth;
  }, [category]);
  const log = () => {
    if (goal) prompt({ goalId: goal.id });
    else if (!category && goals.length) pick(true);
    else setManage(true);
  };
  return (
    <dialog
      ref={root}
      className="dashboard"
      aria-label="Dashboard"
      onCancel={(e) => {
        if (e.target === root.current) close();
      }}
    >
      <main>
        <header>
          <button type="button" aria-label="Back to paper" onClick={close}>
            <ArrowLeftIcon />
          </button>
          <h1>Dashboard</h1>
          <button type="button" onClick={() => setManage(true)}>
            <SlidersHorizontalIcon />
            Goals
          </button>
        </header>
        <nav aria-label="Categories">
          {tabs.map((t, i) => (
            <button type="button" key={t.id} aria-pressed={active.id === t.id} onClick={() => change(t.id)}>
              {i > 0 && i < 10 && <kbd>{i}</kbd>}
              {t.name}
            </button>
          ))}
        </nav>
        {goal && (
          <div className="dash-selection">
            {available.length > 1 ? (
              <select
                aria-label="Goal"
                value={goal.id}
                onChange={(e) => choose({ ...choices, [category]: e.target.value })}
              >
                {available.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            ) : (
              <strong>{goal.name}</strong>
            )}
            {goal.weekly && goal.monthly && (
              <div>
                {(["weekly", "monthly"] as const).map((p) => (
                  <button type="button" key={p} aria-pressed={p === selected} onClick={() => setPeriod(p)}>
                    {p === "weekly" ? "Week" : "Month"}
                  </button>
                ))}
              </div>
            )}
            <small title="Calculated using the current target">
              {stats.goalRun.best
                ? stats.goalRun.current +
                  "-" +
                  (selected === "weekly" ? "week" : "month") +
                  " goal streak · Best " +
                  stats.goalRun.best
                : "First " + (selected === "weekly" ? "weekly" : "monthly") + " goal in progress"}
            </small>
          </div>
        )}
        <ArdeoStreak
          stats={stats}
          theme={isDarkMode ? "dark" : "light"}
          scope={active.id ? active.name : "All activity"}
          onLog={log}
          canLog={!!goal || (!category && !!goals.length)}
          manage={() => setManage(goal ? "selected" : true)}
          inspect={inspect}
        />
      </main>
      {manage && <GoalsDialog initialGoal={manage === "selected" ? goal : undefined} close={() => setManage(false)} />}
      {picker && (
        <Sheet title="Log progress" close={() => pick(false)}>
          <div className="sp-scroll">
            {goals.map((g) => (
              <div key={g.id} className="sp-row">
                <button
                  type="button"
                  onClick={() => {
                    pick(false);
                    prompt({ goalId: g.id });
                  }}
                >
                  {g.name} · {g.unit}
                </button>
              </div>
            ))}
          </div>
        </Sheet>
      )}
      {detail && (
        <Sheet title={dayLabel(detail)} close={() => inspect("")}>
          <div className="sp-scroll">
            <p>
              {goal?.name ?? active.name} · {stats.format(stats.day(detail).value)}
            </p>
            {stats.day(detail).details.map((item) => (
              <div className="dash-entry" key={item.entryId ?? item.taskId}>
                <span>{item.title}</span>
                {goal && <strong>{stats.format(item.amount)}</strong>}
                {item.entryId && (
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm("Remove this entry from goal history?"))
                        setData({ ...data, entries: data.entries.filter((e) => e.id !== item.entryId) });
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
          </div>
        </Sheet>
      )}
    </dialog>
  );
}
