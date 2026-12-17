import { useMemo, useState } from "react";
import { useAtom } from "jotai";
import { goalsAtom } from "../goals/model";
import { scoped } from "../sync/scope";
import { weightText, weeklyStats, goalValue, type WeightUnit } from "./insights";
import type { FitnessData } from "./types";
import "./progress-panel.css";

export function readSetting(key: string) {
  try {
    return localStorage.getItem(scoped("sp:superlog:" + key));
  } catch {
    return null;
  }
}
export function saveSetting(key: string, value: string) {
  try {
    localStorage.setItem(scoped("sp:superlog:" + key), value);
  } catch {
    /* Keep the current view usable without storage. */
  }
}
export function ProgressPanel({
  data,
  day,
  unit,
  change,
}: {
  data: FitnessData;
  day: string;
  unit: WeightUnit;
  change: (unit: WeightUnit) => void;
}) {
  const stats = useMemo(() => weeklyStats(data, day), [data, day]);
  const [goals, setGoals] = useAtom(goalsAtom);
  const [target, setTarget] = useState(() => readSetting("protein") ?? "");
  const [id, select] = useState(() => readSetting("goal") ?? "");
  const options = goals.goals.filter((g) => goalValue(g, stats) !== null);
  const goal = options.find((g) => g.id === id);
  const amount = goal && goalValue(goal, stats);
  const exists = goals.entries.some((e) => e.goalId === id && e.date === day);
  function post() {
    if (!goal || !amount || exists) return;
    setGoals((prev) =>
      prev.entries.some((e) => e.goalId === id && e.date === day)
        ? prev
        : { ...prev, entries: [...prev.entries, { goalId: id, id: crypto.randomUUID(), amount, date: day }] },
    );
  }
  return (
    <details className="fit-insights">
      <summary>
        <span>Progress & records</span>
        <span>
          {stats.protein}g{Number(target) > 0 ? " / " + target + "g" : ""} protein
        </span>
      </summary>
      <div className="fit-inside">
        <div className="fit-stat">
          <span>Volume since Monday</span>
          <b>{weightText(stats.volume, unit)}</b>
        </div>
        <div className="fit-stat">
          <span>7-day average weight</span>
          <b>{stats.mean == null ? "—" : weightText(stats.mean, unit)}</b>
        </div>
        {stats.mean != null && stats.previous != null && (
          <div className="fit-stat">
            <span>Previous 7 days</span>
            <b>{weightText(stats.previous, unit)}</b>
          </div>
        )}
        <div className="fit-stat">
          <span>Weight unit</span>
          <div className="sl-seg">
            {(["lbs", "kg"] as const).map((u) => (
              <button type="button" key={u} aria-pressed={unit === u} onClick={() => change(u)}>
                {u}
              </button>
            ))}
          </div>
        </div>
        <label className="fit-stat">
          Daily protein target (g)
          <input
            type="number"
            min="1"
            step="1"
            inputMode="numeric"
            placeholder="Optional"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            onBlur={(e) => {
              const v = e.target.validity.valid ? target : "";
              setTarget(v);
              saveSetting("protein", v);
            }}
          />
        </label>
        {Number(target) > 0 && (
          <progress aria-label="Protein today" value={Math.min(stats.protein, Number(target))} max={Number(target)} />
        )}
        <h3>Personal records</h3>
        {stats.records.length === 0 && <small>Log a weighted lift to see your first record.</small>}
        {stats.records.map((r) => (
          <div className="fit-stat" key={r.name}>
            <span>
              {r.name}
              <small>{r.date}</small>
            </span>
            <b>{weightText(r.weight, unit)}</b>
          </div>
        ))}
        <h3>Gym goal</h3>
        {options.length ? (
          <>
            <select
              aria-label="Linked fitness goal"
              value={goal ? id : ""}
              onChange={(e) => {
                select(e.target.value);
                saveSetting("goal", e.target.value);
              }}
            >
              <option value="">Choose a goal</option>
              {options.map((g) => (
                <option key={g.id} value={g.id}>
                  {goals.categories.find((c) => c.id === g.categoryId)?.name} · {g.name} ({g.unit})
                </option>
              ))}
            </select>
            {goal && (
              <>
                <small>Copies today's total once. Edit posted progress in Goals if your log changes.</small>
                <button type="button" className="fit-btn fit-btn--primary" onClick={post} disabled={!amount || exists}>
                  {exists
                    ? "Already logged today"
                    : amount
                      ? "Post " + amount + " " + goal.unit + " to goal"
                      : "No matching activity today"}
                </button>
              </>
            )}
          </>
        ) : (
          <small>In Goals, create a quantity goal measured in sets, reps, workouts or grams of protein.</small>
        )}
        <small>Unit, protein target and goal selection are saved on this device.</small>
      </div>
    </details>
  );
}
