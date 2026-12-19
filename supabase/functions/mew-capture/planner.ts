import type { MewPlannedBlock } from "./schema.ts";

export type PlannerTaskInput = {
  title: string;
  alias?: string | null;
  date?: string | null;
};

export type PlannerPrayerTimes = {
  fajr: string;
  sunrise?: string;
  dhuhr: string;
  asr: string;
  maghrib: string;
  isha: string;
};

export type PlannerBusyInterval = {
  start: number;
  end: number;
};

export type BuildDayPlanInput = {
  tasks: PlannerTaskInput[];
  date: string;
  currentTimeHHMM?: string | null;
  queryText?: string | null;
  prayerTimes?: PlannerPrayerTimes | null;
  busyIntervals?: PlannerBusyInterval[];
};

const PLANNING_REQUEST_RE =
  /\b(plan\s+(?:out\s+)?my\s+(?:day|afternoon|morning|evening|tomorrow|schedule)|(?:add|make|create|set\s+up|build)\s+(?:the\s+|my\s+)?(?:focus|focal|time)\s*blocks?|time[- ]?block\s+(?:my\s+)?(?:day|afternoon|morning|evening|tasks)|schedule\s+(?:all\s+)?my\s+(?:open\s+)?tasks)\b/i;

const CLAIMED_PLAN_REPLY_RE =
  /\b(mapped out your day|set up your (?:daytime )?focus blocks|scheduled your (?:day|tasks|focus blocks)|built your day plan|laid out your day)\b/i;

export function isDayPlanningQuery(text?: string | null): boolean {
  return Boolean(text && PLANNING_REQUEST_RE.test(text));
}

export function replyClaimsDayPlan(reply?: string | null): boolean {
  return Boolean(reply && CLAIMED_PLAN_REPLY_RE.test(reply));
}

function toMinutes(hhmm: string | undefined | null): number | null {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const [h, m] = hhmm.split(":").map(Number);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function toHHMM(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function roundUpTo5(min: number): number {
  return Math.ceil(min / 5) * 5;
}

function parseExplicitStartMinutes(queryText?: string | null, prayerTimes?: PlannerPrayerTimes | null): number | null {
  if (!queryText) return null;
  const lower = queryText.toLowerCase();
  if (/\b(after\s+fajr|post[- ]?fajr)\b/.test(lower) && prayerTimes?.fajr) {
    const f = toMinutes(prayerTimes.fajr);
    if (f !== null) return roundUpTo5(f + 25);
  }
  const m = lower.match(/\b(?:wake(?: up)?|start(?:ing)?|from)\s+(?:at\s+|around\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (m) {
    let h = Number(m[1]);
    const min = Number(m[2] ?? 0);
    const period = m[3].toLowerCase();
    if (h >= 1 && h <= 12 && min >= 0 && min <= 59) {
      h = (h % 12) + (period === "pm" ? 12 : 0);
      return h * 60 + min;
    }
  }
  if (/\bplan\s+(?:out\s+)?my\s+afternoon\b/.test(lower)) return 13 * 60;
  if (/\bplan\s+(?:out\s+)?my\s+evening\b/.test(lower)) return 17 * 60;
  return null;
}

function stripTimeAndTag(title: string): string {
  return title
    .replace(/\s*@\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*[-–—]\s*@?\d{1,2}(?::\d{2})?\s*(?:am|pm)|\s+\d+\s*[mh])?\s*$/i, "")
    .replace(/\s+#[^\s#]+$/, "")
    .trim();
}

function isTahajjudTask(title: string): boolean {
  return /\b(tahaj+ud|thaj+ud|qiyam)\b/i.test(title);
}

function isWalkingOrGymTask(title: string, alias?: string | null): boolean {
  return (
    (alias ?? "").toLowerCase() === "gym" ||
    /\b(walk(?:ing)?|steps|gym|workout|run(?:ning)?|lift|cardio|exercise)\b/i.test(title)
  );
}

function isQuickTask(title: string): boolean {
  return /\b(email|reach out|message|dm|call|update|follow up|reply|check|submit|send)\b/i.test(title) &&
    !/\b(\d{2,}\s*(?:jobs|roles|applications))\b/i.test(title);
}

function estimateTaskDuration(title: string, alias?: string | null): number {
  const lower = title.toLowerCase();
  if (isTahajjudTask(lower)) return 30;
  if (isWalkingOrGymTask(lower, alias)) return 50;
  if (/\b(20|15|10)\s*(?:jobs|roles|applications)\b/.test(lower)) return 90;
  if (/\b(apply\s+to\s+universit|roadmap|study|deep\s*work|project|build)\b/.test(lower)) return 65;
  if (/\b(leetcode|dsa|algorithm|revise|revising|coding|practice)\b/.test(lower)) return 60;
  if (/\b(\d+\s*outreach|outreach\s+emails)\b/.test(lower)) return 45;
  if (isQuickTask(lower)) return 25;
  if (/\b(apply|application)\b/.test(lower)) return 40;
  return 45;
}

function taskPriorityRank(title: string, alias?: string | null): number {
  const lower = title.toLowerCase();
  const cat = (alias ?? "").toLowerCase();
  if (isTahajjudTask(lower)) return 0;
  if (cat === "deen" || /\b(quran|zikr|dhikr|dua)\b/.test(lower)) return 1;
  if (/\b(20|15|10)\s*(?:jobs|roles)\b/.test(lower)) return 2;
  if (cat === "career" || /\b(apply|outreach|reach out|email|university|application|founder)\b/.test(lower)) return 3;
  if (isWalkingOrGymTask(lower, alias)) return 5;
  return 4; // growth / study / leetcode
}

function mergeBusyIntervals(intervals: PlannerBusyInterval[]): PlannerBusyInterval[] {
  const valid = intervals
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .sort((a, b) => a.start - b.start);
  const merged: PlannerBusyInterval[] = [];
  for (const iv of valid) {
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end) {
      last.end = Math.max(last.end, iv.end);
    } else {
      merged.push({ start: iv.start, end: iv.end });
    }
  }
  return merged;
}

function prayerBusyWindows(prayerTimes?: PlannerPrayerTimes | null): PlannerBusyInterval[] {
  if (!prayerTimes) return [];
  const windows: PlannerBusyInterval[] = [];
  const fajr = toMinutes(prayerTimes.fajr);
  const dhuhr = toMinutes(prayerTimes.dhuhr);
  const asr = toMinutes(prayerTimes.asr);
  const maghrib = toMinutes(prayerTimes.maghrib);
  const isha = toMinutes(prayerTimes.isha);
  if (fajr !== null) windows.push({ start: fajr, end: fajr + 20 });
  // Protect Dhuhr + brief lunch/midday reset (45 min total)
  if (dhuhr !== null) windows.push({ start: dhuhr, end: dhuhr + 45 });
  if (asr !== null) windows.push({ start: asr, end: asr + 20 });
  if (maghrib !== null) windows.push({ start: maghrib, end: maghrib + 25 });
  if (isha !== null) windows.push({ start: isha, end: isha + 20 });
  return windows;
}

/**
 * Checks whether any block in a Gemini-proposed plan crosses a protected prayer window.
 */
export function planCrossesPrayerWindow(
  blocks: MewPlannedBlock[],
  prayerTimes?: PlannerPrayerTimes | null,
): boolean {
  if (!prayerTimes || blocks.length === 0) return false;
  const prayerPoints = [
    toMinutes(prayerTimes.fajr),
    toMinutes(prayerTimes.dhuhr),
    toMinutes(prayerTimes.asr),
    toMinutes(prayerTimes.maghrib),
    toMinutes(prayerTimes.isha),
  ].filter((m): m is number => m !== null);

  for (const b of blocks) {
    const s = toMinutes(b.start);
    const e = toMinutes(b.end);
    if (s === null || e === null || e <= s) continue;
    for (const p of prayerPoints) {
      // Overlap with [p, p + 15)
      if (s < p + 15 && p < e) return true;
    }
  }
  return false;
}

/**
 * Deterministic, salah-aware day time-blocker:
 * - Places pre-Fajr Tahajjud cleanly before Fajr (never at 9 AM!).
 * - Respects every prayer window (Fajr, Dhuhr+lunch, Asr, Maghrib, Isha) + existing busy blocks.
 * - Schedules EVERY open task sequentially (up to 16) with realistic durations & buffers.
 * - Sets exact verbatim `taskQuery` on every block so paper tasks & Calendar stay 100% linked.
 */
export function buildSalahAwareDayPlan(input: BuildDayPlanInput): {
  date: string;
  blocks: MewPlannedBlock[];
  unplaced: string[];
} {
  const uniqueTasks: PlannerTaskInput[] = [];
  const seen = new Set<string>();
  for (const t of input.tasks) {
    const clean = stripTimeAndTag(t.title);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueTasks.push({ ...t, title: clean });
    if (uniqueTasks.length >= 16) break;
  }

  if (uniqueTasks.length === 0) {
    return { date: input.date, blocks: [], unplaced: [] };
  }

  const busy = mergeBusyIntervals([
    ...(input.busyIntervals ?? []),
    ...prayerBusyWindows(input.prayerTimes),
  ]);

  const nowMin = toMinutes(input.currentTimeHHMM);
  const explicitStart = parseExplicitStartMinutes(input.queryText, input.prayerTimes);
  // Late night (00:00-05:30 or >=22:00): plan the upcoming daytime starting at 09:00 unless user gave a start time
  const defaultStart =
    explicitStart !== null
      ? explicitStart
      : nowMin !== null && nowMin >= 6 * 60 && nowMin < 20 * 60
        ? roundUpTo5(Math.max(nowMin + 10, 7 * 60))
        : 9 * 60;

  const blocks: MewPlannedBlock[] = [];
  const unplaced: string[] = [];
  const placedIndices = new Set<number>();

  // 1. Place Tahajjud / pre-Fajr tasks cleanly BEFORE Fajr (when planning upcoming day or before Fajr!)
  const fajrMin = toMinutes(input.prayerTimes?.fajr);
  const canSchedulePreFajr = nowMin === null || nowMin < 5 * 60 + 15 || nowMin >= 21 * 60;
  if (canSchedulePreFajr) {
    for (let i = 0; i < uniqueTasks.length; i++) {
      const t = uniqueTasks[i];
      if (!isTahajjudTask(t.title)) continue;
      const dur = 30;
      const endMin = fajrMin !== null ? Math.max(4 * 60 + 30, fajrMin - 5) : 5 * 60 + 35;
      const startMin = Math.max(4 * 60, endMin - dur);
      blocks.push({
        title: t.title,
        taskQuery: t.title,
        start: toHHMM(startMin),
        end: toHHMM(endMin),
      });
      busy.push({ start: startMin, end: endMin + 5 });
      placedIndices.add(i);
    }
  }

  // Sort remaining tasks smartly: Deen (if non-tahajjud) -> big Career deep work -> quick Career -> Growth -> Gym
  const remaining = uniqueTasks
    .map((task, index) => ({ task, index, rank: taskPriorityRank(task.title, task.alias) }))
    .filter((item) => !placedIndices.has(item.index))
    .sort((a, b) => a.rank - b.rank || a.index - b.index);

  // If no prayer times provided, still protect a clean 40-min lunch break (12:30-13:10) when starting before noon
  if (!input.prayerTimes && defaultStart < 12 * 60) {
    busy.push({ start: 12 * 60 + 30, end: 13 * 60 + 10 });
  }

  const mergedBusy = mergeBusyIntervals(busy);
  const dayEndLimit = 22 * 60 + 30; // Finish cleanly by 10:30 PM

  const placeIntoNextSlot = (
    cursorStart: number,
    duration: number,
    bufferMin: number,
    occupied: PlannerBusyInterval[],
  ): { start: number; end: number; nextCursor: number } | null => {
    let cursor = roundUpTo5(cursorStart);
    while (cursor + duration <= dayEndLimit) {
      const end = cursor + duration;
      const conflict = occupied.find((b) => b.start < end && cursor < b.end);
      if (!conflict) {
        return { start: cursor, end, nextCursor: roundUpTo5(end + bufferMin) };
      }
      cursor = roundUpTo5(conflict.end + 5);
    }
    return null;
  };

  // Adaptive buffer: if total estimated work + 15m buffers exceeds available waking window, tighten quick-task gap to 10m
  const totalEstWork = remaining.reduce((acc, item) => acc + estimateTaskDuration(item.task.title, item.task.alias), 0);
  const availableSpan = Math.max(120, dayEndLimit - defaultStart - 120);
  const tightDay = totalEstWork + remaining.length * 15 > availableSpan;

  let cursor = defaultStart;
  const occupied = [...mergedBusy];

  for (const { task } of remaining) {
    const baseDur = estimateTaskDuration(task.title, task.alias);
    const dur = tightDay && baseDur > 45 ? Math.max(40, baseDur - 15) : baseDur;
    const buffer = tightDay && isQuickTask(task.title) ? 5 : tightDay ? 10 : 15;
    let slot = placeIntoNextSlot(cursor, dur, buffer, occupied);
    // If full duration didn't fit before a prayer or day end, try compact 25m starter block
    if (!slot && dur > 30) {
      slot = placeIntoNextSlot(cursor, 25, 5, occupied);
    }
    if (slot) {
      blocks.push({
        title: task.title,
        taskQuery: task.title,
        start: toHHMM(slot.start),
        end: toHHMM(slot.end),
      });
      occupied.push({ start: slot.start, end: slot.end });
      occupied.sort((a, b) => a.start - b.start);
      cursor = slot.nextCursor;
    } else {
      unplaced.push(task.title);
    }
  }

  blocks.sort((a, b) => (toMinutes(a.start) ?? 0) - (toMinutes(b.start) ?? 0));
  return { date: input.date, blocks, unplaced };
}
