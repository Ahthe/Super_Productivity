import { ArrowLeftIcon, SlidersHorizontalIcon } from "@phosphor-icons/react";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useEffect, useMemo, useRef, useState } from "react";
import ArdeoStreak from "../../components/ui/ardeo-streak";
import { completedActivityDocsAtom } from "../../utils/atoms/multi-document";
import { haptic } from "../../utils/haptics";
import { useTheme } from "../../utils/hooks/use-theme";
import { categoryColorsAtom, palette, resolveCategoryColor } from "../goals/category-colors";
import { GoalsDialog, Sheet } from "../goals/goals-dialog";
import { historicalActivityAtom } from "../goals/historical-activity";
import { goalsAtom, promptAtom } from "../goals/model";
import { targetFor } from "../goals/targets";
import { dateKey, dayLabel } from "../pages/navigation";
import { activity, type Period } from "./activity";
import { CategoryGoals } from "./category-goals";
import "./dashboard.css";

export default function Dashboard({ close }: { close: () => void }) {
  const colors = useAtomValue(categoryColorsAtom);
  const root = useRef<HTMLDialogElement>(null);
  const [data, setData] = useAtom(goalsAtom);
  const docs = useAtomValue(completedActivityDocsAtom);
  const historical = useAtomValue(historicalActivityAtom);
  const prompt = useSetAtom(promptAtom);
  const { isDarkMode } = useTheme();
  const [category, setCategory] = useState("");
  const [focusId, choose] = useState("");
  const returnTo = useRef<{ scroll: number; id: string } | null>(null);
  const focusGoal = (id: string) => {
    returnTo.current = { scroll: root.current?.scrollTop ?? 0, id };
    choose(id);
    requestAnimationFrame(() => {
      root.current?.scrollTo(0, 0);
      root.current?.querySelector<HTMLButtonElement>(".dash-selection button")?.focus({ preventScroll: true });
    });
  };
  const backToCategory = () => {
    choose("");
    const previous = returnTo.current;
    if (!previous) return;
    requestAnimationFrame(() => {
      const dialog = root.current;
      if (!dialog) return;
      dialog.scrollTop = previous.scroll;
      const row = dialog.querySelector<HTMLButtonElement>(`[data-goal-row="${CSS.escape(previous.id)}"]`);
      (row ?? dialog.querySelector<HTMLButtonElement>(".category-more"))?.focus({ preventScroll: true });
    });
  };
  const [period, setPeriod] = useState<Period>("weekly");
  const [detail, inspect] = useState("");
  const [manage, setManage] = useState<boolean | "selected" | "new">(false);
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
  const goal = available.find((g) => g.id === focusId);
  const weekly = goal && targetFor(goal, "weekly", today);
  const monthly = goal && targetFor(goal, "monthly", today);
  const selected =
    weekly && monthly ? period : monthly ? "monthly" : weekly ? "weekly" : goal?.monthly ? "monthly" : "weekly";
  const logChoices = active.id ? available : goals;
  useEffect(() => {
    if (!goal && focusId) choose("");
  }, [goal, focusId]);
  const activeCategoryId = active.id;
  const stats = useMemo(
    () => activity(data, docs, today, activeCategoryId, goal, selected, historical),
    [data, docs, today, activeCategoryId, goal, selected, historical],
  );
  const change = (id: string) => {
    haptic("selection");
    choose("");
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
      if (id !== undefined) {
        choose("");
        setCategory(id);
      }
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
    haptic("light");
    if (goal) prompt({ goalId: goal.id });
    else if (active.id && available.length === 1) prompt({ goalId: available[0].id });
    else if (logChoices.length) pick(true);
    else setManage(active.id ? "new" : true);
  };
  return (
    <dialog
      ref={root}
      className="dashboard"
      aria-label="Dashboard"
      onCancel={(e) => {
        if (e.target !== root.current) return;
        if (goal) {
          e.preventDefault();
          backToCategory();
        } else close();
      }}
    >
      <main>
        <header>
          <button
            type="button"
            aria-label={goal ? "Back to category" : "Back to paper"}
            onClick={() => {
              haptic("light");
              goal ? backToCategory() : close();
            }}
          >
            <ArrowLeftIcon />
          </button>
          <h1>Dashboard</h1>
          <button
            type="button"
            onClick={() => {
              haptic("light");
              setManage(true);
            }}
          >
            <SlidersHorizontalIcon />
            Goals
          </button>
        </header>
        <nav aria-label="Categories">
          {tabs.map((t, i) => (
            <button type="button" key={t.id} aria-pressed={active.id === t.id} onClick={() => change(t.id)}>
              {i > 0 && i < 10 && <kbd>{i}</kbd>}
              {t.id && (
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full"
                  style={{
                    backgroundColor:
                      palette[
                        resolveCategoryColor(
                          data.categories.find((c) => c.id === t.id),
                          colors,
                        )
                      ],
                  }}
                />
              )}
              {t.name}
            </button>
          ))}
        </nav>
        {goal && (
          <div className="dash-selection">
            <button type="button" onClick={backToCategory}>
              All {active.name}
            </button>
            <strong>{goal.name}</strong>
            {!!weekly && !!monthly && (
              <div>
                {(["weekly", "monthly"] as const).map((p) => (
                  <button
                    type="button"
                    key={p}
                    aria-pressed={p === selected}
                    onClick={() => {
                      haptic("selection");
                      setPeriod(p);
                    }}
                  >
                    {p === "weekly" ? "Week" : "Month"}
                  </button>
                ))}
              </div>
            )}
            <small>
              {!stats.target
                ? "No active target"
                : stats.goalRun.best
                  ? stats.goalRun.current +
                    "-" +
                    (selected === "weekly" ? "week" : "month") +
                    " goal streak · Best " +
                    stats.goalRun.best
                  : `First ${selected === "weekly" ? "weekly" : "monthly"} goal in progress`}
            </small>
          </div>
        )}
        <ArdeoStreak
          coral={
            palette[
              resolveCategoryColor(
                data.categories.find((c) => c.id === active.id),
                colors,
              )
            ]
          }
          stats={stats}
          theme={isDarkMode ? "dark" : "light"}
          scope={active.id ? active.name : "All activity"}
          onLog={log}
          canLog={!!logChoices.length}
          categoryPanel={
            active.id && !goal ? (
              <CategoryGoals categoryId={active.id} today={today} select={focusGoal} add={() => setManage("new")} />
            ) : undefined
          }
          manage={() => setManage(goal ? "selected" : true)}
          inspect={inspect}
        />
      </main>
      {manage && (
        <GoalsDialog
          initialCategoryId={manage === "new" ? active.id : undefined}
          initialGoal={manage === "selected" ? goal : undefined}
          close={() => setManage(false)}
        />
      )}
      {picker && (
        <Sheet title="Log progress" close={() => pick(false)}>
          <div className="sp-scroll">
            {logChoices.map((g) => (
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
