import { ProgressPanel, readSetting, saveSetting } from "./progress-panel";
import { weightText, weightNumber, inPounds, type WeightUnit } from "./insights";
import {
  ArrowCounterClockwiseIcon,
  ArrowLeftIcon,
  BarbellIcon,
  FireIcon,
  ScalesIcon,
  TrashIcon,
} from "@phosphor-icons/react";
import { useAtomValue } from "jotai";
import { useEffect, useMemo, useRef, useState } from "react";
import { haptic } from "../../utils/haptics";
import { dateKey } from "../pages/navigation";
import {
  buildFitnessAnalytics,
  fitnessAtom,
  logBodyWeightEntry,
  logCalorieEntry,
  logWorkoutEntry,
  removeBodyWeightEntry,
  removeCalorieEntry,
  removeWorkoutEntry,
  restoreFitnessTrashItem,
  setCalorieTarget,
} from "./model";
import { SuperlogChart } from "./superlog-chart";
import { SUPERLOG_PALETTE } from "./types";
import "./fitness.css";

type LogTab = "workout" | "calories" | "bodyweight";

const QUICK_EXERCISES = ["Bench Press", "Squat", "Deadlift", "Overhead Press", "Barbell Row", "Pull-ups"];

export default function FitnessPage({ close }: { close: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const data = useAtomValue(fitnessAtom);
  const today = dateKey(new Date());

  const [tab, setTab] = useState<LogTab>("workout");
  const [exercise, setExercise] = useState("Bench Press");
  const [unit, setUnit] = useState<WeightUnit>(() => (readSetting("unit") === "kg" ? "kg" : "lbs"));
  const [weightLbs, setWeightLbs] = useState(() => String(weightNumber(135, unit)));
  function changeUnit(next: WeightUnit) {
    if (unit === next) return;
    const convert = (v: string) => (v ? String(weightNumber(inPounds(Number(v), unit), next)) : "");
    setWeightLbs(convert);
    setBodyWeight(convert);
    setUnit(next);
    saveSetting("unit", next);
  }
  const [sets, setSets] = useState("3");
  const [reps, setReps] = useState("8");

  const [calories, setCalories] = useState("");
  const [proteinG, setProteinG] = useState("");
  const [mealLabel, setMealLabel] = useState("");

  const [bodyWeight, setBodyWeight] = useState(() =>
    data.bodyWeights.length ? String(weightNumber(data.bodyWeights[data.bodyWeights.length - 1].weightLbs, unit)) : "",
  );
  const [logDate, setLogDate] = useState(today);
  const [targetInput, setTargetInput] = useState(String(data.calorieTarget));

  useEffect(() => {
    setTargetInput(String(data.calorieTarget));
  }, [data.calorieTarget]);

  useEffect(() => {
    const el = dialogRef.current;
    if (el && !el.open) el.showModal();
    return () => {
      if (el?.open) el.close();
    };
  }, []);

  const analytics = useMemo(() => buildFitnessAnalytics(data, today, 20, "combined"), [data, today]);
  const topLift = analytics.lifts[0] ?? null;

  const recentFeed = useMemo(() => {
    const items: Array<{
      id: string;
      kind: LogTab;
      date: string;
      createdAt: number;
      title: string;
      subtitle: string;
      color: string;
    }> = [];
    for (const w of data.workouts) {
      const liftInfo = analytics.lifts.find((l) => l.exercise.toLowerCase() === w.exercise.toLowerCase());
      items.push({
        id: w.id,
        kind: "workout",
        date: w.date,
        createdAt: w.createdAt,
        title: `${w.exercise} · ${weightText(w.weightLbs, unit)}`,
        subtitle: `${w.sets} sets × ${w.reps} reps · ${w.date}`,
        color: liftInfo?.color ?? SUPERLOG_PALETTE[0],
      });
    }
    for (const c of data.calories) {
      items.push({
        id: c.id,
        kind: "calories",
        date: c.date,
        createdAt: c.createdAt,
        title: `${c.calories.toLocaleString()} kcal${c.label ? ` · ${c.label}` : ""}`,
        subtitle: `${c.proteinG ? `${c.proteinG}g protein · ` : ""}${c.date}`,
        color: SUPERLOG_PALETTE[5],
      });
    }
    for (const b of data.bodyWeights) {
      items.push({
        id: b.id,
        kind: "bodyweight",
        date: b.date,
        createdAt: b.createdAt,
        title: `Body weight · ${weightText(b.weightLbs, unit)}`,
        subtitle: b.date,
        color: SUPERLOG_PALETTE[1],
      });
    }
    return items.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt).slice(0, 24);
  }, [data, analytics.lifts, unit]);

  const submitWorkout = (e: React.FormEvent) => {
    e.preventDefault();
    const w = inPounds(Number(weightLbs), unit);
    if (!exercise.trim() || !Number.isFinite(w) || w < 0) return;
    logWorkoutEntry({
      exercise: exercise.trim(),
      weightLbs: w,
      sets: Number(sets) || 3,
      reps: Number(reps) || 8,
      date: logDate,
    });
    haptic("success");
  };

  const submitCalories = (e: React.FormEvent) => {
    e.preventDefault();
    const cal = Number(calories);
    if (!Number.isFinite(cal) || cal <= 0) return;
    logCalorieEntry({
      calories: cal,
      proteinG: Number(proteinG) > 0 ? Number(proteinG) : undefined,
      label: mealLabel.trim() || undefined,
      date: logDate,
    });
    haptic("success");
    setCalories("");
    setProteinG("");
    setMealLabel("");
  };

  const submitBodyWeight = (e: React.FormEvent) => {
    e.preventDefault();
    const bw = inPounds(Number(bodyWeight), unit);
    if (!Number.isFinite(bw) || bw < 40) return;
    logBodyWeightEntry({ weightLbs: bw, date: logDate });
    haptic("success");
  };

  const handleDelete = (item: { id: string; kind: LogTab }) => {
    haptic("light");
    if (item.kind === "workout") removeWorkoutEntry(item.id);
    else if (item.kind === "calories") removeCalorieEntry(item.id);
    else removeBodyWeightEntry(item.id);
  };

  const calPct = Math.min(100, Math.round((analytics.todayCalories / Math.max(1, analytics.calorieTarget)) * 100));

  return (
    <dialog
      ref={dialogRef}
      className="fitness"
      aria-label="Gym and Calories"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div className="fit-shell">
        <header className="fit-top">
          <button
            type="button"
            className="fit-back"
            onClick={() => {
              haptic("light");
              close();
            }}
          >
            <ArrowLeftIcon size={15} weight="bold" />
            <span>Back to paper</span>
          </button>

          <div className="fit-title-row">
            <h1>Gym &amp; Calories</h1>
            <div className="fit-head-actions">
              <label className="fit-target-pill">
                <span>Daily goal</span>
                <input
                  type="number"
                  min={800}
                  max={8000}
                  step={50}
                  aria-label="Daily calorie goal"
                  value={targetInput}
                  onChange={(e) => setTargetInput(e.target.value)}
                  onBlur={() => {
                    const n = Number(targetInput);
                    if (Number.isFinite(n) && n >= 800 && n <= 8000) setCalorieTarget(n);
                    else setTargetInput(String(data.calorieTarget));
                  }}
                />
                <span>kcal</span>
              </label>
            </div>
          </div>
        </header>

        {/* Compact 4-metric overview */}
        <section className="fit-kpis" aria-label="Fitness summary">
          <div className="fit-kpi">
            <span className="fit-kpi-label">Today&apos;s calories</span>
            <strong className="fit-kpi-value">{analytics.todayCalories.toLocaleString()}</strong>
            <span className="fit-kpi-sub">
              of {analytics.calorieTarget.toLocaleString()} kcal ({calPct}%)
            </span>
          </div>
          <div className="fit-kpi">
            <span className="fit-kpi-label">Top lift progression</span>
            <strong className="fit-kpi-value">{topLift ? `${weightText(topLift.latestLbs, unit)}` : "—"}</strong>
            <span className="fit-kpi-sub">
              {topLift ? (
                <>
                  {topLift.exercise}{" "}
                  {topLift.deltaLbs !== 0 && (
                    <span className="fit-kpi-delta">
                      {topLift.deltaLbs > 0 ? "+" : ""}
                      {weightText(topLift.deltaLbs, unit)}
                    </span>
                  )}
                </>
              ) : (
                "Log your first lift"
              )}
            </span>
          </div>
          <div className="fit-kpi">
            <span className="fit-kpi-label">Workouts (7d)</span>
            <strong className="fit-kpi-value">{analytics.workoutsThisWeek}</strong>
            <span className="fit-kpi-sub">
              {analytics.totalVolumeThisWeekLbs > 0
                ? `${weightText(analytics.totalVolumeThisWeekLbs, unit)} in 7 days`
                : "No sets logged yet"}
            </span>
          </div>
          <div className="fit-kpi">
            <span className="fit-kpi-label">Body weight</span>
            <strong className="fit-kpi-value">
              {analytics.latestBodyWeightLbs !== null ? `${weightText(analytics.latestBodyWeightLbs, unit)}` : "—"}
            </strong>
            <span className="fit-kpi-sub">
              {analytics.bodyWeightDeltaLbs !== null
                ? `${analytics.bodyWeightDeltaLbs > 0 ? "+" : ""}${weightText(analytics.bodyWeightDeltaLbs, unit)} overall`
                : analytics.avg7dCalories > 0
                  ? `7d avg ${analytics.avg7dCalories.toLocaleString()} kcal`
                  : "Optional weigh-in"}
            </span>
          </div>
        </section>

        {/* THE ONE SUPERLOG ANALYTICAL GRAPH */}
        <SuperlogChart data={data} unit={unit} />
        <ProgressPanel data={data} day={today} unit={unit} change={changeUnit} />

        {/* Quick Log + Recent Logs */}
        <div className="fit-grid">
          <section className="fit-panel" aria-label="Quick log">
            <div className="fit-panel-head">
              <h3>Quick log</h3>
              <div className="sl-seg" role="tablist" aria-label="Entry type">
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "workout"}
                  onClick={() => {
                    haptic("selection");
                    setTab("workout");
                  }}
                >
                  Workout
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "calories"}
                  onClick={() => {
                    haptic("selection");
                    setTab("calories");
                  }}
                >
                  Calories
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === "bodyweight"}
                  onClick={() => {
                    haptic("selection");
                    setTab("bodyweight");
                  }}
                >
                  Body wt
                </button>
              </div>
            </div>

            {tab === "workout" && (
              <form className="fit-form" onSubmit={submitWorkout}>
                <div className="fit-preset-chips">
                  {QUICK_EXERCISES.map((name) => (
                    <button
                      key={name}
                      type="button"
                      className="fit-chip-btn"
                      onClick={() => {
                        haptic("selection");
                        setExercise(name);
                      }}
                    >
                      {name}
                    </button>
                  ))}
                </div>
                <div className="fit-form-row fit-form-row--2">
                  <div className="fit-input-group">
                    <label htmlFor="fit-exercise">Exercise</label>
                    <input
                      id="fit-exercise"
                      className="fit-input"
                      value={exercise}
                      onChange={(e) => setExercise(e.target.value)}
                      placeholder="e.g. Bench Press"
                      required
                    />
                  </div>
                  <div className="fit-input-group">
                    <label htmlFor="fit-date">Date</label>
                    <input
                      id="fit-date"
                      type="date"
                      className="fit-input"
                      value={logDate}
                      onChange={(e) => setLogDate(e.target.value)}
                    />
                  </div>
                </div>
                <div className="fit-form-row">
                  <div className="fit-input-group">
                    <label htmlFor="fit-lbs">Weight ({unit})</label>
                    <input
                      id="fit-lbs"
                      type="number"
                      min={0}
                      max={weightNumber(2000, unit)}
                      step="any"
                      className="fit-input"
                      value={weightLbs}
                      onChange={(e) => setWeightLbs(e.target.value)}
                      required
                    />
                  </div>
                  <div className="fit-input-group">
                    <label htmlFor="fit-sets">Sets</label>
                    <input
                      id="fit-sets"
                      type="number"
                      min={1}
                      max={50}
                      className="fit-input"
                      value={sets}
                      onChange={(e) => setSets(e.target.value)}
                    />
                  </div>
                  <div className="fit-input-group">
                    <label htmlFor="fit-reps">Reps</label>
                    <input
                      id="fit-reps"
                      type="number"
                      min={1}
                      max={500}
                      className="fit-input"
                      value={reps}
                      onChange={(e) => setReps(e.target.value)}
                    />
                  </div>
                </div>
                <button type="submit" className="fit-btn fit-btn--primary">
                  <BarbellIcon size={16} weight="bold" />
                  <span>Log workout</span>
                </button>
              </form>
            )}

            {tab === "calories" && (
              <form className="fit-form" onSubmit={submitCalories}>
                <div className="fit-form-row fit-form-row--2">
                  <div className="fit-input-group">
                    <label htmlFor="fit-kcal">Calories (kcal)</label>
                    <input
                      id="fit-kcal"
                      type="number"
                      min={1}
                      max={15000}
                      className="fit-input"
                      value={calories}
                      onChange={(e) => setCalories(e.target.value)}
                      placeholder="1800"
                      required
                    />
                  </div>
                  <div className="fit-input-group">
                    <label htmlFor="fit-protein">Protein (g, optional)</label>
                    <input
                      id="fit-protein"
                      type="number"
                      min={0}
                      max={600}
                      className="fit-input"
                      value={proteinG}
                      onChange={(e) => setProteinG(e.target.value)}
                      placeholder="140"
                    />
                  </div>
                </div>
                <div className="fit-form-row fit-form-row--2">
                  <div className="fit-input-group">
                    <label htmlFor="fit-meal">Meal / note</label>
                    <input
                      id="fit-meal"
                      className="fit-input"
                      value={mealLabel}
                      onChange={(e) => setMealLabel(e.target.value)}
                      placeholder="e.g. Chicken & rice, or Daily total"
                    />
                  </div>
                  <div className="fit-input-group">
                    <label htmlFor="fit-cal-date">Date</label>
                    <input
                      id="fit-cal-date"
                      type="date"
                      className="fit-input"
                      value={logDate}
                      onChange={(e) => setLogDate(e.target.value)}
                    />
                  </div>
                </div>
                <button type="submit" className="fit-btn fit-btn--primary">
                  <FireIcon size={16} weight="bold" />
                  <span>Log calories</span>
                </button>
              </form>
            )}

            {tab === "bodyweight" && (
              <form className="fit-form" onSubmit={submitBodyWeight}>
                <div className="fit-form-row fit-form-row--2">
                  <div className="fit-input-group">
                    <label htmlFor="fit-bw">Body weight ({unit})</label>
                    <input
                      id="fit-bw"
                      type="number"
                      min={unit === "kg" ? 18.2 : 40}
                      max={weightNumber(800, unit)}
                      step="any"
                      className="fit-input"
                      value={bodyWeight}
                      onChange={(e) => setBodyWeight(e.target.value)}
                      placeholder="175"
                      required
                    />
                  </div>
                  <div className="fit-input-group">
                    <label htmlFor="fit-bw-date">Date</label>
                    <input
                      id="fit-bw-date"
                      type="date"
                      className="fit-input"
                      value={logDate}
                      onChange={(e) => setLogDate(e.target.value)}
                    />
                  </div>
                </div>
                <button type="submit" className="fit-btn fit-btn--primary">
                  <ScalesIcon size={16} weight="bold" />
                  <span>Log body weight</span>
                </button>
              </form>
            )}

            <div className="fit-mew-hint">
              Tip: Tell Mew directly — &ldquo;I ate 1,800 calories today and benched 185 pounds for 3 sets of 8&rdquo; —
              and it logs straight to this chart. You can also type <code>/gym</code> on any page.
            </div>
          </section>

          <section className="fit-panel" aria-label="Recent logs">
            <div className="fit-panel-head">
              <h3>Recent activity</h3>
              <span className="fit-kpi-sub">{recentFeed.length} entries</span>
            </div>

            {recentFeed.length === 0 ? (
              <p className="fit-empty">
                No workouts or calories logged yet. Add one on the left or tell Mew what you ate and lifted today.
              </p>
            ) : (
              <div className="fit-log-list">
                {recentFeed.map((item) => (
                  <div key={`${item.kind}-${item.id}`} className="fit-log-row">
                    <div className="fit-log-main">
                      <span className="fit-log-dot" style={{ backgroundColor: item.color }} aria-hidden="true" />
                      <div className="fit-log-copy">
                        <strong>{item.title}</strong>
                        <small>{item.subtitle}</small>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="fit-del-btn"
                      aria-label={`Remove ${item.title}`}
                      onClick={() => handleDelete(item)}
                    >
                      <TrashIcon size={15} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {(data.trashed?.length ?? 0) > 0 && (
              <details className="fit-trash-details">
                <summary>Recently deleted ({data.trashed?.length})</summary>
                <div className="fit-log-list" style={{ marginTop: 8 }}>
                  {(data.trashed ?? []).slice(0, 10).map((entry) => {
                    const label =
                      entry.kind === "workout"
                        ? `${entry.item.exercise} · ${weightText(entry.item.weightLbs, unit)}`
                        : entry.kind === "calories"
                          ? `${entry.item.calories.toLocaleString()} kcal${entry.item.label ? ` · ${entry.item.label}` : ""}`
                          : `Body weight · ${weightText(entry.item.weightLbs, unit)}`;
                    return (
                      <div key={`trash-${entry.item.id}`} className="fit-log-row">
                        <div className="fit-log-copy">
                          <strong>{label}</strong>
                          <small>{entry.item.date}</small>
                        </div>
                        <button
                          type="button"
                          className="fit-chip-btn"
                          onClick={() => {
                            haptic("success");
                            restoreFitnessTrashItem(entry.item.id);
                          }}
                        >
                          <ArrowCounterClockwiseIcon size={13} style={{ marginRight: 4, display: "inline" }} />
                          Restore
                        </button>
                      </div>
                    );
                  })}
                </div>
              </details>
            )}
          </section>
        </div>
      </div>
    </dialog>
  );
}
