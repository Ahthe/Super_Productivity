/**
 * Ardeo — study streak card with a weekly goal and a heatmap, by Code and Chill.
 * https://codeandchill.store/templates/ardeo?utm_source=21st&utm_medium=code
 */

import {
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Flame,
  Grid2X2,
  Pencil,
  Plus,
  Sparkles,
  Trophy,
} from "lucide-react";
import { AnimatePresence, animate, MotionConfig, m as motion } from "motion/react";
import { type CSSProperties, type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { shift } from "../../features/calendar/timeline";
import type { Activity, Day } from "../../features/dashboard/activity";
import { fmt } from "../../features/dashboard/activity";
import { type ActivityView, heatWindow } from "../../features/dashboard/window";
import { haptic } from "../../utils/haptics";

const EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ROW_LABEL = ["Mon", "", "Wed", "", "Fri", "", ""];
const parse = (d: string) => {
  const [y = 1970, m = 1, day = 1] = d.split("-").map(Number);
  return new Date(y, m - 1, day);
};
const label = (d: string) => {
  const t = parse(d);
  return `${DOW[t.getDay()]}, ${t.getDate()} ${MON[t.getMonth()]}`;
};

const GAP = 4;
const ROW_W = 34;

const CSS = `
.as-root{
  --as-coral-tile:color-mix(in oklab,var(--as-coral) 72%,#000);--as-on-coral:#f3fffa;--as-coral-ink:color-mix(in oklab,var(--as-on-coral) 84%,var(--as-coral-tile));
  --as-deep:var(--as-navy);--as-on-deep:#eaf4f0;--as-on-deep-muted:color-mix(in oklab,#eaf4f0 80%,var(--as-navy));
  --as-panel:color-mix(in oklab,var(--card) 93%,#cfe5db);--as-cell:color-mix(in oklab,var(--foreground) 7%,transparent);
  --as-line:color-mix(in oklab,var(--foreground) 9%,transparent);
  --as-text-coral:color-mix(in oklab,var(--as-coral) 55%,var(--foreground));
  --as-shadow:0 1px 2px rgb(12 34 28/.05),0 34px 70px -30px rgb(12 34 28/.42);
  font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased;color-scheme:light;
}
.as-root.dark{
  --card:#171717;--foreground:#fafafa;--muted-foreground:#a3a3a3;
  --as-coral-tile:color-mix(in oklab,var(--as-coral) 58%,#000);--as-on-coral:#effff8;--as-coral-ink:color-mix(in oklab,var(--as-coral) 28%,#fff);
  --as-deep:color-mix(in oklab,var(--as-navy) 80%,#fff 8%);--as-text-coral:color-mix(in oklab,var(--as-coral) 60%,#fff);
  --as-panel:color-mix(in oklab,var(--card) 92%,#14261f);--as-shadow:0 1px 2px rgb(0 0 0/.4),0 34px 70px -28px rgb(0 0 0/.85);color-scheme:dark;
}
:where(.dark) .as-root:not(.dark){--background:#fff;--foreground:#0a0a0a;--card:#fff;--card-foreground:#0a0a0a;--muted:#f5f5f5;--muted-foreground:#6b6b6b;--border:#e5e5e5;--primary:#171717;--primary-foreground:#fafafa}
.as-root :focus-visible{outline:2px solid var(--foreground);outline-offset:2px}
.as-coral :focus-visible,.as-navy :focus-visible{outline-color:currentColor}
.as-switch{display:inline-flex;min-width:0;gap:4px;padding:3.5px;background:var(--as-cell);border-radius:12px;box-shadow:var(--sp-shadow-well,inset 0 1px 2px rgb(0 0 0/.06))}
.as-switch button{display:inline-flex;white-space:nowrap;flex:1 0 auto;align-items:center;justify-content:center;gap:6px;min-height:35px;padding:0 12px;font-size:12.5px;font-weight:600;border-radius:9px;color:var(--muted-foreground);transition:background-color .14s cubic-bezier(.2,0,0,1),color .14s cubic-bezier(.2,0,0,1),box-shadow .16s cubic-bezier(.2,0,0,1),transform .15s cubic-bezier(.22,1.12,.36,1)}
.as-switch button:hover:not([aria-pressed=true]){color:var(--foreground)}
.as-switch button:active{transform:scale(.955)}
.as-switch button[aria-pressed=true]{background:var(--card);color:var(--foreground);box-shadow:var(--sp-shadow-pill,0 1.5px 4px #0002)}
.as-switch button[aria-pressed=true] svg{color:var(--as-text-coral)}
@media(pointer:coarse){.as-switch button{min-height:44px}}
.as-root.dark .as-hc[data-month]:is(.l3,.l4){color:#061d16;font-weight:600}
.as-weekdays{display:grid;grid-template-columns:repeat(7,1fr);gap:4px;text-align:center;font-size:11px;opacity:.7;margin-bottom:6px}
.as-root .as-hc[data-month],.as-future{aspect-ratio:auto;height:34px;display:grid;place-items:center;font-size:12px;border-radius:8px;font-variant-numeric:tabular-nums}
.as-future{opacity:.4;background:var(--as-cell)}
.as-hc{display:block;aspect-ratio:1;border-radius:4.5px;background:var(--as-cell);transition:background-color .35s,box-shadow .16s,transform .15s cubic-bezier(.22,1.12,.36,1)}
button.as-hc:hover{transform:scale(1.13);z-index:2;position:relative}
button.as-hc[data-month]:hover{transform:scale(1.05)}
button.as-hc:active{transform:scale(.93)}
.as-hc.l1{background:color-mix(in oklab,var(--as-coral) 30%,var(--as-panel))}
.as-hc.l2{background:color-mix(in oklab,var(--as-coral) 55%,var(--as-panel))}
.as-hc.l3{background:color-mix(in oklab,var(--as-coral) 80%,var(--as-panel))}
.as-hc.l4{background:var(--as-coral)}
.as-hc.now{box-shadow:inset 0 0 0 1.5px color-mix(in oklab,var(--foreground) 55%,transparent)}
.as-hc.on{box-shadow:0 0 0 2px var(--card),0 0 0 3.5px var(--foreground)}
.as-now{animation:as-breathe 2.4s ease-in-out infinite}
@keyframes as-breathe{50%{opacity:.5}}
@media (prefers-reduced-motion:reduce){.as-now{animation:none}}
`;

function Num({ value, className = "" }: { value: number; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const from = Number(el.textContent) || 0;
    if (from === value || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.textContent = String(value);
      return;
    }
    const c = animate(from, value, {
      duration: 0.32,
      ease: EASE,
      onUpdate: (v) => (el.textContent = String(Math.round(v))),
      onComplete: () => {
        el.textContent = String(value);
      },
    });
    return () => c.stop();
  }, [value]);
  return (
    <span ref={ref} className={className}>
      0
    </span>
  );
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(([e]) => e && setW(Math.round(e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w] as const;
}

export default function ArdeoStreak({
  stats,
  theme,
  scope,
  onLog,
  manage,
  inspect,
  canLog,
  coral = "#1fae86",
  heatOnly = false,
  categoryPanel,
}: {
  stats: Activity;
  theme: "light" | "dark";
  scope: string;
  onLog: () => void;
  manage: () => void;
  inspect: (key: string) => void;
  canLog: boolean;
  coral?: string;
  heatOnly?: boolean;
  categoryPanel?: React.ReactNode;
}) {
  const uid = useId();
  const [cursor, setCursor] = useState<number | null>(null);
  const [pages, setPages] = useState<Record<string, number>>({});
  const [view, setView] = useState<ActivityView | undefined>(() => {
    if (heatOnly) return "heatmap";
    try {
      const saved = localStorage.getItem("sp:activity-view");
      if (saved === "heatmap" || saved === "calendar") return saved;
    } catch {
      /* Storage may be disabled. */
    }
  });
  const positionKey = JSON.stringify([scope, stats.goal?.id, view]);
  const page = pages[positionKey] ?? 0;
  const setPage = (index: number) => setPages((prev) => ({ ...prev, [positionKey]: index }));
  const switchView = (next: ActivityView) => {
    haptic("selection");
    setCursor(null);
    setView(next);
    if (!heatOnly) {
      try {
        localStorage.setItem("sp:activity-view", next);
      } catch {
        /* Keep the selection for this session. */
      }
    }
  };
  const [heatRef, heatW] = useWidth<HTMLDivElement>();
  const {
    week,
    format,
    goal,
    today,
    daily: { current: streak, best },
    total,
    target,
    period,
    remaining,
  } = stats;
  const weekMin = week.reduce((n, d) => n + d.value, 0);
  const dailyMinimum =
    goal && target > 0
      ? target /
        (period === "weekly" ? 7 : new Date(parse(today).getFullYear(), parse(today).getMonth() + 1, 0).getDate())
      : 1;
  const rawRatio = target > 0 ? total / target : 0;
  const pct = Math.min(1, rawRatio);
  const displayPct = rawRatio >= 1 ? Math.round(rawRatio * 100) : Math.min(99, Math.round(rawRatio * 100));
  const barMax = Math.max(dailyMinimum * 1.15, ...week.map((d) => d.value));
  const hit = (d: Day) => d.value > 0;
  const level = (v: number) => (v <= 0 ? 0 : goal ? Math.min(4, Math.ceil((v / dailyMinimum) * 4)) : Math.min(4, v));
  const { calendar, first, cols, dates, offset, capacity, earlier } = heatWindow(
    today,
    stats.earliest,
    heatW || 640,
    page,
    view,
  );
  const cells = dates.filter((d) => d >= stats.earliest && d <= today).map(stats.day);
  const leading = (Date.parse(cells[0].date) - Date.parse(first)) / 86400000;
  const weeksShown = cols;
  const safeCursor = cursor !== null && cursor < cells.length ? cursor : null;
  const cur = safeCursor !== null ? cells[safeCursor] : null;
  const totalMin = cells.reduce((n, d) => n + d.value, 0);
  const active = cells.filter(hit).length;
  const count = (v: number) => (goal ? format(v) : fmt(v) + (v === 1 ? " day" : " days"));
  const navy = "#0e1f24";
  /* a month label over the first column that starts in that month */
  const monthCols: { col: number; text: string }[] = [];
  for (let c = 0; !calendar && c < cols; c++) {
    const t = parse(dates[c * 7]);
    const prev = monthCols[monthCols.length - 1];
    if (c === 0 ? t.getDate() <= 21 : t.getDate() <= 7) {
      if (!prev || c - prev.col >= 3) monthCols.push({ col: c, text: MON[t.getMonth()] ?? "" });
    }
  }

  const heatKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, number> = { ArrowRight: 7, ArrowLeft: -7, ArrowDown: 1, ArrowUp: -1 };
    const d = calendar
      ? ({ ArrowLeft: -1, ArrowRight: 1, ArrowDown: 7, ArrowUp: -7 } as Record<string, number>)[e.key]
      : moves[e.key];

    if (d === undefined) return;
    e.preventDefault();
    const start = Array.from(e.currentTarget.querySelectorAll("button")).indexOf(e.target as HTMLButtonElement);
    let j = start + d;
    if (j < 0 || j >= cells.length || !cells[j]) j = start;
    e.currentTarget.querySelectorAll("button")[j]?.focus();
    setCursor(j);
  };

  /* tooltip position over the hovered cell, kept inside the grid */
  const tipCol =
    safeCursor !== null ? (calendar ? (safeCursor + leading) % 7 : Math.floor((safeCursor + leading) / 7)) : 0;
  const tipRow =
    safeCursor !== null ? (calendar ? Math.floor((safeCursor + leading) / 7) : (safeCursor + leading) % 7) : 0;
  const tipAlign = tipCol < 3 ? "start" : tipCol > (calendar ? 7 : cols) - 4 ? "end" : "mid";
  const cellPct = 100 / (calendar ? 7 : cols);

  const R = 40,
    SW = 11,
    C = 2 * Math.PI * R;
  return (
    <MotionConfig reducedMotion="user">
      <section
        className={`as-root ${theme === "dark" ? "dark" : ""} w-full max-w-4xl rounded-[32px] bg-[var(--as-panel)] p-3 text-[color:var(--foreground)] shadow-[inset_0_0_0_1px_var(--as-line),var(--as-shadow)] sm:p-4`}
        style={{ "--as-coral": coral, "--as-navy": navy } as CSSProperties}
        aria-label="Activity and progress"
      >
        <style>{CSS}</style>
        {!heatOnly && (
          <div className="grid gap-3 sm:gap-4 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
            {/* streak */}
            <div className="as-coral flex flex-col rounded-[24px] bg-[var(--as-coral-tile)] p-5 text-[var(--as-on-coral)]">
              <div className="flex items-center justify-between gap-3">
                <span className="text-[14px] font-semibold text-[var(--as-coral-ink)]">
                  {scope} · {streak ? "On a roll" : "Daily streak"}
                </span>
                <span className="inline-flex h-7 items-center gap-1.5 rounded-full bg-[color-mix(in_oklab,var(--as-on-coral)_16%,transparent)] px-2.5 text-[12.5px] font-semibold">
                  <Trophy size={13} strokeWidth={2} aria-hidden="true" />
                  Best {best} {best === 1 ? "day" : "days"}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
                <div className="flex items-end gap-3">
                  <Num
                    value={streak}
                    className="text-[72px] leading-[0.9] font-medium tracking-[-0.045em] sm:text-[80px]"
                  />
                  <div className="pb-1">
                    <Flame size={22} fill="currentColor" strokeWidth={1.2} aria-hidden="true" />
                    <span className="mt-1 block text-[15px] leading-tight font-semibold text-[var(--as-coral-ink)]">
                      day streak
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onLog}
                  className="mb-1 inline-flex h-11 items-center justify-center gap-2 rounded-full bg-[var(--as-deep)] px-5 text-[14.5px] font-semibold text-[var(--as-on-deep)] shadow-[0_10px_22px_-10px_rgb(0_0_0/.62),inset_0_1px_0_rgb(255_255_255/.14)] transition-[transform,box-shadow,filter] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:-translate-y-0.5 hover:brightness-110 active:translate-y-0 active:scale-[0.96]"
                >
                  <Plus size={16} strokeWidth={2.2} aria-hidden="true" />
                  {canLog ? "Log" : "New goal"}
                </button>
              </div>

              {/* this week */}
              <div className="mt-auto pt-5">
                <div className="flex items-baseline justify-between text-[12.5px] font-semibold text-[var(--as-coral-ink)]">
                  <span>
                    {goal ? goal.name : "This week"} · {format(weekMin)}
                  </span>
                  <span>{goal ? "This week" : stats.activeToday ? "Today counted" : "No activity yet"}</span>
                </div>
                <div className="relative mt-2">
                  <i
                    className="pointer-events-none absolute inset-x-0 z-[1] block border-t border-dashed border-[color-mix(in_oklab,var(--as-on-coral)_55%,transparent)]"
                    style={{ bottom: `calc(22px + ${(dailyMinimum / barMax) * 64}px)` }}
                    aria-hidden="true"
                  />
                  <ul aria-label="This week" className="grid grid-cols-7 gap-1.5 sm:gap-2">
                    {week.map((d, i) => {
                      const isToday = d.date === today,
                        met = hit(d);
                      const h = Math.max(0, Math.min(100, (d.value / barMax) * 100));
                      return (
                        <li
                          key={d.date}
                          className="flex flex-col items-center gap-1.5"
                          aria-label={`${label(d.date)}: ${format(d.value)}${met ? ", counted" : ""}`}
                        >
                          <span
                            className={`relative block h-[64px] w-full overflow-hidden rounded-[10px] bg-[color-mix(in_oklab,var(--as-on-coral)_12%,transparent)] ${isToday ? "shadow-[inset_0_0_0_1.5px_var(--as-on-coral)]" : ""}`}
                          >
                            <motion.i
                              className={`absolute inset-x-0 bottom-0 block origin-bottom rounded-[10px] ${met ? "bg-[var(--as-on-coral)]" : "bg-[color-mix(in_oklab,var(--as-on-coral)_42%,transparent)]"} ${isToday && !met ? "as-now" : ""}`}
                              style={{ height: `${h}%` }}
                              initial={{ scaleY: 0 }}
                              animate={{ scaleY: 1 }}
                              transition={{ duration: 0.32, ease: EASE, delay: i * 0.02 }}
                            />
                          </span>
                          <small
                            className={`h-4 text-[12px] leading-4 font-bold ${isToday ? "" : "text-[var(--as-coral-ink)]"}`}
                          >
                            {isToday ? "Today" : DOW[parse(d.date).getDay()]?.slice(0, 2)}
                          </small>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </div>
            </div>

            {/* weekly goal */}
            <div className="as-navy flex flex-col rounded-[24px] bg-[var(--as-deep)] p-5 text-[var(--as-on-deep)] sm:min-h-[240px]">
              {categoryPanel ??
                (goal && !target ? (
                  <div className="my-auto grid gap-3">
                    <h2>{goal.name}</h2>
                    <strong className="text-2xl">
                      {format(total)} this {period === "monthly" ? "month" : "week"}
                    </strong>
                    <button type="button" className="h-11 rounded-full border" onClick={manage}>
                      Set a target
                    </button>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between">
                      <h2 id={`${uid}-goal`} className="text-[14px] font-semibold text-[var(--as-on-deep-muted)]">
                        {goal ? (period === "weekly" ? "Weekly goal" : "Monthly goal") : "Active days this week"}
                      </h2>
                      <button
                        type="button"
                        aria-label="Manage goals"
                        onClick={manage}
                        className="grid h-9 w-9 place-items-center rounded-full shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--as-on-deep)_25%,transparent)] transition-[background-color,transform] duration-150 ease-[cubic-bezier(0.22,1.12,0.36,1)] hover:bg-white/12 active:scale-[0.92]"
                      >
                        <Pencil size={15} aria-hidden="true" />
                      </button>
                    </div>
                    <motion.div
                      key="view"
                      className="mt-auto flex flex-col"
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -6 }}
                      transition={{ duration: 0.3, ease: EASE }}
                    >
                      <div className="flex items-center gap-4">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline gap-0.5">
                            <Num
                              value={displayPct}
                              className="as-goal-percent text-[48px] leading-none font-medium tracking-[-0.04em] sm:text-[56px]"
                            />
                            <span className="text-[18px] font-semibold text-[var(--as-on-deep-muted)]">%</span>
                          </div>
                          <small className="mt-2 block text-[13.5px] font-semibold text-[var(--as-on-deep-muted)]">
                            {fmt(total)} of {count(target)}
                          </small>
                        </div>
                        <div className="relative w-[108px] flex-none" data-ring="">
                          <meter
                            className="sr-only"
                            min={0}
                            max={100}
                            value={Math.min(100, displayPct)}
                            aria-labelledby={`${uid}-goal`}
                          />
                          <svg viewBox="0 0 100 100" className="block h-auto w-full -rotate-90" aria-hidden="true">
                            <circle
                              cx="50"
                              cy="50"
                              r={R}
                              fill="none"
                              strokeWidth={SW}
                              stroke="color-mix(in oklab,var(--as-on-deep) 13%,transparent)"
                            />
                            <motion.circle
                              cx="50"
                              cy="50"
                              r={R}
                              fill="none"
                              strokeWidth={SW}
                              stroke="var(--as-coral)"
                              strokeLinecap="round"
                              strokeDasharray={C}
                              initial={{ strokeDashoffset: C }}
                              animate={{ strokeDashoffset: C * (1 - pct) }}
                              transition={{ duration: 0.4, ease: EASE }}
                            />
                          </svg>
                          <span className="absolute inset-0 grid place-items-center text-[var(--as-coral)]">
                            <Sparkles size={24} aria-hidden="true" />
                          </span>
                        </div>
                      </div>
                      <div className="mt-5 grid grid-cols-2 gap-2 border-t border-[color-mix(in_oklab,var(--as-on-deep)_14%,transparent)] pt-4 text-[13px] font-semibold">
                        <span className="flex flex-col gap-0.5">
                          <span className="text-[var(--as-on-deep-muted)]">To go</span>
                          <span className="flex items-center gap-2 text-[15px]">
                            <i className="h-2 w-2 rounded-full bg-[var(--as-coral)]" />
                            {pct >= 1 ? "Goal met" : count(remaining)}
                          </span>
                        </span>
                        <span className="flex flex-col gap-0.5">
                          <span className="text-[var(--as-on-deep-muted)]">{goal ? "Daily pace" : "Days left"}</span>
                          <span className="text-[15px]">{goal ? format(stats.pace) : count(stats.daysLeft)}</span>
                        </span>
                      </div>
                    </motion.div>
                  </>
                ))}
            </div>
          </div>
        )}

        {/* heatmap */}
        <div className="mt-3 rounded-[24px] bg-[var(--card)] p-4 shadow-[inset_0_0_0_1px_var(--as-line)] sm:mt-4 sm:px-6 sm:py-5">
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
            <div>
              <h3 className="text-[16px] font-semibold tracking-[-0.01em]">
                {calendar
                  ? parse(dates[0]).toLocaleDateString("en-US", { month: "long", year: "numeric" })
                  : offset
                    ? `${label(cells[0].date)} – ${label(cells[cells.length - 1].date)}`
                    : `Last ${weeksShown} weeks`}
              </h3>
              <p className="mt-0.5 text-[13px] font-medium text-[color:var(--muted-foreground)]">
                {goal ? `${goal.name} · ${stats.unit}` : scope}
              </p>
            </div>
            <fieldset className="as-switch" aria-label="Activity view">
              <button type="button" aria-pressed={calendar} onClick={() => switchView("calendar")}>
                <CalendarDays size={15} aria-hidden="true" /> Calendar
              </button>
              <button type="button" aria-pressed={!calendar} onClick={() => switchView("heatmap")}>
                <Grid2X2 size={15} aria-hidden="true" /> Heatmap
              </button>
            </fieldset>
            <dl className="flex flex-wrap gap-5 text-[13px] sm:gap-7">
              {[
                ["Total", fmt(totalMin)],
                ["Active days", String(active)],
                ["Per active day", fmt(Number((totalMin / Math.max(1, active)).toFixed(2)))],
              ].map(([k, v]) => (
                <div key={k} className="flex flex-col">
                  <dt className="font-medium text-[color:var(--muted-foreground)]">{k}</dt>
                  <dd className="text-[16px] font-semibold tracking-[-0.01em]">{v}</dd>
                </div>
              ))}
            </dl>
          </div>

          {(offset > 0 || earlier) && (
            <div className="as-history">
              <button
                type="button"
                aria-label={calendar ? "Previous month" : "Earlier weeks"}
                disabled={!earlier}
                onClick={() => {
                  setCursor(null);
                  setPage(offset / capacity + 1);
                }}
              >
                <ChevronLeft size={17} />
              </button>
              <button
                type="button"
                aria-label={calendar ? "Next month" : "Recent weeks"}
                disabled={!offset}
                onClick={() => {
                  setCursor(null);
                  setPage(Math.max(0, offset / capacity - 1));
                }}
              >
                <ChevronRight size={17} />
              </button>
            </div>
          )}
          <div ref={heatRef} className="mt-4">
            <div style={{ maxWidth: calendar ? 380 : ROW_W + cols * (cols <= 8 ? 22 : 26), marginInline: "auto" }}>
              {calendar ? (
                <div className="as-weekdays">
                  {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
                    <span key={d}>{d}</span>
                  ))}
                </div>
              ) : (
                <div
                  className="relative h-5 text-[12px] font-semibold text-[color:var(--muted-foreground)]"
                  style={{ marginLeft: ROW_W }}
                  aria-hidden="true"
                >
                  {monthCols.map((m) => (
                    <span
                      key={`${m.col}-${m.text}`}
                      className="absolute top-0 whitespace-nowrap"
                      style={{ left: `min(${m.col * cellPct}%, calc(100% - 26px))` }}
                    >
                      {m.text}
                    </span>
                  ))}
                </div>
              )}
              <div className="flex">
                {!calendar && (
                  <div
                    className="grid flex-none text-[11.5px] font-semibold text-[color:var(--muted-foreground)]"
                    style={{ width: ROW_W, gridTemplateRows: "repeat(7, minmax(0, 1fr))", rowGap: GAP }}
                    aria-hidden="true"
                  >
                    {ROW_LABEL.map((r, i) => (
                      <span key={DOW[i]} className="flex items-center leading-none">
                        {r}
                      </span>
                    ))}
                  </div>
                )}
                <div className="relative min-w-0 flex-1">
                  <div
                    className="grid rounded-md"
                    style={{
                      gridTemplateColumns: `repeat(${calendar ? 7 : cols}, minmax(0, 1fr))`,
                      gridAutoFlow: calendar ? "row" : "column",
                      gridTemplateRows: calendar ? undefined : "repeat(7, auto)",
                      gap: GAP,
                    }}
                    role="toolbar"
                    aria-label="Daily activity. Use arrows to move, Enter for details."
                    aria-describedby={`${uid}-tip`}
                    onKeyDown={heatKey}
                    onBlur={() => setCursor(null)}
                    onPointerLeave={() => setCursor(null)}
                  >
                    {Array.from({ length: leading }, (_, i) => (
                      <span aria-hidden="true" className={calendar ? undefined : "as-hc"} key={shift(first, i)} />
                    ))}
                    {cells.map((d, i) => (
                      <button
                        type="button"
                        data-month={calendar || undefined}
                        tabIndex={i === (safeCursor ?? cells.length - 1) ? 0 : -1}
                        onFocus={() => setCursor(i)}
                        aria-label={`${label(d.date)}, ${format(d.value)}`}
                        onClick={() => inspect(d.date)}
                        key={d.date}
                        className={`as-hc l${level(d.value)} ${d.date === today ? "now" : ""} ${safeCursor === i ? "on" : ""}`}
                        onPointerEnter={() => setCursor(i)}
                      >
                        {calendar ? parse(d.date).getDate() : null}
                      </button>
                    ))}
                    {calendar &&
                      dates.slice(cells.length).map((date) => (
                        <span className="as-future" key={date}>
                          {parse(date).getDate()}
                        </span>
                      ))}
                  </div>
                  <AnimatePresence>
                    {cur && (
                      <motion.div
                        key="tip"
                        className="pointer-events-none absolute z-10"
                        style={{
                          left: `${(tipCol + 0.5) * cellPct}%`,
                          top: `${(tipRow / (calendar ? Math.ceil((leading + dates.length) / 7) : 7)) * 100}%`,
                        }}
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0 }}
                        transition={{ duration: 0.18, ease: EASE }}
                      >
                        <div
                          className={`absolute bottom-[6px] rounded-xl bg-[var(--foreground)] px-3 py-2 whitespace-nowrap text-[color:var(--background)] shadow-[0_12px_30px_-12px_rgb(0_0_0/.5)] ${tipAlign === "start" ? "-left-4" : tipAlign === "end" ? "-right-4" : "left-0 -translate-x-1/2"}`}
                        >
                          <span className="block text-[12px] font-medium opacity-75">{label(cur.date)}</span>
                          <span className="mt-0.5 flex items-center gap-1.5 text-[14px] font-semibold">
                            <i className={`as-hc l${level(cur.value)} w-2.5 rounded-[3px]`} />
                            {cur.value ? format(cur.value) : "Rest day"}
                            {hit(cur) && (
                              <Check size={13} strokeWidth={2.6} className="opacity-75" aria-label="counted" />
                            )}
                          </span>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-[12.5px] font-semibold text-[color:var(--muted-foreground)]">
            <p id={`${uid}-tip`} aria-live="polite">
              {cur
                ? `${label(cur.date)}: ${cur.value ? format(cur.value) : "rest day"}`
                : active === 0
                  ? "No activity recorded yet. Check off a task or log progress to begin."
                  : "Select a day for details"}
            </p>
            <div className="flex items-center gap-1.5" aria-hidden="true">
              <span className="mr-1">Less</span>
              {[0, 1, 2, 3, 4].map((l) => (
                <i key={l} className={`as-hc l${l} w-3.5`} />
              ))}
              <span className="ml-1">More</span>
            </div>
          </div>
        </div>
      </section>
    </MotionConfig>
  );
}
