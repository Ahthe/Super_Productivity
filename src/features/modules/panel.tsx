import { categoryColorsAtom, palette, resolveCategoryColor } from "../goals/category-colors";
import { CategoryGoals } from "../dashboard/category-goals";
import { targetFor } from "../goals/targets";
import { useState, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { useAtomValue, useSetAtom } from "jotai";
import { LazyMotion, domAnimation } from "motion/react";
import { CaretDownIcon, CaretRightIcon, PushPinIcon, XIcon } from "@phosphor-icons/react";
import { completedActivityDocsAtom, scheduledTaskDocsAtom } from "../../utils/atoms/multi-document";
import { historicalActivityAtom } from "../goals/historical-activity";
import { useTheme } from "../../utils/hooks/use-theme";
import { goalsAtom, promptAtom } from "../goals/model";
import { Sheet, GoalsDialog } from "../goals/goals-dialog";
import { dateKey, dayLabel } from "../pages/navigation";
import { activity } from "../dashboard/activity";
import Ardeo from "../../components/ui/ardeo-streak";
import { registry, type Module } from "./registry";
import { clock, segments, type Block } from "../calendar/timeline";
import { scheduledBlocks } from "../calendar/schedule";
import { AmbienceCard } from "../focus/ambience-card";
import { DeepWorkCard } from "../focus/deepwork-card";
import { PomodoroCard } from "../focus/pomodoro-card";
import { fitnessAtom } from "../fitness/model";
import { SuperlogChart } from "../fitness/superlog-chart";
import "../fitness/fitness.css";
import "../dashboard/dashboard.css";

function Agenda({ item, date, page }: { item: Module; date: string; page?: string }) {
  const docs = useAtomValue(scheduledTaskDocsAtom);
  const [blocks, set] = useState<Block[]>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    let live = true;
    const refresh = async () => {
      try {
        const { storage } = await import("../calendar/storage");
        const db = await storage();
        try {
          const rows = await db.getAll("blocks");
          if (live) set(rows);
        } finally {
          db.close();
        }
      } catch {
        if (live) fail(true);
      }
    };
    void refresh();
    window.addEventListener("sp-calendar-change", refresh);
    return () => {
      live = false;
      window.removeEventListener("sp-calendar-change", refresh);
    };
  }, []);
  const tasks = docs
    .flatMap((d) => d.tasks ?? [])
    .filter((t) => (item.goalId ? t.goalId === item.goalId : !item.categoryId || item.categoryId === t.categoryId));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const done = new Map(
    docs
      .flatMap((d) => Object.entries(d.completed ?? {}))
      .filter(([, t]) =>
        item.goalId ? t.goalId === item.goalId : !item.categoryId || t.categoryId === item.categoryId,
      ),
  );
  const open = (taskId?: string, blockId?: string) =>
    window.dispatchEvent(
      new CustomEvent("sp-open-calendar", {
        detail: { page, date, categoryId: item.categoryId, goalId: item.goalId, taskId, blockId },
      }),
    );
  const all = [...(blocks ?? []), ...scheduledBlocks(docs)];
  const rows = (blocks && segments(all, date))
    ?.filter((b) => !item.categoryId || (b.taskId && (byId.has(b.taskId) || done.has(b.taskId))))
    .sort((a, b) => a.start - b.start);
  const pending = docs
    .find((d) => d.id === page)
    ?.tasks?.filter((t) => !t.checked && byId.has(t.id) && !all.some((b) => b.taskId === t.id));
  return (
    <div className="sp-agenda">
      <button type="button" onClick={() => open()}>
        {dayLabel(date)} ↗
      </button>
      {failed ? (
        "Calendar unavailable"
      ) : !rows ? (
        "Loading…"
      ) : rows.length === 0 ? (
        <small>No time blocks</small>
      ) : (
        rows.map((b) => (
          <button type="button" key={b.id} onClick={() => open(undefined, b.id)}>
            <time>
              {clock(b.start)} – {clock(b.end)}
            </time>{" "}
            {b.taskId && (byId.get(b.taskId)?.checked || done.has(b.taskId)) ? "✓ " : ""}
            {b.taskId && !b.id.startsWith("paper:") ? byId.get(b.taskId)?.title || b.title : b.title}
          </button>
        ))
      )}
      {pending?.map((t) => (
        <button type="button" key={t.id} onClick={() => open(t.id)}>
          <time>Unscheduled</time> {t.title}
        </button>
      ))}
    </div>
  );
}

export default function Panel({
  item,
  page,
  update,
}: {
  item: Module;
  page?: string;
  update: (patch: Partial<Module> | null) => void;
}) {
  const data = useAtomValue(goalsAtom);
  const fitnessData = useAtomValue(fitnessAtom);
  const colors = useAtomValue(categoryColorsAtom);
  const activityDocs = useAtomValue(completedActivityDocsAtom);
  const historical = useAtomValue(historicalActivityAtom);
  const prompt = useSetAtom(promptAtom);
  const { isDarkMode } = useTheme();
  const [detail, inspect] = useState("");
  const [manage, edit] = useState(false);
  const [today, setToday] = useState(() => dateKey(new Date()));
  useEffect(() => {
    const timer = setInterval(() => setToday(dateKey(new Date())), 30000);
    return () => clearInterval(timer);
  }, []);
  const category = data.categories.find((c) => c.id === item.categoryId);
  const goals = data.goals.filter((g) => !g.archived);
  const choices = goals.filter((g) => !category || g.categoryId === category.id);
  const goal = choices.find((g) => g.id === item.goalId);
  const missing = (item.categoryId && !category) || (item.goalId && !goal);
  const weekly = goal && targetFor(goal, "weekly", today);
  const monthly = goal && targetFor(goal, "monthly", today);
  const period = weekly && monthly ? (item.period ?? "weekly") : monthly ? "monthly" : weekly ? "weekly" : goal?.monthly ? "monthly" : "weekly";
  const categoryId = category?.id ?? "";
  const stats = useMemo(
    () => activity(data, activityDocs, today, categoryId, goal, period, historical),
    [data, activityDocs, today, categoryId, goal, period, historical],
  );
  const pageDate = activityDocs.find((d) => d.id === page)?.dateKey ?? today;
  const label = goal?.name ?? category?.name ?? "Overview";
  const needsGoal = item.kind === "progress" && !goal;
  const selectGoal = (relink: boolean) => (
    <select
      aria-label={relink ? "Relink" : "Goal"}
      value={goal?.id ?? ""}
      onChange={(e) => {
        const selected = goals.find((g) => g.id === e.target.value);
        update({ goalId: selected?.id, categoryId: selected?.categoryId ?? (relink ? undefined : item.categoryId) });
      }}
    >
      <option disabled={needsGoal || !!relink} value="">
        {relink ? "Relink" : needsGoal ? "Choose goal" : label === "Overview" ? "Overview" : "All activity"}
      </option>
      {(relink ? goals : choices).map((g) => (
        <option key={g.id} value={g.id}>
          {g.name}
        </option>
      ))}
    </select>
  );
  const log = () => {
    const selected = goal ?? (category && choices.length === 1 ? choices[0] : undefined);
    if (selected) prompt({ goalId: selected.id });
    else if (choices.length) inspect("pick");
    else edit(true);
  };
  const isEphemeral = Boolean(registry[item.kind].ephemeral);
  const headerSubtitle =
    item.kind === "pomodoro"
      ? (goal?.name ?? category?.name ?? "Focus timer")
      : item.kind === "gym"
        ? "Weight & calories"
        : item.kind === "deepwork"
          ? (item.argMinutes ? `${item.argMinutes} min preset` : (goal?.name ?? category?.name ?? "Focus preset"))
          : item.kind === "rain"
            ? "Ambient audio"
            : item.kind === "ambience"
              ? "Ambient sounds"
              : missing
                ? "Unavailable"
                : label;
  return (
    <LazyMotion features={domAnimation}>
      <section className="sp-panel">
        <header>
          <button
            type="button"
            aria-expanded={!item.collapsed}
            aria-label={item.collapsed ? "Expand" : "Collapse"}
            onClick={() => update({ collapsed: !item.collapsed })}
          >
            {item.collapsed ? <CaretRightIcon /> : <CaretDownIcon />}
          </button>
          <span>
            {registry[item.kind].name} · {headerSubtitle}
            {item.collapsed && goal && item.kind !== "calendar" && !isEphemeral ? " · " + stats.format(stats.total) : ""}
          </span>
          {page && !isEphemeral && (
            <button
              type="button"
              aria-pressed={!!item.pinned}
              aria-label={item.pinned ? "Unpin" : "Pin"}
              onClick={() => update({ pinned: !item.pinned })}
            >
              <PushPinIcon weight={item.pinned ? "fill" : "regular"} />
            </button>
          )}
          <button
            type="button"
            aria-label={isEphemeral ? `Close ${registry[item.kind].name}` : "Remove module"}
            onClick={() => update(null)}
          >
            <XIcon />
          </button>
        </header>
        {!item.collapsed &&
          (item.kind === "pomodoro" ? (
            <PomodoroCard
              context={{
                sourcePageId: page,
                categoryId: item.categoryId,
                goalId: item.goalId,
              }}
              onDismissCard={() => update(null)}
            />
          ) : item.kind === "deepwork" ? (
            <DeepWorkCard
              initialMinutes={item.argMinutes}
              context={{
                sourcePageId: page,
                categoryId: item.categoryId,
                goalId: item.goalId,
              }}
              onDismissCard={() => update(null)}
            />
          ) : item.kind === "rain" ? (
            <AmbienceCard presetSound="rain" />
          ) : item.kind === "ambience" ? (
            <AmbienceCard />
          ) : item.kind === "gym" ? (
            <div style={{ padding: "8px 10px 10px" }}>
              <SuperlogChart
                data={fitnessData}
                compact
                onOpenFull={() => window.dispatchEvent(new CustomEvent("sp-open-fitness"))}
              />
            </div>
          ) : missing ? (
            selectGoal(true)
          ) : item.kind === "calendar" ? (
            <Agenda item={item} page={page} date={pageDate} />
          ) : (
            <>
              {(needsGoal ||
                (item.kind === "dashboard" && category && goal) ||
                (!!monthly && !!weekly)) && (
                <div className="sp-prefs">
                  {choices.length === 0 ? (
                    <button type="button" onClick={() => edit(true)}>
                      Create goal
                    </button>
                  ) : (
                    (needsGoal || item.kind === "dashboard") && selectGoal(false)
                  )}
                  {!!weekly && !!monthly && (
                    <button
                      type="button"
                      onClick={() => update({ period: period === "weekly" ? "monthly" : "weekly" })}
                    >
                      {period === "weekly" ? "Week" : "Month"} ⇄
                    </button>
                  )}
                </div>
              )}
              {item.kind === "progress" ? (
                goal && (
                  <div className="sp-progress">
                    <div>
                      {stats.target ? `${stats.total.toLocaleString()} of ${stats.format(stats.target)}` : "No active target"} · {period}{" "}
                      <button type="button" onClick={log}>
                        + Log
                      </button>
                    </div>
                    {!!stats.target && <progress value={stats.total} max={stats.target} />}
                  </div>
                )
              ) : (
                <div className="dashboard sp-inline" data-heat={item.kind === "heatmap"}>
                  <Ardeo
                    coral={
                      palette[
                        resolveCategoryColor(
                          category ?? data.categories.find((c) => c.id === goal?.categoryId),
                          colors,
                        )
                      ]
                    }
                    heatOnly={item.kind === "heatmap"}
                    scope={category?.name ?? label}
                    categoryPanel={category && !goal && item.kind === "dashboard" ? (
                      <CategoryGoals categoryId={category.id} today={today}
                        select={(goalId) => update({ goalId })} add={() => edit(true)} />
                    ) : undefined}
                    theme={isDarkMode ? "dark" : "light"}
                    stats={stats}
                    inspect={inspect}
                    onLog={log}
                    canLog={!!choices.length}
                    manage={() => edit(true)}
                  />
                </div>
              )}
            </>
          ))}
      </section>
      {manage && createPortal(<GoalsDialog initialCategoryId={!goal ? categoryId || undefined : undefined} initialGoal={goal} close={() => edit(false)} />, document.body)}
      {detail &&
        createPortal(
          <Sheet title={detail === "pick" ? "Log progress" : dayLabel(detail)} close={() => inspect("")}>
            <div className="sp-scroll">
              {detail === "pick" ? (
                choices.map((g) => (
                  <div key={g.id} className="dash-entry">
                    <button
                      type="button"
                      onClick={() => {
                        inspect("");
                        prompt({ goalId: g.id });
                      }}
                    >
                      {g.name} · {g.unit}
                    </button>
                  </div>
                ))
              ) : (
                <>
                  <p>
                    {label} · {stats.format(stats.day(detail).value)}
                  </p>
                  {stats.day(detail).details.map((row) => (
                    <div className="dash-entry" key={row.entryId ?? row.taskId}>
                      {row.title} {goal && stats.format(row.amount)}
                    </div>
                  ))}
                </>
              )}
            </div>
          </Sheet>,
          document.body,
        )}
    </LazyMotion>
  );
}
