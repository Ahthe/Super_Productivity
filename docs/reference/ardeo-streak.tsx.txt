/**
 * Ardeo — study streak card with a weekly goal and a heatmap, by Code and Chill.
 * https://codeandchill.store/templates/ardeo?utm_source=21st&utm_medium=code
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { AnimatePresence, MotionConfig, animate, motion } from "motion/react";
import { Check, Flame, Minus, Pencil, Plus, Sparkles, Trophy, X } from "lucide-react";

/**
 * The learning streak from Ardeo: a jade tile with the day streak and this
 * week's days, a deep pine tile with the weekly goal ring (edit it in place), and
 * the last weeks of study as a heatmap. "Log" adds a lesson to today, so the
 * streak, the week, the ring and today's cell all move together. Hover a day
 * (or focus the heatmap and use the arrow keys) to read it.
 */

export interface StudyDay {
  /** Local date as "YYYY-MM-DD". The last entry is today. */
  date: string;
  /** Minutes studied that day. */
  minutes: number;
}

export interface ArdeoStudyStreakProps {
  /** Consecutive days, oldest first, ending today. */
  days: StudyDay[];
  /** Minutes a day needs to count for the streak. */
  dailyMinimum?: number;
  /** Starting weekly goal in hours. */
  weeklyGoal?: number;
  /** Minutes added by the log button. */
  lessonMinutes?: number;
  /** Most weeks shown in the heatmap; it shows as many as fit at about 16px a day. */
  weeks?: number;
  /** Signal colour: streak tile, ring and heatmap (hex). */
  coral?: string;
  /** Deep panel colour: goal tile and buttons (hex). */
  navy?: string;
  theme?: "light" | "dark";
  onLog?: (day: StudyDay) => void;
  onGoalChange?: (hours: number) => void;
  className?: string;
}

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
const hm = (min: number) => (min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, "0")}m`);
const level = (m: number) => (m <= 0 ? 0 : m < 30 ? 1 : m < 60 ? 2 : m < 90 ? 3 : 4);
const CELL = 16;
const GAP = 4;
const ROW_W = 34;

const CSS = `
.as-root{
  --as-coral-tile:color-mix(in oklab,var(--as-coral) 72%,#000);--as-on-coral:#f3fffa;--as-coral-ink:color-mix(in oklab,var(--as-on-coral) 84%,var(--as-coral-tile));
  --as-deep:var(--as-navy);--as-on-deep:#eaf4f0;--as-on-deep-muted:color-mix(in oklab,#eaf4f0 70%,var(--as-navy));
  --as-panel:color-mix(in oklab,var(--card) 93%,#cfe5db);--as-cell:color-mix(in oklab,var(--foreground) 7%,transparent);
  --as-line:color-mix(in oklab,var(--foreground) 9%,transparent);
  --as-text-coral:color-mix(in oklab,var(--as-coral) 55%,var(--foreground));
  --as-shadow:0 1px 2px rgb(12 34 28/.05),0 34px 70px -30px rgb(12 34 28/.42);
  font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased;color-scheme:light;
}
.as-root.dark{
  --as-coral-tile:color-mix(in oklab,var(--as-coral) 58%,#000);--as-on-coral:#effff8;--as-coral-ink:color-mix(in oklab,var(--as-coral) 28%,#fff);
  --as-deep:color-mix(in oklab,var(--as-navy) 80%,#fff 8%);--as-text-coral:color-mix(in oklab,var(--as-coral) 60%,#fff);
  --as-panel:color-mix(in oklab,var(--card) 92%,#14261f);--as-shadow:0 1px 2px rgb(0 0 0/.4),0 34px 70px -28px rgb(0 0 0/.85);color-scheme:dark;
}
:where(.dark) .as-root:not(.dark){--background:#fff;--foreground:#0a0a0a;--card:#fff;--card-foreground:#0a0a0a;--muted:#f5f5f5;--muted-foreground:#6b6b6b;--border:#e5e5e5;--primary:#171717;--primary-foreground:#fafafa}
.as-root :focus-visible{outline:2px solid var(--foreground);outline-offset:2px}
.as-coral :focus-visible,.as-navy :focus-visible{outline-color:currentColor}
.as-hc{display:block;aspect-ratio:1;border-radius:4px;background:var(--as-cell);transition:background-color .5s,box-shadow .2s}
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
    const c = animate(from, value, { duration: 1.1, ease: EASE, onUpdate: (v) => (el.textContent = String(Math.round(v))) });
    return () => c.stop();
  }, [value]);
  return <span ref={ref} className={className}>0</span>;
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

export default function ArdeoStudyStreak({
  days: daysIn,
  dailyMinimum = 20,
  weeklyGoal = 6,
  lessonMinutes = 25,
  weeks = 26,
  coral = "#1fae86",
  navy = "#0e1f24",
  theme = "light",
  onLog,
  onGoalChange,
  className = "",
}: ArdeoStudyStreakProps) {
  const uid = useId();
  const [days, setDays] = useState<StudyDay[]>(daysIn);
  const [goal, setGoal] = useState(weeklyGoal);
  const [edit, setEdit] = useState(false);
  const [cursor, setCursor] = useState<number | null>(null);
  const [say, setSay] = useState("");
  const editBtn = useRef<HTMLButtonElement>(null);
  const [heatRef, heatW] = useWidth<HTMLDivElement>();

  /* streak: counted back from today; an empty today doesn't break it yet */
  const hit = (d?: StudyDay) => !!d && d.minutes >= dailyMinimum;
  const todayDay = days[days.length - 1];
  let streak = 0;
  for (let i = days.length - (hit(todayDay) ? 1 : 2); i >= 0 && hit(days[i]); i--) streak++;
  let best = 0, run = 0;
  for (const d of days) {
    run = hit(d) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  const week = days.slice(-7);
  const weekMin = week.reduce((a, d) => a + d.minutes, 0);
  const pct = Math.min(1, weekMin / 60 / goal);
  const barMax = Math.max(dailyMinimum * 3, 60, ...week.map((d) => d.minutes));

  /* heatmap: whole weeks, Monday first, ending with today's week; fewer weeks when the card is narrow */
  const fit = heatW ? Math.max(8, Math.floor((heatW - ROW_W + GAP) / (CELL + GAP))) : weeks;
  const weeksShown = Math.min(weeks, fit);
  const lead = todayDay ? (parse(todayDay.date).getDay() + 6) % 7 : 0;
  const cellsN = Math.min(days.length, (weeksShown - 1) * 7 + lead + 1);
  const shown = days.slice(-cellsN);
  const blanks = shown[0] ? (parse(shown[0].date).getDay() + 6) % 7 : 0;
  const cells: (StudyDay | null)[] = [...Array.from({ length: blanks }, () => null), ...shown];
  const cols = Math.ceil(cells.length / 7);
  const safeCursor = cursor !== null && cursor < cells.length ? cursor : null;
  const cur = safeCursor !== null ? cells[safeCursor] : null;
  const totalMin = shown.reduce((a, d) => a + d.minutes, 0);
  const active = shown.filter((d) => d.minutes > 0).length;

  /* a month label over the first column that starts in that month */
  const monthCols: { col: number; text: string }[] = [];
  for (let c = 0; c < cols; c++) {
    const firstDay = cells.slice(c * 7, c * 7 + 7).find((d): d is StudyDay => !!d);
    if (!firstDay) continue;
    const t = parse(firstDay.date);
    const prev = monthCols[monthCols.length - 1];
    if (c === 0 ? t.getDate() <= 21 : t.getDate() <= 7) {
      if (!prev || c - prev.col >= 3) monthCols.push({ col: c, text: MON[t.getMonth()] ?? "" });
    }
  }

  const log = () => {
    if (!todayDay) return;
    const was = hit(todayDay);
    const next = { ...todayDay, minutes: Math.min(600, todayDay.minutes + lessonMinutes) };
    setDays((d) => [...d.slice(0, -1), next]);
    onLog?.(next);
    setSay(`${lessonMinutes} minutes logged. ${!was && next.minutes >= dailyMinimum ? `Streak is ${streak + 1} days.` : `${hm(next.minutes)} today.`}`);
  };
  const changeGoal = (h: number) => {
    setGoal(h);
    onGoalChange?.(h);
  };
  const closeEdit = () => {
    setEdit(false);
    window.requestAnimationFrame(() => editBtn.current?.focus());
  };
  const heatKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, number> = { ArrowRight: 7, ArrowLeft: -7, ArrowDown: 1, ArrowUp: -1 };
    const d = moves[e.key];
    if (e.key === "Escape") return setCursor(null);
    if (d === undefined) return;
    e.preventDefault();
    const start = safeCursor ?? cells.length - 1;
    let j = start + d;
    if (j < 0 || j >= cells.length || !cells[j]) j = start;
    setCursor(j);
  };

  /* tooltip position over the hovered cell, kept inside the grid */
  const tipCol = safeCursor !== null ? Math.floor(safeCursor / 7) : 0;
  const tipRow = safeCursor !== null ? safeCursor % 7 : 0;
  const tipAlign = tipCol < 3 ? "start" : tipCol > cols - 4 ? "end" : "mid";
  const cellPct = 100 / cols;

  const R = 40, SW = 11, C = 2 * Math.PI * R;
  return (
    <MotionConfig reducedMotion="user">
      <section
        className={`as-root ${theme === "dark" ? "dark" : ""} w-full max-w-4xl rounded-[32px] bg-[var(--as-panel)] p-3 text-foreground shadow-[inset_0_0_0_1px_var(--as-line),var(--as-shadow)] sm:p-4 ${className}`}
        style={{ "--as-coral": coral, "--as-navy": navy } as CSSProperties}
        aria-label="Study streak"
      >
        <style>{CSS}</style>
        <span className="sr-only" aria-live="polite">{say}</span>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] sm:gap-4">
          {/* streak */}
          <div className="as-coral flex flex-col rounded-[24px] bg-[var(--as-coral-tile)] p-5 text-[var(--as-on-coral)]">
            <div className="flex items-center justify-between gap-3">
              <span className="text-[14px] font-semibold text-[var(--as-coral-ink)]">On a roll</span>
              <span className="inline-flex h-7 items-center gap-1.5 rounded-full bg-[color-mix(in_oklab,var(--as-on-coral)_16%,transparent)] px-2.5 text-[12.5px] font-semibold">
                <Trophy size={13} strokeWidth={2} aria-hidden="true" />
                Best {best} days
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
              <div className="flex items-end gap-3">
                <Num value={streak} className="text-[72px] font-medium leading-[0.9] tracking-[-0.045em] sm:text-[80px]" />
                <div className="pb-1">
                  <Flame size={22} fill="currentColor" strokeWidth={1.2} aria-hidden="true" />
                  <span className="mt-1 block text-[15px] font-semibold leading-tight text-[var(--as-coral-ink)]">day streak</span>
                </div>
              </div>
              <button type="button" onClick={log} className="mb-1 inline-flex h-11 items-center justify-center gap-2 rounded-full bg-[var(--as-deep)] px-5 text-[14.5px] font-semibold text-[var(--as-on-deep)] shadow-[0_10px_20px_-12px_rgb(0_0_0/.6)] transition-transform duration-300 hover:-translate-y-px active:translate-y-0">
                <Plus size={16} strokeWidth={2.2} aria-hidden="true" />
                Log {lessonMinutes} min
              </button>
            </div>

            {/* this week */}
            <div className="mt-auto pt-5">
              <div className="flex items-baseline justify-between text-[12.5px] font-semibold text-[var(--as-coral-ink)]">
                <span>This week · {hm(weekMin)}</span>
                <span>{hit(todayDay) ? "Today counted" : `${dailyMinimum} min keeps it going`}</span>
              </div>
              <div className="relative mt-2" role="list" aria-label={`This week; a day counts from ${dailyMinimum} minutes`}>
                <i
                  className="pointer-events-none absolute inset-x-0 z-[1] block border-t border-dashed border-[color-mix(in_oklab,var(--as-on-coral)_55%,transparent)]"
                  style={{ bottom: `calc(22px + ${(dailyMinimum / barMax) * 64}px)` }}
                  aria-hidden="true"
                />
                <div className="grid grid-cols-7 gap-1.5 sm:gap-2">
                  {week.map((d, i) => {
                    const isToday = i === week.length - 1, met = hit(d);
                    const h = Math.max(7, Math.min(100, (d.minutes / barMax) * 100));
                    return (
                      <div key={d.date} role="listitem" className="flex flex-col items-center gap-1.5" aria-label={`${label(d.date)}: ${d.minutes} minutes${met ? ", counted" : ""}`}>
                        <span className={`relative block h-[64px] w-full overflow-hidden rounded-[10px] bg-[color-mix(in_oklab,var(--as-on-coral)_12%,transparent)] ${isToday ? "shadow-[inset_0_0_0_1.5px_var(--as-on-coral)]" : ""}`}>
                          <motion.i
                            className={`absolute inset-x-0 bottom-0 block origin-bottom rounded-[10px] ${met ? "bg-[var(--as-on-coral)]" : "bg-[color-mix(in_oklab,var(--as-on-coral)_42%,transparent)]"} ${isToday && !met ? "as-now" : ""}`}
                            style={{ height: `${h}%` }}
                            initial={{ scaleY: 0 }}
                            animate={{ scaleY: 1 }}
                            transition={{ duration: 0.7, ease: EASE, delay: 0.1 + i * 0.05 }}
                          />
                        </span>
                        <small className={`h-4 text-[12px] font-bold leading-4 ${isToday ? "" : "text-[var(--as-coral-ink)]"}`}>{isToday ? "Today" : DOW[parse(d.date).getDay()]?.slice(0, 2)}</small>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* weekly goal */}
          <div className="as-navy flex flex-col sm:min-h-[240px] rounded-[24px] bg-[var(--as-deep)] p-5 text-[var(--as-on-deep)]" onKeyDown={(e) => e.key === "Escape" && edit && closeEdit()}>
            <div className="flex items-center justify-between">
              <h2 id={`${uid}-goal`} className="text-[14px] font-semibold text-[var(--as-on-deep-muted)]">Weekly goal</h2>
              <button ref={editBtn} type="button" aria-label={edit ? "Close the goal editor" : "Change the weekly goal"} aria-expanded={edit} onClick={() => (edit ? closeEdit() : setEdit(true))} className="grid h-9 w-9 place-items-center rounded-full shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--as-on-deep)_25%,transparent)] transition-colors hover:bg-white/10">
                {edit ? <X size={15} aria-hidden="true" /> : <Pencil size={15} aria-hidden="true" />}
              </button>
            </div>
            <AnimatePresence mode="wait" initial={false}>
              {edit ? (
                <motion.div key="edit" className="mt-auto" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.3, ease: EASE }}>
                  <p className="text-[14px] font-semibold text-[var(--as-on-deep-muted)]">Hours a week</p>
                  <div className="mt-3 flex items-center gap-4">
                    <button type="button" aria-label="One hour less" disabled={goal <= 1} onClick={() => changeGoal(goal - 1)} className="grid h-12 w-12 place-items-center rounded-full bg-white/10 transition-opacity disabled:opacity-40">
                      <Minus size={17} aria-hidden="true" />
                    </button>
                    <output aria-live="polite" className="min-w-[2.2ch] text-center text-[52px] font-medium leading-none tracking-[-0.03em]">{goal}</output>
                    <button type="button" aria-label="One hour more" disabled={goal >= 40} onClick={() => changeGoal(goal + 1)} className="grid h-12 w-12 place-items-center rounded-full bg-white/10 transition-opacity disabled:opacity-40">
                      <Plus size={17} aria-hidden="true" />
                    </button>
                  </div>
                  <button type="button" onClick={closeEdit} className="mt-5 inline-flex h-10 items-center gap-1.5 rounded-full bg-[var(--as-on-deep)] px-4 text-[14px] font-semibold text-[var(--as-deep)]">
                    <Check size={15} aria-hidden="true" /> Done
                  </button>
                </motion.div>
              ) : (
                <motion.div key="view" className="mt-auto flex flex-col" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.3, ease: EASE }}>
                  <div className="flex items-center gap-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-0.5">
                        <Num value={Math.round(pct * 100)} className="text-[56px] font-medium leading-none tracking-[-0.04em]" />
                        <span className="text-[18px] font-semibold text-[var(--as-on-deep-muted)]">%</span>
                      </div>
                      <small className="mt-2 block text-[13.5px] font-semibold text-[var(--as-on-deep-muted)]">{(weekMin / 60).toFixed(1)} of {goal} hrs, last 7 days</small>
                    </div>
                    <div className="relative w-[108px] flex-none" role="meter" aria-labelledby={`${uid}-goal`} aria-valuenow={Math.round(pct * 100)} aria-valuemin={0} aria-valuemax={100}>
                      <svg viewBox="0 0 100 100" className="block h-auto w-full -rotate-90" aria-hidden="true">
                        <circle cx="50" cy="50" r={R} fill="none" strokeWidth={SW} stroke="color-mix(in oklab,var(--as-on-deep) 13%,transparent)" />
                        <motion.circle cx="50" cy="50" r={R} fill="none" strokeWidth={SW} stroke="var(--as-coral)" strokeLinecap="round" strokeDasharray={C} initial={{ strokeDashoffset: C }} animate={{ strokeDashoffset: C * (1 - pct) }} transition={{ duration: 1.1, ease: EASE, delay: 0.2 }} />
                      </svg>
                      <span className="absolute inset-0 grid place-items-center text-[var(--as-coral)]"><Sparkles size={24} aria-hidden="true" /></span>
                    </div>
                  </div>
                  <div className="mt-5 grid grid-cols-2 gap-2 border-t border-[color-mix(in_oklab,var(--as-on-deep)_14%,transparent)] pt-4 text-[13px] font-semibold">
                    <span className="flex flex-col gap-0.5">
                      <span className="text-[var(--as-on-deep-muted)]">To go</span>
                      <span className="flex items-center gap-2 text-[15px]">
                        <i className="h-2 w-2 rounded-full bg-[var(--as-coral)]" />
                        {pct >= 1 ? "Goal met" : `${(goal - weekMin / 60).toFixed(1)} hrs`}
                      </span>
                    </span>
                    <span className="flex flex-col gap-0.5">
                      <span className="text-[var(--as-on-deep-muted)]">Daily pace</span>
                      <span className="text-[15px]">{hm(Math.ceil(Math.max(0, goal * 60 - weekMin) / 7))} a day</span>
                    </span>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        {/* heatmap */}
        <div className="mt-3 rounded-[24px] bg-card p-4 shadow-[inset_0_0_0_1px_var(--as-line)] sm:mt-4 sm:px-6 sm:py-5">
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
            <div>
              <h3 className="text-[16px] font-semibold tracking-[-0.01em]">Last {weeksShown} weeks</h3>
              <p className="mt-0.5 text-[13px] font-medium text-muted-foreground">Every day you studied</p>
            </div>
            <dl className="flex gap-5 text-[13px] sm:gap-7">
              {[
                ["Studied", hm(totalMin)],
                ["Active days", String(active)],
                ["Per active day", hm(Math.round(totalMin / Math.max(1, active)))],
              ].map(([k, v]) => (
                <div key={k} className="flex flex-col">
                  <dt className="font-medium text-muted-foreground">{k}</dt>
                  <dd className="text-[16px] font-semibold tracking-[-0.01em]">{v}</dd>
                </div>
              ))}
            </dl>
          </div>

          <div ref={heatRef} className="mt-4">
            {/* month labels */}
            <div className="relative h-5 text-[12px] font-semibold text-muted-foreground" style={{ marginLeft: ROW_W }} aria-hidden="true">
              {monthCols.map((m) => (
                <span key={`${m.col}-${m.text}`} className="absolute top-0" style={{ left: `${m.col * cellPct}%` }}>{m.text}</span>
              ))}
            </div>
            <div className="flex">
              <div className="grid flex-none text-[11.5px] font-semibold text-muted-foreground" style={{ width: ROW_W, gridTemplateRows: "repeat(7, minmax(0, 1fr))", rowGap: GAP }} aria-hidden="true">
                {ROW_LABEL.map((r, i) => <span key={i} className="flex items-center leading-none">{r}</span>)}
              </div>
              <div className="relative min-w-0 flex-1">
                <div
                  className="grid rounded-md"
                  style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridAutoFlow: "column", gridTemplateRows: "repeat(7, auto)", gap: GAP }}
                  role="group"
                  aria-label="Study minutes per day; arrow keys move between days"
                  aria-describedby={`${uid}-tip`}
                  tabIndex={0}
                  onKeyDown={heatKey}
                  onFocus={() => safeCursor === null && setCursor(cells.length - 1)}
                  onBlur={() => setCursor(null)}
                  onPointerLeave={() => setCursor(null)}
                >
                  {cells.map((d, i) =>
                    d ? (
                      <motion.i
                        key={d.date}
                        className={`as-hc l${level(d.minutes)} ${i === cells.length - 1 ? "now" : ""} ${safeCursor === i ? "on" : ""}`}
                        onPointerEnter={() => setCursor(i)}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        transition={{ duration: 0.4, delay: 0.1 + Math.floor(i / 7) * 0.02 }}
                      />
                    ) : (
                      <i key={`b${i}`} className="block aspect-square" />
                    ),
                  )}
                </div>
                <AnimatePresence>
                  {cur && (
                    <motion.div
                      key="tip"
                      className="pointer-events-none absolute z-10"
                      style={{
                        left: `${(tipCol + 0.5) * cellPct}%`,
                        top: `${(tipRow / 7) * 100}%`,
                      }}
                      initial={{ opacity: 0, y: 4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.18, ease: EASE }}
                    >
                      <div
                        className={`absolute bottom-[6px] whitespace-nowrap rounded-xl bg-foreground px-3 py-2 text-background shadow-[0_12px_30px_-12px_rgb(0_0_0/.5)] ${tipAlign === "start" ? "-left-4" : tipAlign === "end" ? "-right-4" : "left-0 -translate-x-1/2"}`}
                      >
                        <span className="block text-[12px] font-medium opacity-75">{label(cur.date)}</span>
                        <span className="mt-0.5 flex items-center gap-1.5 text-[14px] font-semibold">
                          <i className={`as-hc l${level(cur.minutes)} w-2.5 rounded-[3px]`} />
                          {cur.minutes ? hm(cur.minutes) : "Rest day"}
                          {hit(cur) && <Check size={13} strokeWidth={2.6} className="opacity-75" aria-label="counted" />}
                        </span>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-[12.5px] font-semibold text-muted-foreground">
            <p id={`${uid}-tip`} aria-live="polite">
              {cur ? `${label(cur.date)}: ${cur.minutes ? hm(cur.minutes) : "rest day"}` : "Hover a day, or focus and use the arrow keys"}
            </p>
            <div className="flex items-center gap-1.5" aria-hidden="true">
              <span className="mr-1">Less</span>
              {[0, 1, 2, 3, 4].map((l) => <i key={l} className={`as-hc l${l} w-3.5`} />)}
              <span className="ml-1">More</span>
            </div>
          </div>
        </div>
      </section>
    </MotionConfig>
  );
}
