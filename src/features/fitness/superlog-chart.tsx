import { weightText, type WeightUnit } from "./insights";
import { useMemo, useState } from "react";
import { haptic } from "../../utils/haptics";
import { dateKey } from "../pages/navigation";
import { buildFitnessAnalytics } from "./model";
import { type FitnessData, SUPERLOG_PALETTE } from "./types";

export type SuperlogChartMode = "combined" | "lifts" | "calories";

type SuperlogChartProps = {
  unit?: WeightUnit;
  data: FitnessData;
  compact?: boolean;
  onOpenFull?: () => void;
};

// Subtle placeholder heights when the user has not logged any workouts/calories yet
const GHOST_BARS = [42, 36, 52, 46, 58, 49, 64, 54, 60, 68, 56, 72, 62, 76, 68, 82, 74, 86, 70, 78].map((h, idx) => ({
  id: `ghost-${idx + 1}`,
  height: h,
}));

export function SuperlogChart({ data, unit = "lbs", compact = false, onOpenFull }: SuperlogChartProps) {
  const [mode, setMode] = useState<SuperlogChartMode>("combined");
  const [days, setDays] = useState<14 | 20 | 30>(compact ? 14 : 20);
  const [selectedLift, setSelectedLift] = useState<string>("__top__");
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const today = dateKey(new Date());
  const analytics = useMemo(() => buildFitnessAnalytics(data, today, days, mode), [data, today, days, mode]);

  const hasData = analytics.buckets.some((b) => b.stackTotal > 0 || b.bodyWeightLbs !== null);
  const maxStack = useMemo(() => {
    let max = 0;
    for (const b of analytics.buckets) {
      if (b.stackTotal > max) max = b.stackTotal;
    }
    if (mode === "calories") {
      max = Math.max(max, analytics.calorieTarget * 1.12);
    }
    return Math.max(100, max);
  }, [analytics.buckets, analytics.calorieTarget, mode]);

  // Weight progression polyline points (overlaid cleanly on the same single Superlog graph)
  const progressionPoints = useMemo(() => {
    if (mode === "calories") return [];
    const raw: Array<{ index: number; value: number; label: string }> = [];
    analytics.buckets.forEach((bucket, index) => {
      let value: number | null = null;
      let label = "";
      if (selectedLift === "__body__") {
        if (bucket.bodyWeightLbs !== null) {
          value = bucket.bodyWeightLbs;
          label = `${weightText(bucket.bodyWeightLbs, unit)} body`;
        }
      } else if (selectedLift === "__top__") {
        if (bucket.topLiftLbs !== null && bucket.topLiftLbs > 0) {
          value = bucket.topLiftLbs;
          label = `${bucket.topLiftExercise}: ${weightText(bucket.topLiftLbs, unit)}`;
        } else if (bucket.bodyWeightLbs !== null) {
          value = bucket.bodyWeightLbs;
          label = `${weightText(bucket.bodyWeightLbs, unit)} body`;
        }
      } else {
        const match = bucket.workouts
          .filter((w) => w.exercise.toLowerCase() === selectedLift)
          .reduce((m, w) => Math.max(m, w.weightLbs), 0);
        if (match > 0) {
          value = match;
          label = `${weightText(match, unit)}`;
        }
      }
      if (value !== null) raw.push({ index, value, label });
    });

    if (raw.length === 0) return [];
    const minV = Math.min(...raw.map((p) => p.value));
    const maxV = Math.max(...raw.map((p) => p.value));
    const span = Math.max(10, maxV - minV);
    const n = analytics.buckets.length;
    return raw.map((p) => ({
      ...p,
      xPct: ((p.index + 0.5) / n) * 100,
      // Keep progression curve gracefully in the upper 14%..74% band of the graph
      yPct: 72 - ((p.value - minV) / span) * 52,
    }));
  }, [analytics.buckets, mode, selectedLift, unit]);

  const activeBucket =
    activeIndex !== null
      ? analytics.buckets[activeIndex]
      : ([...analytics.buckets].reverse().find((b) => b.stackTotal > 0 || b.bodyWeightLbs !== null) ?? null);

  const targetLinePct =
    mode === "calories" ? Math.max(6, Math.min(92, (analytics.calorieTarget / maxStack) * 100)) : null;

  return (
    <section
      className={compact ? "sl-card sl-card--compact" : "sl-card"}
      aria-label="Gym weight progression and calories analytics"
    >
      <div className="sl-card-head">
        <div className="sl-card-title-wrap">
          <h2 className="sl-card-title">
            {mode === "combined"
              ? "Weight progression & calories"
              : mode === "lifts"
                ? "Lift weight progression (" + unit + ")"
                : "Daily calorie intake (kcal)"}
          </h2>
          {!compact && analytics.lifts.length > 0 && mode !== "calories" && (
            <select
              aria-label="Progression curve metric"
              className="sl-lift-select"
              value={selectedLift}
              onChange={(e) => {
                haptic("selection");
                setSelectedLift(e.target.value);
              }}
            >
              <option value="__top__">Top lift trend</option>
              {analytics.lifts.slice(0, 8).map((l) => (
                <option key={l.exercise} value={l.exercise.toLowerCase()}>
                  {l.exercise} ({weightText(l.latestLbs, unit)})
                </option>
              ))}
              {analytics.latestBodyWeightLbs !== null && <option value="__body__">Body weight ({unit})</option>}
            </select>
          )}
        </div>

        <div className="sl-card-controls">
          <fieldset className="sl-seg" aria-label="Chart metric">
            {(
              [
                ["combined", "All"],
                ["lifts", "Lifts"],
                ["calories", "Calories"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={mode === key}
                onClick={() => {
                  haptic("selection");
                  setMode(key);
                }}
              >
                {label}
              </button>
            ))}
          </fieldset>

          {!compact && (
            <fieldset className="sl-seg" aria-label="Time window">
              {([14, 20, 30] as const).map((windowDays) => (
                <button
                  key={windowDays}
                  type="button"
                  aria-pressed={days === windowDays}
                  onClick={() => {
                    haptic("selection");
                    setDays(windowDays);
                    setActiveIndex(null);
                  }}
                >
                  {windowDays}D
                </button>
              ))}
            </fieldset>
          )}

          {compact && onOpenFull && (
            <button
              type="button"
              className="sl-open-btn"
              onClick={() => {
                haptic("light");
                onOpenFull();
              }}
            >
              Open tracker
            </button>
          )}
        </div>
      </div>

      {/* Hairline Superlog rule + interactive day inspection readout */}
      <div className="sl-inspector" aria-live="polite">
        {activeBucket ? (
          <>
            <span className="sl-inspector-date">{activeBucket.shortLabel}</span>
            <div className="sl-inspector-chips">
              {activeBucket.workouts.length > 0 && (
                <span className="sl-chip">
                  <i style={{ background: SUPERLOG_PALETTE[0] }} />
                  {activeBucket.workouts
                    .slice(0, 3)
                    .map((w) => `${w.exercise} ${weightText(w.weightLbs, unit)} (${w.sets}×${w.reps})`)
                    .join(" · ")}
                </span>
              )}
              {activeBucket.totalCalories > 0 && (
                <span className="sl-chip">
                  <i style={{ background: SUPERLOG_PALETTE[5] }} />
                  {activeBucket.totalCalories.toLocaleString()} / {analytics.calorieTarget.toLocaleString()} kcal
                </span>
              )}
              {activeBucket.bodyWeightLbs !== null && (
                <span className="sl-chip">
                  <i style={{ background: SUPERLOG_PALETTE[1] }} />
                  {weightText(activeBucket.bodyWeightLbs, unit)} body
                </span>
              )}
            </div>
          </>
        ) : (
          <span className="sl-inspector-empty">
            Log a workout or tell Mew what you ate and lifted to see your progression graph.
          </span>
        )}
      </div>

      {/* THE ONE SUPERLOG ANALYTICAL GRAPH */}
      <div
        className="sl-stage"
        onMouseLeave={() => setActiveIndex(null)}
        role="img"
        aria-label={
          hasData
            ? `Stacked bar and progression chart over ${days} days. Today's calories: ${analytics.todayCalories} of ${analytics.calorieTarget}.`
            : "Empty gym and calories chart waiting for your first log"
        }
      >
        {/* Subtle horizontal Superlog gridlines */}
        <div className="sl-gridlines" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>

        {/* Calorie target rule when viewing Calories mode */}
        {targetLinePct !== null && (
          <div className="sl-target-line" style={{ bottom: `${targetLinePct}%` }} aria-hidden="true">
            <span>{analytics.calorieTarget.toLocaleString()} kcal goal</span>
          </div>
        )}

        {/* Stacked vertical columns (Superlog tight 2px gap aesthetic) */}
        <div className="sl-bars">
          {hasData
            ? analytics.buckets.map((bucket, idx) => {
                const isSelected = activeIndex === idx;
                const dimmed = activeIndex !== null && !isSelected;
                return (
                  <button
                    key={bucket.date}
                    type="button"
                    className="sl-col"
                    data-active={isSelected ? "true" : "false"}
                    data-dimmed={dimmed ? "true" : "false"}
                    aria-label={`${bucket.shortLabel}: ${bucket.totalCalories} kcal, ${bucket.workouts.length} lifts`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onFocus={() => setActiveIndex(idx)}
                    onClick={() => {
                      haptic("selection");
                      setActiveIndex((cur) => (cur === idx ? null : idx));
                    }}
                  >
                    <span className="sl-col-stack">
                      {bucket.segments.map((seg) => {
                        const heightPct = Math.max(2.5, (seg.value / maxStack) * 100);
                        return (
                          <span
                            key={seg.key}
                            className="sl-seg-block"
                            style={{
                              height: `${heightPct}%`,
                              backgroundColor: seg.color,
                            }}
                          />
                        );
                      })}
                    </span>
                  </button>
                );
              })
            : GHOST_BARS.slice(0, Math.min(days, GHOST_BARS.length)).map((bar) => (
                <div key={bar.id} className="sl-col sl-col--ghost" aria-hidden="true">
                  <span className="sl-col-stack">
                    {SUPERLOG_PALETTE.slice(0, 5).map((color, bandIdx) => (
                      <span
                        key={color}
                        className="sl-seg-block"
                        style={{
                          height: `${Math.max(4, bar.height * (0.28 - bandIdx * 0.03))}%`,
                          backgroundColor: color,
                        }}
                      />
                    ))}
                  </span>
                </div>
              ))}
        </div>

        {/* Weight Progression Trend Polyline Overlay (inside the same single graph!) */}
        {hasData && progressionPoints.length >= 2 && (
          <svg className="sl-trend-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <polyline
              fill="none"
              stroke="var(--sl-trend-stroke)"
              strokeWidth="1.6"
              vectorEffect="non-scaling-stroke"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={progressionPoints.map((p) => `${p.xPct.toFixed(2)},${p.yPct.toFixed(2)}`).join(" ")}
            />
          </svg>
        )}
        {hasData && progressionPoints.length >= 1 && (
          <div className="sl-trend-dots" aria-hidden="true">
            {progressionPoints.map((p) => (
              <span
                key={p.index}
                className="sl-trend-dot"
                data-active={activeIndex === p.index ? "true" : "false"}
                style={{ left: `${p.xPct}%`, top: `${p.yPct}%` }}
              />
            ))}
          </div>
        )}
      </div>

      {/* Bottom axis + clean Superlog legend */}
      <div className="sl-footer">
        <div className="sl-axis-labels" aria-hidden="true">
          <span>{analytics.buckets[0]?.shortLabel}</span>
          <span>{analytics.buckets[Math.floor(analytics.buckets.length / 2)]?.shortLabel}</span>
          <span>{analytics.buckets[analytics.buckets.length - 1]?.shortLabel}</span>
        </div>

        {analytics.legend.length > 0 && (
          <div className="sl-legend">
            {analytics.legend.map((item) => (
              <span key={item.key} className="sl-legend-item">
                <i style={{ backgroundColor: item.color }} />
                {item.label}
              </span>
            ))}
            {progressionPoints.length >= 2 && mode !== "calories" && (
              <span className="sl-legend-item">
                <i className="sl-legend-line" />
                Weight trend
              </span>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
