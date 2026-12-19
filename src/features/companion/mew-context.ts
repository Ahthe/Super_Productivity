import type { Candidate } from "./coach/resolve";
import { getDefaultStore } from "jotai";
import {
  activeDocumentIndexAtom,
  type Document,
  documentsAtom,
  trashedDocumentsAtom,
} from "../../utils/atoms/multi-document";
import { timeRange } from "../calendar/schedule";
import { stamped } from "../calendar/local-time";
import { storage as openCalendarDB } from "../calendar/storage";
import type { Block } from "../calendar/timeline";
import { buildMewFitnessSnapshot, fitnessAtom } from "../fitness/model";
import { getAmbienceController, soundLabel } from "../focus/ambience-engine";
import { computeElapsedMs, computeRemainingMs, getFocusController } from "../focus/timer-engine";
import type { AmbienceSoundId } from "../focus/types";
import { historicalActivityAtom } from "../goals/historical-activity";
import { goalsAtom, progress, tags } from "../goals/model";
import { parseTasks } from "../goals/parse";
import { targetFor } from "../goals/targets";
import { reconcile } from "../goals/tasks";
import { registry } from "../modules/registry";
import { dateKey, pageCommands, pageTitle } from "../pages/navigation";
import { notifyLocalSyncChange } from "../sync/events";
import { groupMemoriesByBucket, type MemoryBucket, type MewMemoryItem } from "./memory-utils";
import { choices } from "./coach/resolve";
import {
  computeDailyPrayerTimes,
  formatPrayerClock12h,
  nextUpcomingPrayer,
  prayerPrefsAtom,
} from "./prayer-times";
import type { retrieve } from "./retrieve";
import { insertStructuredTasks, pruneEmptyCreatedHeaders, splitTaskLineAlias } from "./task-format";

export type MewIntent = "navigation" | "capture" | "complete" | "notes" | "coaching";

export type Proposal = {
  title: string;
  alias?: string | null;
  date: string | null;
  start: string | null;
  end: string | null;
};

export type MewViewTarget =
  | "calendar"
  | "dashboard"
  | "goals"
  | "fitness"
  | "unfinished"
  | "today"
  | "focus"
  | "deepwork";

export type MewAmbienceSound = AmbienceSoundId | "off";
export type MewFocusCommand = "pause" | "resume" | "finish" | "cancel";

export type MewPlannedBlock = {
  title: string;
  start: string;
  end: string;
  taskQuery?: string | null;
};

export type MewAgentAction =
  | { type: "complete_task"; query: string }
  | { type: "open_view"; target: MewViewTarget }
  | { type: "create_calendar_block"; title: string; date?: string | null; start: string; end: string }
  | { type: "reschedule_task"; query: string; date?: string | null; start?: string | null; end?: string | null }
  | { type: "rollover_tasks"; category?: string | null; fromDate?: string | null; toDate: string }
  | { type: "reschedule_calendar_block"; query: string; date?: string | null; start: string; end?: string | null }
  | { type: "plan_day_blocks"; date?: string | null; blocks: MewPlannedBlock[] }
  | {
      type: "save_reflection";
      date?: string | null;
      wins?: string[];
      lesson?: string | null;
      tomorrowIntention?: string | null;
      text?: string | null;
    }
  | { type: "log_calories"; calories: number; label?: string; proteinG?: number; date?: string | null }
  | {
      type: "log_workout";
      exercise: string;
      weightLbs: number;
      sets?: number;
      reps?: number;
      date?: string | null;
    }
  | { type: "log_bodyweight"; weightLbs: number; date?: string | null }
  | { type: "start_focus"; minutes: number; label?: string; deepWork?: boolean }
  | { type: "control_focus"; command: MewFocusCommand }
  | { type: "set_ambience"; sound: MewAmbienceSound }
  | { type: "create_page"; title: string }
  | { type: "log_goal"; goal: string; amount: number; date?: string | null };

export type Answer = {
  transcript: string;
  reply?: string;
  memory?: string;
  memoryBucket?: MemoryBucket;
  forgetMemory?: string;
  tasks: Proposal[];
  actions?: MewAgentAction[];
  endConversation?: boolean;
  clarification: string | null;
  speechAudioBase64?: string;
  speechMimeType?: string;
  speechProvider?: "fish-audio" | "gemini-tts";
};

const NAV_VIEWS: readonly MewViewTarget[] = [
  "calendar",
  "dashboard",
  "goals",
  "fitness",
  "unfinished",
  "today",
  "focus",
  "deepwork",
];

/**
 * Zero-latency (<0.1ms) client-side intent classifier for single-turn progressive disclosure.
 * When audio has no live interim captions (`queryText` empty), safely falls back to `"coaching"`.
 */
export function classifyMewIntent(queryText?: string | null, hasSources = false): MewIntent {
  const cleaned = (queryText ?? "").trim().toLowerCase();
  if (!cleaned) return hasSources ? "notes" : "coaching";

  if (
    hasSources &&
    /\b(note|notes|page|pages|wrote|written|find|search|mention|said about|excerpt|remember writing|look up)\b/.test(
      cleaned,
    )
  ) {
    return "notes";
  }

  if (
    /^(?:please\s+|can you\s+|hey mew\s+|mew\s+)?(?:open|show|go to|switch to|take me to|launch|start)\s+(?:my\s+|the\s+)?(?:calendar|dashboard|goals?|gym(?:\s+and\s+calories)?|fitness|calories?(?:\s+tracker)?|unfinished(?:\s+tasks?)?|today(?:'s)?(?:\s+page)?|focus(?:\s+timer)?|pomodoro|deep\s*work)\b/.test(
      cleaned,
    ) ||
    /\b(shortcut|cmd\+k|ctrl\+k|how do i use|where is the system menu)\b/.test(cleaned)
  ) {
    return "navigation";
  }

  if (
    /\b(lazy|procrastinat\w*|slack\w*|unmotivated|don'?t feel like|skip(?:ping)?\s+(?:today|tomorrow|days?)|review my day|how did i do|what did i (?:do|finish|complete)|hold me accountable|scold me|pattern|missed|what do you remember|do you remember|plan\s+(?:out\s+)?my\s+(?:day|afternoon|morning|evening|tomorrow|schedule)|schedule\s+(?:all\s+)?my\s+(?:day|open\s+tasks|tasks|tomorrow)|(?:add|make|create|set\s+up|build)\s+(?:the\s+|my\s+)?(?:focus|focal|time)\s*blocks\b|time[- ]?block\s+(?:my\s+)?(?:day|afternoon|morning|evening|tasks)|muhasabah|evening (?:review|closeout|reflection)|wrap up my day|close out my day|what should i|how am i doing|briefing|overwhelmed|stressed|tired|anxious|calories?|kcal|ate|eaten|protein|workout|lifted|bench|squat|deadlift|pounds|lbs|body\s*weight|weighed|gym progress|weight progression)\b/.test(
      cleaned,
    )
  ) {
    return "coaching";
  }

  if (
    /\b(mark|check\s*off|tick\s*off|complete|completed|finished|done with|cross\s*off)\b/.test(cleaned) &&
    !/\b(add|schedule|create|remind me to|put|move|reschedule|push|roll\s*over)\b/.test(cleaned)
  ) {
    return "complete";
  }

  if (
    /\b(add|schedule|reschedule|move|push|shift|roll\s*over|rollover|carry\s+(?:over|forward)|change\s+(?:my\s+)?.{0,30}\bblock|create|put|book|block|remind me|focus block|calendar block|play\s+(?:rain|fire|forest|brown|ambience)|stop\s+(?:rain|fire|ambience|sound)|pause\s+(?:focus|timer)|resume\s+(?:focus|timer)|stop\s+(?:focus|timer)|new page|remember\s+(?:that|i|my|to|this)|keep in mind|don'?t forget|save.*memory|forget\s+(?:that|my|about))\b/.test(
      cleaned,
    )
  ) {
    return "capture";
  }

  if (
    /\b(what did i write|in my notes|search my pages|from my notes|my notes about|find in my pages)\b/.test(cleaned)
  ) {
    return "notes";
  }

  return "coaching";
}

export type MewContextOptions = {
  availability?: import("./coach/capacity").Availability;
  intent?: MewIntent;
  queryText?: string;
  memories?: MewMemoryItem[];
  sources?: ReturnType<typeof retrieve>;
};

export function contextForMew(share: boolean, opts: MewContextOptions = {}) {
  const now = new Date();
  const today = dateKey(now);
  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
  const activeDoc = docs[store.get(activeDocumentIndexAtom)];
  const sources = opts.sources ?? [];
  const memories = opts.memories ?? [];
  const intent = opts.intent ?? classifyMewIntent(opts.queryText, sources.length > 0);
  const queryLower = (opts.queryText ?? "").toLowerCase();
  const wantsAppGuide = /\b(shortcut|command|cmd\+k|ctrl\+k|how do i|where is|system menu)\b/.test(queryLower);

  const hour = now.getHours();
  const dayPhase =
    hour < 5
      ? "late_night"
      : hour < 8
        ? "dawn"
        : hour < 12
          ? "morning"
          : hour < 15
            ? "midday"
            : hour < 18
              ? "afternoon"
              : hour < 22
                ? "evening"
                : "late_night";

  const base = {
    intent,
    time: now.toTimeString().slice(0, 5),
    dayPhase,
    activePage: activeDoc ? pageTitle(activeDoc) : undefined,
    ...(wantsAppGuide
      ? {
          commands: Object.entries(registry).map(([name, v]) => [name, ...v.aliases]),
          system: Object.values(pageCommands),
        }
      : {}),
  };

  // Slice 1: Navigation — minimal view targets, zero task/goal/memory bloat
  if (intent === "navigation") {
    return {
      ...base,
      views: NAV_VIEWS,
    };
  }

  // Slice 2: Notes Q&A — only BM25 page excerpts + project/general/preference memories
  if (intent === "notes") {
    const memory = groupMemoriesByBucket(memories, opts.queryText, ["preferences", "projects", "general"]);
    return {
      ...base,
      sources,
      ...(Object.keys(memory).length ? { memory } : {}),
    };
  }

  if (!share) {
    const memory = groupMemoriesByBucket(memories, opts.queryText);
    return {
      ...base,
      ...(sources.length ? { sources } : {}),
      ...(Object.keys(memory).length ? { memory } : {}),
    };
  }

  const data = store.get(goalsAtom);
  const prayerPrefs = store.get(prayerPrefsAtom);
  const prayerTimes = prayerPrefs.enabled
    ? (() => {
        const t = computeDailyPrayerTimes(prayerPrefs, today);
        return {
          date: today,
          city: prayerPrefs.cityLabel,
          method: prayerPrefs.method,
          protectWindows: prayerPrefs.protectWindows,
          fajr: t.fajr,
          sunrise: t.sunrise,
          dhuhr: t.dhuhr,
          asr: t.asr,
          maghrib: t.maghrib,
          isha: t.isha,
        };
      })()
    : undefined;

  // Slice 3: Task Capture — active date, category/goal aliases, and all saved memories
  if (intent === "capture") {
    const categories = data.categories
      .slice(0, 24)
      .map((c) => ({ name: c.name.slice(0, 40), alias: c.alias.slice(0, 36) }));
    const goalAliases = data.goals
      .filter((g) => !g.archived)
      .slice(0, 24)
      .map((g) => g.alias.slice(0, 36));
    const memory = groupMemoriesByBucket(memories, opts.queryText);
    return {
      ...base,
      ...(opts.availability ? { availability: opts.availability } : {}),
      ...(prayerTimes ? { prayerTimes } : {}),
      activeDate: activeDoc?.dateKey,
      categories,
      goalAliases,
      ...(Object.keys(memory).length ? { memory } : {}),
    };
  }

  const tasks = docs.flatMap((p) =>
    (p.tasks ?? []).map((t) => ({
      date: p.scheduleDates?.[t.id] ?? p.dateKey ?? null,
      checked: t.checked,
      task: t.title.slice(0, 100),
      alias: (
        data.goals.find((g) => g.id === t.goalId) ?? data.categories.find((c) => c.id === t.categoryId)
      )?.alias.slice(0, 36),
    })),
  );
  const open = tasks.filter((t) => !t.checked);
  const todays = open
    .filter((t) => t.date === today)
    .sort((a, b) => (timeRange(a.task)?.start ?? 2000) - (timeRange(b.task)?.start ?? 2000));

  // Slice 4: Task Completion — compact open task titles + memories for tone continuity
  if (intent === "complete") {
    const older = open.filter((t) => t.date && t.date < today);
    const memory = groupMemoriesByBucket(memories, opts.queryText);
    return {
      ...base,
      activeDate: activeDoc?.dateKey,
      openTasks: [...todays.slice(0, 15), ...older.slice(0, 5)].map((t) => t.task),
      ...(Object.keys(memory).length ? { memory } : {}),
    };
  }

  // Slice 5: Coaching / Daily Review / Accountability — full rich workspace snapshot + multi-day pattern detection
  const history = store.get(historicalActivityAtom);
  const categories = data.categories
    .slice(0, 24)
    .map((c) => ({ name: c.name.slice(0, 40), alias: c.alias.slice(0, 36) }));
  const goals = data.goals
    .filter((g) => !g.archived)
    .slice(0, 16)
    .map((g) => {
      const weeklyTarget = targetFor(g, "weekly", today) ?? g.weekly;
      const monthlyTarget = targetFor(g, "monthly", today) ?? g.monthly;
      return {
        name: g.name.slice(0, 40),
        alias: g.alias.slice(0, 36),
        unit: g.unit.slice(0, 24),
        category: data.categories.find((c) => c.id === g.categoryId)?.alias.slice(0, 36),
        weekly: weeklyTarget
          ? ([progress(g, data, docs, "weekly", now, history), weeklyTarget] as [number, number])
          : undefined,
        monthly: monthlyTarget
          ? ([progress(g, data, docs, "monthly", now, history), monthlyTarget] as [number, number])
          : undefined,
      };
    });

  // Collect actual tasks completed today (checked tasks + archived completed map + manual goal logs)
  const todayDoneSet = new Set<string>();
  for (const t of tasks) {
    if (t.checked && t.date === today && t.task.trim()) todayDoneSet.add(t.task.trim());
  }
  for (const p of docs) {
    if (p.dateKey !== today || !p.completed) continue;
    for (const rec of Object.values(p.completed)) {
      if (rec?.title?.trim()) todayDoneSet.add(rec.title.trim().slice(0, 100));
    }
  }
  for (const entry of data.entries) {
    if (entry.date !== today) continue;
    const g = data.goals.find((item) => item.id === entry.goalId);
    if (g) todayDoneSet.add(`${g.name}: ${entry.amount} ${g.unit}`.slice(0, 100));
  }
  const todayDoneTasks = [...todayDoneSet].slice(0, 14);

  // Build recent multi-day review & recurring missed-task accountability patterns
  const normalizeTaskForPattern = (title: string) =>
    title
      .replace(/@\d{1,2}(?::\d{2})?\s*(?:am|pm)?(?:\s*[-–]\s*@?\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?/gi, "")
      .replace(/#\S+/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();

  const pastDatedDocs = docs
    .filter((d) => !d.trashedAt && d.dateKey && d.dateKey < today)
    .sort((a, b) => (b.dateKey ?? "").localeCompare(a.dateKey ?? ""))
    .slice(0, 7);

  const recentDays = pastDatedDocs.slice(0, 3).map((d) => {
    const docTasks = d.tasks ?? [];
    const doneCount = Math.max(docTasks.filter((t) => t.checked).length, Object.keys(d.completed ?? {}).length);
    const missedList = docTasks.filter((t) => !t.checked && t.title.trim()).map((t) => t.title.trim().slice(0, 72));
    return {
      date: d.dateKey as string,
      done: doneCount,
      open: missedList.length,
      ...(missedList.length ? { missed: missedList.slice(0, 4) } : {}),
    };
  });

  // Detect tasks repeatedly left unchecked across multiple dated days (including today's still-open tasks)
  const since = dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6));
  const missedDaySets = new Map<string, { label: string; dates: Set<string> }>();
  for (const d of docs) {
    if (d.trashedAt || !d.dateKey || d.dateKey < since || d.dateKey > today) continue;
    for (const t of d.tasks ?? []) {
      if (t.checked || !t.title.trim()) continue;
      const key = normalizeTaskForPattern(t.title);
      if (key.length < 3) continue;
      const entry = missedDaySets.get(key) ?? { label: t.title.trim().slice(0, 72), dates: new Set<string>() };
      entry.dates.add(d.dateKey);
      missedDaySets.set(key, entry);
    }
  }
  const repeatedMissed = [...missedDaySets.values()]
    .filter((entry) => entry.dates.size >= 2)
    .sort((a, b) => b.dates.size - a.dates.size)
    .slice(0, 5)
    .map((entry) => ({ task: entry.label, daysMissed: entry.dates.size }));

  let consecutiveLowDays = 0;
  for (const day of recentDays) {
    if (day.done === 0 || (day.open > 0 && day.done < day.open)) {
      consecutiveLowDays++;
    } else {
      break;
    }
  }

  const older = open.filter((t) => t.date && t.date < today);
  const overdueTasks = older
    .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))
    .slice(0, 6)
    .map((t) => ({ date: t.date as string, task: t.task }));

  // Lagging weekly goals (past mid-week with < 40% done)
  const dow = now.getDay(); // 0=Sun..6=Sat
  const daysIntoWeek = dow === 0 ? 7 : dow;
  const laggingGoals = goals
    .filter(
      (g) => g.weekly && daysIntoWeek >= 3 && g.weekly[1] > 0 && g.weekly[0] / g.weekly[1] < (daysIntoWeek / 7) * 0.65,
    )
    .slice(0, 4)
    .map((g) => ({ name: g.name, done: g.weekly?.[0] ?? 0, target: g.weekly?.[1] ?? 0, period: "weekly" as const }));

  // Active focus timer snapshot (if running/paused/completed)
  let focusSummary: { status: string; mode: string; elapsedMin: number; remainingMin: number } | undefined;
  try {
    const focusSession = getFocusController().getSnapshot().session;
    if (focusSession) {
      const nowMs = now.getTime();
      focusSummary = {
        status: focusSession.status,
        mode: focusSession.deepWork ? "deepwork" : "pomodoro",
        elapsedMin: Math.round(computeElapsedMs(focusSession, nowMs) / 60000),
        remainingMin: Math.round(computeRemainingMs(focusSession, nowMs) / 60000),
      };
    }
  } catch {
    // Focus controller unavailable in non-browser environment
  }

  const hasPatterns =
    repeatedMissed.length > 0 || consecutiveLowDays >= 2 || overdueTasks.length > 0 || laggingGoals.length > 0;
  const fitness = buildMewFitnessSnapshot(store.get(fitnessAtom), today);
  const memory = groupMemoriesByBucket(memories, opts.queryText);
  const wantsFullSchedule =
    /\b(schedule|calendar|free|busy|slot|time|block|fit|move|reschedule|week|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|plan|capacity|overload)\b/i.test(
      opts.queryText ?? "",
    );
  const compactAvailability = opts.availability
    ? wantsFullSchedule
      ? opts.availability
      : {
          manualCalendarAvailable: opts.availability.manualCalendarAvailable,
          days: opts.availability.days.slice(0, 2),
        }
    : undefined;
  const upcoming = open
    .filter((t) => t.date && t.date > today)
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""))
    .slice(0, 4);
  const activeOpen = activeDoc
    ? (activeDoc.tasks ?? [])
        .filter((t) => !t.checked)
        .map((t) => ({
          date: activeDoc.scheduleDates?.[t.id] ?? activeDoc.dateKey ?? null,
          checked: false,
          task: t.title.slice(0, 100),
          alias: (
            data.goals.find((g) => g.id === t.goalId) ?? data.categories.find((c) => c.id === t.categoryId)
          )?.alias.slice(0, 36),
        }))
    : [];
  const seenSample = new Set<string>();
  const sample: typeof todays = [];
  for (const item of [
    ...activeOpen.slice(0, 15),
    ...todays.slice(0, 12),
    ...older.slice(0, 4),
    ...open.filter((t) => !t.date).slice(0, 3),
  ]) {
    const key = `${item.date ?? ""}|${item.task}`;
    if (seenSample.has(key)) continue;
    seenSample.add(key);
    sample.push(item);
    if (sample.length >= 16) break;
  }
  return {
    ...base,
    ...(compactAvailability ? { availability: compactAvailability } : {}),
    activeDate: activeDoc?.dateKey,
    ...(categories.length ? { categories } : {}),
    ...(goals.length ? { goals } : {}),
    todayOpen: todays.length,
    nextOpenBlock: todays.find((t) => (timeRange(t.task)?.start ?? -1) > now.getHours() * 60 + now.getMinutes())?.task,
    ongoingOpenBlock: todays.find((t) => {
      const block = timeRange(t.task);
      const minute = now.getHours() * 60 + now.getMinutes();
      return block && block.start <= minute && minute < block.end;
    })?.task,
    todayDone: Math.max(tasks.filter((t) => t.checked && t.date === today).length, todayDoneTasks.length),
    ...(todayDoneTasks.length ? { todayDoneTasks } : {}),
    olderOpen: older.length,
    undatedOpen: open.filter((t) => !t.date).length,
    ...(upcoming.length ? { upcoming } : {}),
    ...(sample.length ? { sample } : {}),
    ...(recentDays.length ? { recentDays } : {}),
    ...(hasPatterns
      ? {
          patterns: {
            ...(repeatedMissed.length ? { repeatedMissed } : {}),
            ...(consecutiveLowDays >= 2 ? { consecutiveLowDays } : {}),
            ...(overdueTasks.length ? { overdueTasks } : {}),
            ...(laggingGoals.length ? { laggingGoals } : {}),
          },
        }
      : {}),
    ...(fitness ? { fitness } : {}),
    ...(focusSummary ? { focus: focusSummary } : {}),
    ...(prayerTimes ? { prayerTimes } : {}),
    ...(sources.length ? { sources } : {}),
    ...(Object.keys(memory).length ? { memory } : {}),
  };
}

export function taskLine(t: Proposal, aliases: string[]) {
  const name = t.title
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-*] \[[ xX]\]\s*/, "");
  if (!name || /\s#\S+$/.test(name) || timeRange(name)) return null;
  const alias = t.alias && aliases.find((a) => a.toLowerCase() === t.alias?.toLowerCase());
  if (t.alias && !alias) return null;
  let title = name;
  if (t.start || t.end) {
    if (!t.start || !t.end) return null;
    const clock = (v: string) => {
      const [h, m] = v.split(":").map(Number);
      return `@${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""}${h < 12 ? "am" : "pm"}`;
    };
    title += ` ${clock(t.start)} - ${clock(t.end)}`;
    if (!timeRange(title)) return null;
  }
  return title + (alias ? ` #${alias}` : "");
}

export function addProposals(
  items: { line: string; date: string | null }[],
  currentId: string,
  add: (s: string) => boolean,
) {
  return addProposalsWithUndo(items, currentId, add).ok;
}

export type AddProposalsResult = {
  ok: boolean;
  undo: () => boolean;
};

type AddedPageUndoRecord = {
  docId: string;
  wasCreated: boolean;
  taskIds: string[];
  /** Exact inserted task lines (including indentation + `- [ ] `). */
  insertedTaskLines: string[];
  /** Exact section header lines newly created by this insertion. */
  createdHeaders: string[];
};

function omitRecordKeys<T>(record: Record<string, T> | undefined, ids: Set<string>): Record<string, T> | undefined {
  if (!record) return undefined;
  let changed = false;
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (ids.has(k)) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  if (!changed) return record;
  return Object.keys(next).length ? next : undefined;
}

function lineIndexForOffset(lines: string[], offset: number): number {
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    const end = cursor + lines[i].length;
    if (offset >= cursor && offset <= end) return i;
    cursor = end + 1;
  }
  return -1;
}

function removeTasksFromDocumentById(
  doc: Document,
  taskIds: string[],
  insertedTaskLines: string[],
  createdHeaders: string[] = [],
): { changed: boolean; nextDoc: Document } {
  const lines = doc.content.split("\n");
  const removeIndices = new Set<number>();
  const removedIds = new Set<string>();
  const allowedExact = new Set(insertedTaskLines);

  if (doc.tasks && doc.tasks.length > 0 && taskIds.length > 0) {
    for (const id of taskIds) {
      const task = doc.tasks.find((t) => t.id === id);
      if (!task) continue;
      const idx = lineIndexForOffset(lines, task.from);
      if (idx === -1) continue;
      // Guard: if the user manually edited the task text after Mew inserted it, never clobber their edit
      if (allowedExact.size > 0 && !allowedExact.has(lines[idx])) continue;
      if (!removeIndices.has(idx)) {
        removeIndices.add(idx);
        removedIds.add(id);
      }
    }
  } else if (!doc.tasks && insertedTaskLines.length > 0) {
    // Only fall back to exact line matching when task ID metadata is absent
    const remaining = [...insertedTaskLines];
    for (let i = lines.length - 1; i >= 0 && remaining.length > 0; i--) {
      const match = remaining.indexOf(lines[i]);
      if (match === -1) continue;
      remaining.splice(match, 1);
      removeIndices.add(i);
    }
  }

  if (removeIndices.size === 0) {
    return { changed: false, nextDoc: doc };
  }

  const rawNextContent = lines.filter((_, idx) => !removeIndices.has(idx)).join("\n");
  const nextContent = pruneEmptyCreatedHeaders(rawNextContent, createdHeaders);
  const survivingSeed: Document = {
    ...doc,
    tasks: doc.tasks ? doc.tasks.filter((t) => !removedIds.has(t.id)) : undefined,
  };
  const nextTasks = reconcile(survivingSeed, nextContent);
  const nextCompleted = omitRecordKeys(doc.completed, removedIds);
  const nextScheduleDates = omitRecordKeys(doc.scheduleDates, removedIds);
  const nextScheduleInstants = omitRecordKeys(doc.scheduleInstants, removedIds);
  const nextRetainedBlocks = omitRecordKeys(doc.retainedBlocks, removedIds);

  return {
    changed: true,
    nextDoc: {
      ...doc,
      content: nextContent,
      tasks: nextTasks,
      completed: nextCompleted,
      scheduleDates: nextScheduleDates,
      scheduleInstants: nextScheduleInstants,
      retainedBlocks: nextRetainedBlocks,
      lastModified: Date.now(),
      version: crypto.randomUUID(),
    },
  };
}

function isPageEmptyAfterUndo(doc: Document): boolean {
  return (
    doc.content.trim() === "" &&
    !doc.title?.trim() &&
    !(doc.modules?.length ?? 0) &&
    Object.keys(doc.completed ?? {}).length === 0
  );
}

/**
 * Immediately inserts unambiguous tasks into the active or target dated pages
 * using native hierarchical `#category` / `  #goal` section formatting, and returns
 * a surgical, permanent-ID reversible `undo()` handler that never overwrites
 * subsequent edits or remote changes.
 */
export function addProposalsWithUndo(
  items: { line: string; date: string | null }[],
  currentId: string,
  add: (s: string) => boolean,
  removeLocalLines?: (lines: string[], ids: string[]) => boolean,
  applyLocalContent?: (nextContent: string, userEvent?: string) => boolean,
): AddProposalsResult {
  const noop = () => false;
  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
  const current = docs[store.get(activeDocumentIndexAtom)];
  if (!current || current.id !== currentId || !items.length) return { ok: false, undo: noop };
  const goalData = store.get(goalsAtom);
  const today = dateKey(new Date());

  const groups = new Map<string, string[]>();
  for (const item of items) {
    const { body } = splitTaskLineAlias(item.line, goalData);
    // If a timed task has no explicit date and the active page is undated, route it to today's
    // daily page so it automatically shows up on the built-in Calendar!
    const key = item.date ?? (current.dateKey ? current.dateKey : timeRange(body) ? today : "");
    if (key && store.get(trashedDocumentsAtom).some((p) => p.dateKey === key) && !docs.some((p) => p.dateKey === key))
      return { ok: false, undo: noop };
    if (docs.filter((p) => key && p.dateKey === key).length > 1) return { ok: false, undo: noop };
    groups.set(key, [...(groups.get(key) ?? []), item.line]);
  }

  const updates: Document[] = [];
  const undoRecords = new Map<string, AddedPageUndoRecord>();
  let localPlan: {
    lines: string[];
    nextContent: string;
    insertedTaskLines: string[];
    createdHeaders: string[];
  } | null = null;

  for (const [date, lines] of groups) {
    const doc = date ? docs.find((d) => d.dateKey === date) : current;
    const source = doc ?? { id: crypto.randomUUID(), dateKey: date, content: "", lastModified: Date.now() };
    const existingIds = new Set((source.tasks ?? []).map((t) => t.id));
    const structured = lines.map((l) => splitTaskLineAlias(l, goalData));
    const inserted = insertStructuredTasks(source.content, structured, goalData);
    const baselineTaskCount = source.tasks ? source.tasks.length : parseTasks(source.content, tags(goalData)).length;
    const tasks = reconcile(source, inserted.content);
    if (tasks.length !== baselineTaskCount + lines.length) return { ok: false, undo: noop };
    const addedTaskIds = tasks.filter((t) => !existingIds.has(t.id)).map((t) => t.id);

    if (source.id === current.id) {
      localPlan = {
        lines: [...lines],
        nextContent: inserted.content,
        insertedTaskLines: inserted.insertedTaskLines,
        createdHeaders: inserted.createdHeaders,
      };
    } else {
      undoRecords.set(source.id, {
        docId: source.id,
        wasCreated: !doc,
        taskIds: addedTaskIds,
        insertedTaskLines: inserted.insertedTaskLines,
        createdHeaders: inserted.createdHeaders,
      });
      updates.push({
        ...source,
        content: inserted.content,
        tasks,
        lastModified: Date.now(),
        version: crypto.randomUUID(),
      });
    }
  }

  const beforeLocalIds = new Set((current.tasks ?? []).map((t) => t.id));
  let usedStructuredLocal = false;
  if (localPlan) {
    if (applyLocalContent) {
      if (!applyLocalContent(localPlan.nextContent, "input.paste")) return { ok: false, undo: noop };
      usedStructuredLocal = true;
    } else {
      if (!add(localPlan.lines.join("\n- [ ] "))) return { ok: false, undo: noop };
    }
  }
  const afterLocalDoc = store.get(documentsAtom).find((d) => d.id === current.id);
  const localAddedTaskIds = localPlan
    ? (afterLocalDoc?.tasks ?? []).filter((t) => !beforeLocalIds.has(t.id)).map((t) => t.id)
    : [];

  if (updates.length)
    store.set(documentsAtom, (latest) => [
      ...latest.map((doc) => updates.find((u) => u.id === doc.id) ?? doc),
      ...updates.filter((u) => !latest.some((doc) => doc.id === u.id)),
    ]);

  let undone = false;
  const undo = () => {
    if (undone) return false;
    let reverted = false;
    if (localPlan) {
      const latestDocs = store.get(documentsAtom);
      const activeDoc = latestDocs[store.get(activeDocumentIndexAtom)];
      if (usedStructuredLocal && applyLocalContent && activeDoc?.id === current.id) {
        const res = removeTasksFromDocumentById(
          activeDoc,
          localAddedTaskIds,
          localPlan.insertedTaskLines,
          localPlan.createdHeaders,
        );
        if (res.changed) {
          reverted = applyLocalContent(res.nextDoc.content, "delete.mewUndo") || reverted;
        }
      } else if (activeDoc?.id === current.id && removeLocalLines && !usedStructuredLocal) {
        reverted = removeLocalLines(localPlan.lines, localAddedTaskIds) || reverted;
      } else {
        store.set(documentsAtom, (latest) =>
          latest.map((doc) => {
            if (doc.id !== current.id) return doc;
            const res = removeTasksFromDocumentById(
              doc,
              localAddedTaskIds,
              usedStructuredLocal ? localPlan.insertedTaskLines : localPlan.lines.map((l) => `- [ ] ${l}`),
              usedStructuredLocal ? localPlan.createdHeaders : [],
            );
            if (res.changed) reverted = true;
            return res.nextDoc;
          }),
        );
      }
    }
    if (undoRecords.size > 0) {
      store.set(documentsAtom, (latest) => {
        const next: Document[] = [];
        for (const doc of latest) {
          const rec = undoRecords.get(doc.id);
          if (!rec) {
            next.push(doc);
            continue;
          }
          const res = removeTasksFromDocumentById(doc, rec.taskIds, rec.insertedTaskLines, rec.createdHeaders);
          if (!res.changed) {
            next.push(doc);
            continue;
          }
          reverted = true;
          // Only drop a newly-created page if NO subsequent tasks, notes, or modules remain on it
          if (rec.wasCreated && isPageEmptyAfterUndo(res.nextDoc)) {
            continue;
          }
          next.push(res.nextDoc);
        }
        return next;
      });
    }
    if (reverted) undone = true;
    return reverted;
  };

  return { ok: true, undo };
}

export type CompleteTaskResult = {
  ok: boolean;
  matchedTitle?: string;
  undo: () => boolean;
};

/**
 * Matches an open checkbox task on the active page (via editor hook) or today's page
 * and marks it completed (`- [x]`), returning a surgical permanent-ID 1-tap Undo handler.
 */
export function completeTaskInWorkspace(
  query: string,
  completeInEditor?: (query: string, target?: Candidate) => { title: string; undo: () => boolean } | null,
  target?: Candidate,
): CompleteTaskResult {
  const noop = () => false;
  const cleaned = query.trim().toLowerCase();
  if (!cleaned) return { ok: false, undo: noop };

  const activeStore = getDefaultStore();
  const active = activeStore.get(documentsAtom)[activeStore.get(activeDocumentIndexAtom)];
  if (completeInEditor && (!target || active?.id === target.page)) {
    const hit = completeInEditor(cleaned, target);
    if (hit) {
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("sp-task-completed"));
      return { ok: true, matchedTitle: hit.title, undo: hit.undo };
    }
  }

  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
  const today = dateKey(new Date());
  const candidates = target
    ? docs.filter((d) => !d.trashedAt && d.id === target.page)
    : docs.filter((d) => !d.trashedAt && d.dateKey === today);
  const terms = cleaned.split(/\s+/).filter((w) => w.length > 1);

  for (const doc of candidates) {
    if (target && doc.id !== target.page) continue;
    const lines = doc.content.split("\n");
    const expectedLine = target ? doc.content.slice(0, target.from).split("\n").length - 1 : -1;
    const matchIdx = lines.findIndex((line, index) => {
      if (target && expectedLine !== index) return false;
      const m = /^(\s*[-*]\s)\[ \](\s+)(.+)$/.exec(line);
      if (!m) return false;
      const lower = m[3].toLowerCase();
      return lower.includes(cleaned) || (terms.length > 0 && terms.every((t) => lower.includes(t)));
    });
    if (matchIdx === -1) continue;
    let matchOffset = 0;
    for (let i = 0; i < matchIdx; i++) matchOffset += lines[i].length + 1;

    const origLine = lines[matchIdx];
    const completedLine = origLine.replace(/^(\s*[-*]\s)\[ \]/, "$1[x]");
    const nextLines = [...lines];
    nextLines[matchIdx] = completedLine;
    const nextContent = nextLines.join("\n");
    const nextTasks = reconcile(doc, nextContent);
    const title = origLine.replace(/^\s*[-*]\s\[ \]\s+/, "").trim();
    const matchedTask =
      (target?.id ? nextTasks.find((t) => t.id === target.id) : undefined) ??
      nextTasks.find((t) => t.from === matchOffset);
    const taskId = matchedTask?.id ?? null;

    store.set(documentsAtom, (latest) =>
      latest.map((d) =>
        d.id === doc.id
          ? { ...d, content: nextContent, tasks: nextTasks, lastModified: Date.now(), version: crypto.randomUUID() }
          : d,
      ),
    );
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("sp-task-completed"));

    let undone = false;
    return {
      ok: true,
      matchedTitle: title,
      undo: () => {
        if (undone) return false;
        let reverted = false;
        store.set(documentsAtom, (latest) =>
          latest.map((d) => {
            if (d.id !== doc.id) return d;
            const latestLines = d.content.split("\n");
            let idx = -1;
            if (taskId && d.tasks?.length) {
              const found = d.tasks.find((t) => t.id === taskId);
              if (found) idx = lineIndexForOffset(latestLines, found.from);
            } else if (!d.tasks) {
              idx = latestLines.indexOf(completedLine);
            }
            if (idx === -1 || !/^(\s*[-*]\s)\[[xX]\]/.test(latestLines[idx])) return d;
            const updatedLines = [...latestLines];
            updatedLines[idx] = updatedLines[idx].replace(/^(\s*[-*]\s)\[[xX]\]/, "$1[ ]");
            const revertedContent = updatedLines.join("\n");
            const revertedTasks = reconcile(d, revertedContent);
            const nextCompleted = taskId ? omitRecordKeys(d.completed, new Set([taskId])) : d.completed;
            reverted = true;
            return {
              ...d,
              content: revertedContent,
              tasks: revertedTasks,
              completed: nextCompleted,
              lastModified: Date.now(),
              version: crypto.randomUUID(),
            };
          }),
        );
        if (reverted) undone = true;
        return reverted;
      },
    };
  }

  return { ok: false, undo: noop };
}

export type StartFocusResult = {
  ok: boolean;
  alreadyRunning?: boolean;
  minutes?: number;
  label?: string;
  undo: () => boolean;
};

/**
 * Starts a Focus timer from an explicit Mew voice/text request.
 * Never overwrites an already-running or paused focus session; returns a surgical 1-tap Undo handler.
 */
export function startFocusFromMew(minutes: number, label?: string): StartFocusResult {
  const noop = () => false;
  const clamped = Math.round(Number(minutes));
  if (!Number.isFinite(clamped) || clamped < 1 || clamped > 180) {
    return { ok: false, undo: noop };
  }
  const controller = getFocusController();
  const current = controller.getSnapshot().session;
  if (current && (current.status === "running" || current.status === "paused")) {
    return { ok: false, alreadyRunning: true, undo: noop };
  }
  const cleanLabel = label?.trim().slice(0, 80) || undefined;
  const started = controller.start(clamped, cleanLabel ? { taskTitle: cleanLabel } : undefined);
  if (!started) return { ok: false, undo: noop };
  const sessionId = started.id;
  let undone = false;
  return {
    ok: true,
    minutes: clamped,
    label: cleanLabel,
    undo: () => {
      if (undone) return false;
      const latest = controller.getSnapshot().session;
      if (!latest || latest.id !== sessionId) return false;
      controller.cancel();
      undone = true;
      return true;
    },
  };
}

export type LogGoalResult = {
  ok: boolean;
  ambiguous?: boolean;
  goalName?: string;
  unit?: string;
  amount?: number;
  date?: string;
  undo: () => boolean;
};

/**
 * Logs numeric progress toward a uniquely matched active goal in `goalsAtom`
 * (automatically synced to Supabase cloud and reflected on the Dashboard) with 1-tap Undo.
 */
export function logGoalProgressFromMew(goalQuery: string, amount: number, date?: string | null): LogGoalResult {
  const noop = () => false;
  const cleaned = goalQuery.trim().replace(/^#/, "").toLowerCase();
  const safeAmount = Math.round(Number(amount) * 100) / 100;
  if (!cleaned || !Number.isFinite(safeAmount) || safeAmount <= 0 || safeAmount > 1_000_000) {
    return { ok: false, undo: noop };
  }
  const store = getDefaultStore();
  const data = store.get(goalsAtom);
  const activeGoals = data.goals.filter((g) => !g.archived);

  // 1. Exact alias or exact name match
  let matches = activeGoals.filter(
    (g) => g.alias.toLowerCase() === cleaned || g.name.toLowerCase() === cleaned,
  );
  // 2. Fallback to substring / token match only when no exact match exists
  if (matches.length === 0) {
    matches = activeGoals.filter(
      (g) =>
        g.alias.toLowerCase().includes(cleaned) ||
        g.name.toLowerCase().includes(cleaned) ||
        cleaned.includes(g.alias.toLowerCase()) ||
        cleaned.includes(g.name.toLowerCase()),
    );
  }
  if (matches.length === 0) return { ok: false, undo: noop };
  if (matches.length > 1) return { ok: false, ambiguous: true, undo: noop };

  const target = matches[0];
  const entryDate =
    typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date.trim()) ? date.trim() : dateKey(new Date());
  const entryId = crypto.randomUUID();
  store.set(goalsAtom, (prev) => ({
    ...prev,
    entries: [...prev.entries, { id: entryId, goalId: target.id, date: entryDate, amount: safeAmount }],
  }));

  let undone = false;
  return {
    ok: true,
    goalName: target.name,
    unit: target.unit,
    amount: safeAmount,
    date: entryDate,
    undo: () => {
      if (undone) return false;
      let removed = false;
      store.set(goalsAtom, (prev) => {
        if (!prev.entries.some((e) => e.id === entryId)) return prev;
        removed = true;
        return { ...prev, entries: prev.entries.filter((e) => e.id !== entryId) };
      });
      if (removed) undone = true;
      return removed;
    },
  };
}

function parseHHMMToMinutes(raw: string): number {
  if (!/^\d{2}:\d{2}$/.test(raw)) return Number.NaN;
  const [h, m] = raw.split(":").map(Number);
  if (h < 0 || h > 23 || m < 0 || m > 59) return Number.NaN;
  return h * 60 + m;
}

export type CreateCalendarBlockResult = {
  ok: boolean;
  block?: Block;
  undo: () => Promise<boolean>;
};

/**
 * Creates a standalone time block directly on the built-in Super Productivity Calendar,
 * stamps DST-safe instants, persists to Calendar IndexedDB, and syncs to Supabase cloud,
 * returning a 1-tap `undo()` handler that deletes that exact block ID.
 */
export async function createCalendarBlockFromMew(input: {
  title: string;
  date?: string | null;
  start: string;
  end: string;
}): Promise<CreateCalendarBlockResult> {
  const noop = async () => false;
  const title = input.title.replace(/\s+/g, " ").trim().slice(0, 120);
  const startMin = parseHHMMToMinutes(input.start);
  const rawEnd = parseHHMMToMinutes(input.end);
  if (!title || !Number.isFinite(startMin) || !Number.isFinite(rawEnd) || startMin === rawEnd) {
    return { ok: false, undo: noop };
  }
  const endMin = rawEnd < startMin && rawEnd < 720 && startMin >= 720 ? rawEnd + 1440 : rawEnd;
  if (endMin <= startMin || endMin - startMin > 1440) {
    return { ok: false, undo: noop };
  }
  const blockDate =
    typeof input.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.date.trim())
      ? input.date.trim()
      : dateKey(new Date());

  const block: Block = stamped({
    id: crypto.randomUUID(),
    title,
    date: blockDate,
    start: startMin,
    end: endMin,
  });

  try {
    const db = await openCalendarDB();
    try {
      await db.put("blocks", block);
    } finally {
      db.close();
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("sp-calendar-change"));
    }
    notifyLocalSyncChange({
      entityType: "calendar_block",
      entityId: block.id,
      action: "upsert",
      payload: block as unknown as Record<string, unknown>,
    });

    let undone = false;
    return {
      ok: true,
      block,
      undo: async () => {
        if (undone) return false;
        try {
          const delDb = await openCalendarDB();
          try {
            await delDb.delete("blocks", block.id);
          } finally {
            delDb.close();
          }
          if (typeof window !== "undefined") {
            window.dispatchEvent(new Event("sp-calendar-change"));
          }
          notifyLocalSyncChange({
            entityType: "calendar_block",
            entityId: block.id,
            action: "delete",
            payload: { id: block.id },
          });
          undone = true;
          return true;
        } catch {
          return false;
        }
      },
    };
  } catch {
    return { ok: false, undo: noop };
  }
}

export type ControlFocusResult = {
  ok: boolean;
  label?: string;
  undo?: () => boolean;
};

/**
 * Controls an active Focus timer session (pause, resume, finish early, or cancel).
 */
export function controlFocusFromMew(command: MewFocusCommand): ControlFocusResult {
  const controller = getFocusController();
  const current = controller.getSnapshot().session;
  if (!current) return { ok: false };

  if (command === "pause") {
    if (current.status !== "running") return { ok: false };
    controller.pause();
    return {
      ok: true,
      label: "Paused Focus timer",
      undo: () => {
        if (controller.getSnapshot().session?.id !== current.id) return false;
        controller.resume();
        return true;
      },
    };
  }
  if (command === "resume") {
    if (current.status !== "paused") return { ok: false };
    controller.resume();
    return {
      ok: true,
      label: "Resumed Focus timer",
      undo: () => {
        if (controller.getSnapshot().session?.id !== current.id) return false;
        controller.pause();
        return true;
      },
    };
  }
  if (command === "finish") {
    if (current.status !== "running" && current.status !== "paused") return { ok: false };
    controller.finishEarly();
    return { ok: true, label: "Finished Focus session" };
  }
  controller.cancel();
  return { ok: true, label: "Cancelled Focus timer" };
}

export type SetAmbienceResult = {
  ok: boolean;
  label?: string;
  undo: () => Promise<boolean>;
};

/**
 * Plays or stops ambient focus soundscapes (Rain, Fire & Rain, Fireplace, Forest, Brown noise) with 1-tap Undo.
 */
export async function setAmbienceFromMew(sound: MewAmbienceSound): Promise<SetAmbienceResult> {
  const ctrl = getAmbienceController();
  const prev = ctrl.getSnapshot();
  const wasPlaying = prev.status === "playing" || prev.status === "loading";

  if (sound === "off") {
    ctrl.stop();
    return {
      ok: true,
      label: "Stopped ambience",
      undo: async () => {
        if (!wasPlaying) return false;
        return await ctrl.play(prev.sound);
      },
    };
  }

  const started = await ctrl.play(sound);
  return {
    ok: started,
    label: `Playing ${soundLabel(sound)}`,
    undo: async () => {
      if (wasPlaying) return await ctrl.play(prev.sound);
      ctrl.stop();
      return true;
    },
  };
}

export type CreatePageResult = {
  ok: boolean;
  title?: string;
  existed?: boolean;
  undo?: () => boolean;
};

/**
 * Creates a new titled note page (or opens an existing page with that title) with safe 1-tap Undo.
 */
export function createPageFromMew(rawTitle: string): CreatePageResult {
  const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 80);
  if (!title) return { ok: false };
  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
  const existingIdx = docs.findIndex((d) => !d.trashedAt && (d.title ?? "").trim().toLowerCase() === title.toLowerCase());
  if (existingIdx !== -1) {
    store.set(activeDocumentIndexAtom, existingIdx);
    return { ok: true, title: docs[existingIdx].title ?? title, existed: true };
  }

  const prevIdx = store.get(activeDocumentIndexAtom);
  const newId = crypto.randomUUID();
  const newDoc: Document = {
    id: newId,
    title,
    content: "",
    lastModified: Date.now(),
    version: crypto.randomUUID(),
  };
  store.set(documentsAtom, (latest) => [...latest, newDoc]);
  const updated = store.get(documentsAtom);
  const newIdx = updated.findIndex((d) => d.id === newId);
  if (newIdx !== -1) store.set(activeDocumentIndexAtom, newIdx);

  let undone = false;
  return {
    ok: true,
    title,
    undo: () => {
      if (undone) return false;
      const latest = store.get(documentsAtom);
      const target = latest.find((d) => d.id === newId);
      // Never delete the page if the user already wrote content or added modules to it
      if (!target || target.content.trim() !== "" || (target.modules?.length ?? 0) > 0) return false;
      store.set(documentsAtom, (curr) => curr.filter((d) => d.id !== newId));
      const remaining = store.get(documentsAtom);
      if (remaining.length > 0) {
        store.set(activeDocumentIndexAtom, Math.min(prevIdx, remaining.length - 1));
      }
      undone = true;
      return true;
    },
  };
}

function validIsoDate(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
}

function formatMinutesToAtClock(totalMinutes: number): string {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `@${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""}${h < 12 ? "am" : "pm"}`;
}

function formatMinutesRange12h(start: number, end: number): string {
  const fmt = (min: number) => {
    const c = ((Math.round(min) % 1440) + 1440) % 1440;
    const h = Math.floor(c / 60);
    const m = c % 60;
    return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  };
  return `${fmt(start)}–${fmt(end)}`;
}

function resolveAliasForTask(
  task: { goalId?: string; categoryId?: string; title: string },
  goalData: ReturnType<typeof goalsAtom.read> extends infer _ ? import("../goals/model").Goals : never,
): string | null {
  if (task.goalId) {
    const g = goalData.goals.find((item) => item.id === task.goalId);
    if (g?.alias) return g.alias;
  }
  if (task.categoryId) {
    const c = goalData.categories.find((item) => item.id === task.categoryId);
    if (c?.alias) return c.alias;
  }
  const trailing = task.title.match(/\s+#([^\s#]+)$/);
  return trailing ? trailing[1] : null;
}

const FUZZY_STOP_WORDS = new Set([
  "my",
  "the",
  "a",
  "an",
  "to",
  "for",
  "of",
  "on",
  "in",
  "at",
  "as",
  "and",
  "with",
  "using",
  "task",
  "block",
  "focus",
  "focal",
  "session",
  "sprint",
  "please",
  "tomorrow",
  "tomorrows",
  "today",
  "todays",
]);

function normalizeFuzzyWord(raw: string): string {
  const w = raw.toLowerCase();
  if (w === "revising" || w === "revise" || w === "revision") return "revis";
  if (w === "running") return "run";
  if (w === "walking") return "walk";
  if (w === "studying") return "study";
  if (w === "reading") return "read";
  if (w === "writing") return "write";
  if (w === "applying") return "apply";
  if (w === "emailing" || w === "emails") return "email";
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 4 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

function fuzzyWords(text: string): string[] {
  const stripped = (timeRange(text)?.title ?? text).replace(/\s+#[^\s#]+$/, "");
  return (stripped.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((w) => !FUZZY_STOP_WORDS.has(w))
    .map(normalizeFuzzyWord)
    .filter(Boolean);
}

function levenshteinBounded(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function wordsFuzzyMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))) return true;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen >= 7) return levenshteinBounded(a, b, 2) <= 2;
  if (maxLen >= 4) return levenshteinBounded(a, b, 1) <= 1;
  return false;
}

/**
 * Scores how strongly a query/block title matches an existing open task title,
 * handling typos (e.g. "Tahajjud" <-> "Thajjud", "Method" <-> "Meathod"),
 * shortened titles ("Apply to 20 jobs" <-> "Apply to 20 jobs (Using New Tailoring Meathod)"),
 * and stem variations ("Revise LeetCode" <-> "Start revising leetcode").
 */
export function fuzzyTaskMatchScore(query: string, taskTitle: string): number {
  const cleanQ = (timeRange(query)?.title ?? query).replace(/\s+#[^\s#]+$/, "").trim().toLowerCase();
  const cleanT = (timeRange(taskTitle)?.title ?? taskTitle).replace(/\s+#[^\s#]+$/, "").trim().toLowerCase();
  if (!cleanQ || !cleanT) return 0;
  if (cleanQ === cleanT) return 1;
  if (cleanT.includes(cleanQ) && cleanQ.length >= 5) return 0.94;
  if (cleanQ.includes(cleanT) && cleanT.length >= 5) return 0.92;

  const qWords = fuzzyWords(cleanQ);
  const tWords = fuzzyWords(cleanT);
  if (qWords.length === 0 || tWords.length === 0) return 0;

  let qHits = 0;
  for (const qw of qWords) {
    if (tWords.some((tw) => wordsFuzzyMatch(qw, tw))) qHits++;
  }
  let tHits = 0;
  for (const tw of tWords) {
    if (qWords.some((qw) => wordsFuzzyMatch(tw, qw))) tHits++;
  }
  if (qHits === 0) return 0;
  const qRatio = qHits / qWords.length;
  const tRatio = tHits / tWords.length;
  if (qRatio < 0.6 && tRatio < 0.6) return 0;
  return Math.min(0.95, qRatio * 0.72 + tRatio * 0.28);
}

function hydrateDocWithLiveContent(doc: Document, liveContent: string | null | undefined): Document {
  if (typeof liveContent !== "string" || liveContent === doc.content) return doc;
  return {
    ...doc,
    content: liveContent,
    tasks: reconcile(doc, liveContent),
  };
}

function findOpenTaskCandidates(
  docs: Document[],
  activeDocId: string,
  today: string,
  query: string,
  excludeIds?: Set<string>,
): Candidate[] {
  const filterExcluded = (list: Candidate[]) => (excludeIds?.size ? list.filter((c) => !excludeIds.has(c.id)) : list);
  const primary = filterExcluded(choices(docs, activeDocId, today, query));
  if (primary.length > 0) return primary;

  // Priority 2: Fuzzy match on active page and today's page (handles typos like Tahajjud <-> Thajjud)
  const localPages = docs.filter((d) => !d.trashedAt && (d.id === activeDocId || d.dateKey === today));
  const scoredLocal: Array<{ candidate: Candidate; score: number }> = [];
  for (const p of localPages) {
    for (const t of p.tasks ?? []) {
      if (t.checked || excludeIds?.has(t.id)) continue;
      const score = fuzzyTaskMatchScore(query, t.title);
      if (score >= 0.62) {
        scoredLocal.push({
          score,
          candidate: {
            id: t.id,
            page: p.id,
            title: t.title,
            from: t.from,
            label: `${t.title} (${p.id === activeDocId ? "current page" : "today"}, line ${p.content.slice(0, t.from).split("\n").length})`,
          },
        });
      }
    }
  }
  if (scoredLocal.length > 0) {
    scoredLocal.sort((a, b) => b.score - a.score);
    const best = scoredLocal[0].score;
    const top = scoredLocal.filter((s) => s.score >= best - 0.08);
    return top.map((s) => s.candidate);
  }

  // Priority 3: Upcoming dated pages (e.g. "Push tomorrow's LeetCode block to 9 PM")
  const futureDocs = docs
    .filter((d) => !d.trashedAt && d.id !== activeDocId && Boolean(d.dateKey) && (d.dateKey as string) > today)
    .sort((a, b) => (a.dateKey ?? "").localeCompare(b.dateKey ?? ""));
  const scoredFuture: Array<{ candidate: Candidate; score: number }> = [];
  for (const p of futureDocs) {
    for (const t of p.tasks ?? []) {
      if (t.checked || excludeIds?.has(t.id)) continue;
      const score = fuzzyTaskMatchScore(query, t.title);
      if (score >= 0.65) {
        scoredFuture.push({
          score,
          candidate: {
            id: t.id,
            page: p.id,
            title: t.title,
            from: t.from,
            label: `${t.title} (${p.dateKey ?? "upcoming"}, line ${p.content.slice(0, t.from).split("\n").length})`,
          },
        });
      }
    }
  }
  if (scoredFuture.length > 0) {
    scoredFuture.sort((a, b) => b.score - a.score);
    const best = scoredFuture[0].score;
    return scoredFuture.filter((s) => s.score >= best - 0.08).map((s) => s.candidate);
  }
  return [];
}

export type RescheduleTaskResult = {
  ok: boolean;
  ambiguous?: boolean;
  candidates?: Candidate[];
  matchedTitle?: string;
  targetDate?: string | null;
  timeLabel?: string;
  undo: () => boolean;
};

/**
 * Surgically reschedules an existing open task (time-only in-place, or cross-date into its
 * `#category` / `#goal` section on the destination page) by permanent task ID with 1-tap Undo.
 */
export function rescheduleTaskFromMew(
  input: { query: string; date?: string | null; start?: string | null; end?: string | null },
  activeDocId: string,
  applyLocalContent?: (nextContent: string, userEvent?: string) => boolean,
  readLiveContent?: () => string | null,
): RescheduleTaskResult {
  const noop = () => false;
  const query = input.query.trim();
  if (!query) return { ok: false, undo: noop };

  const store = getDefaultStore();
  const liveText = readLiveContent?.();
  const docs = store.get(documentsAtom).map((d) => (d.id === activeDocId ? hydrateDocWithLiveContent(d, liveText) : d));
  const today = dateKey(new Date());
  const candidates = findOpenTaskCandidates(docs, activeDocId, today, query);
  if (candidates.length === 0) return { ok: false, undo: noop };
  if (candidates.length > 1) return { ok: false, ambiguous: true, candidates, undo: noop };

  const target = candidates[0];
  const sourceDoc = docs.find((d) => d.id === target.page);
  if (!sourceDoc) return { ok: false, undo: noop };
  const task = sourceDoc.tasks?.find((t) => t.id === target.id);
  if (!task) return { ok: false, undo: noop };

  const lines = sourceDoc.content.split("\n");
  const idx = lineIndexForOffset(lines, task.from);
  if (idx === -1) return { ok: false, undo: noop };
  const origLine = lines[idx];
  const prefixMatch = /^(\s*[-*]\s\[ \]\s+)(.+)$/.exec(origLine);
  if (!prefixMatch) return { ok: false, undo: noop };

  const goalData = store.get(goalsAtom);
  const oldRange = timeRange(task.title);
  const inlineTagMatch = prefixMatch[2].match(/\s+#([^\s#]+)$/);
  const rawBodyWithoutTag = inlineTagMatch ? prefixMatch[2].slice(0, inlineTagMatch.index).trim() : prefixMatch[2].trim();
  const cleanTitle = (timeRange(rawBodyWithoutTag)?.title ?? rawBodyWithoutTag).trim();
  if (!cleanTitle) return { ok: false, undo: noop };

  let nextStartMin: number | null = null;
  let nextEndMin: number | null = null;
  if (input.start) {
    const parsedStart = parseHHMMToMinutes(input.start);
    if (!Number.isFinite(parsedStart)) return { ok: false, undo: noop };
    nextStartMin = parsedStart;
    if (input.end) {
      const parsedEnd = parseHHMMToMinutes(input.end);
      if (!Number.isFinite(parsedEnd) || parsedEnd === parsedStart) return { ok: false, undo: noop };
      nextEndMin = parsedEnd < parsedStart && parsedEnd < 720 && parsedStart >= 720 ? parsedEnd + 1440 : parsedEnd;
      if (nextEndMin <= parsedStart || nextEndMin - parsedStart > 1440) return { ok: false, undo: noop };
    } else {
      const duration = oldRange ? Math.max(15, Math.min(480, oldRange.end - oldRange.start)) : 60;
      nextEndMin = Math.min(1439, parsedStart + duration);
      if (nextEndMin <= parsedStart) nextEndMin = parsedStart + 30;
    }
  } else if (oldRange) {
    nextStartMin = oldRange.start;
    nextEndMin = oldRange.end;
  }

  const targetDate = validIsoDate(input.date) ?? sourceDoc.dateKey ?? null;
  const timeSuffix =
    nextStartMin !== null && nextEndMin !== null
      ? ` ${formatMinutesToAtClock(nextStartMin)} - ${formatMinutesToAtClock(nextEndMin)}`
      : "";
  const timeLabel =
    nextStartMin !== null && nextEndMin !== null ? formatMinutesRange12h(nextStartMin, nextEndMin) : undefined;
  const newBody = `${cleanTitle}${timeSuffix}`;

  // Case A: Same page update (in-place time change preserving permanent task ID)
  if (!targetDate || targetDate === sourceDoc.dateKey) {
    if (!input.start) return { ok: false, undo: noop };
    const updatedLine = `${prefixMatch[1]}${newBody}${inlineTagMatch ? inlineTagMatch[0] : ""}`;
    if (updatedLine === origLine) {
      return {
        ok: true,
        matchedTitle: cleanTitle,
        targetDate: sourceDoc.dateKey ?? null,
        timeLabel,
        undo: noop,
      };
    }
    const nextLines = [...lines];
    nextLines[idx] = updatedLine;
    const nextContent = nextLines.join("\n");
    const nextTasks = reconcile(sourceDoc, nextContent).map((t) =>
      t.from === task.from ? { ...t, id: task.id } : t,
    );

    if (sourceDoc.id === activeDocId && applyLocalContent) {
      if (!applyLocalContent(nextContent, "input.mewReschedule")) return { ok: false, undo: noop };
    } else {
      store.set(documentsAtom, (latest) =>
        latest.map((d) =>
          d.id === sourceDoc.id
            ? { ...d, content: nextContent, tasks: nextTasks, lastModified: Date.now(), version: crypto.randomUUID() }
            : d,
        ),
      );
    }

    let undone = false;
    return {
      ok: true,
      matchedTitle: cleanTitle,
      targetDate: sourceDoc.dateKey ?? null,
      timeLabel,
      undo: () => {
        if (undone) return false;
        let reverted = false;
        const latestDocs = store.get(documentsAtom);
        const activeNow = latestDocs[store.get(activeDocumentIndexAtom)];
        const rawLive = latestDocs.find((d) => d.id === sourceDoc.id);
        if (!rawLive) return false;
        const liveDoc =
          rawLive.id === activeDocId ? hydrateDocWithLiveContent(rawLive, readLiveContent?.()) : rawLive;
        const liveLines = liveDoc.content.split("\n");
        let lineIdx = -1;
        const liveTask = liveDoc.tasks?.find((t) => t.id === task.id);
        if (liveTask) lineIdx = lineIndexForOffset(liveLines, liveTask.from);
        if (lineIdx === -1) lineIdx = liveLines.indexOf(updatedLine);
        if (lineIdx === -1 || liveLines[lineIdx] !== updatedLine) return false;
        const restoredLines = [...liveLines];
        restoredLines[lineIdx] = origLine;
        const restoredContent = restoredLines.join("\n");
        if (activeNow?.id === sourceDoc.id && applyLocalContent) {
          reverted = applyLocalContent(restoredContent, "delete.mewUndo");
        } else {
          const restoredTasks = reconcile(liveDoc, restoredContent).map((t) =>
            liveTask && t.from === liveTask.from ? { ...t, id: task.id } : t,
          );
          store.set(documentsAtom, (curr) =>
            curr.map((d) =>
              d.id === sourceDoc.id
                ? {
                    ...d,
                    content: restoredContent,
                    tasks: restoredTasks,
                    lastModified: Date.now(),
                    version: crypto.randomUUID(),
                  }
                : d,
            ),
          );
          reverted = true;
        }
        if (reverted) undone = true;
        return reverted;
      },
    };
  }

  // Case B: Cross-date move (remove from source page, insert cleanly under #category/#goal on destination page)
  if (
    store.get(trashedDocumentsAtom).some((p) => p.dateKey === targetDate) &&
    !docs.some((p) => p.dateKey === targetDate)
  ) {
    return { ok: false, undo: noop };
  }
  if (docs.filter((p) => p.dateKey === targetDate).length > 1) return { ok: false, undo: noop };

  const alias = resolveAliasForTask(task, goalData);
  const structuredMoved = splitTaskLineAlias(`${newBody}${alias ? ` #${alias}` : ""}`, goalData);
  const structuredOriginal = splitTaskLineAlias(
    `${rawBodyWithoutTag}${alias ? ` #${alias}` : ""}`,
    goalData,
  );

  const existingDest = docs.find((d) => d.dateKey === targetDate);
  const destSource: Document = existingDest ?? {
    id: crypto.randomUUID(),
    dateKey: targetDate,
    content: "",
    lastModified: Date.now(),
  };
  const existingDestIds = new Set((destSource.tasks ?? []).map((t) => t.id));
  const insertedDest = insertStructuredTasks(destSource.content, [structuredMoved], goalData);
  const destBaselineCount = destSource.tasks
    ? destSource.tasks.length
    : parseTasks(destSource.content, tags(goalData)).length;
  const destTasks = reconcile(destSource, insertedDest.content);
  if (destTasks.length !== destBaselineCount + 1) return { ok: false, undo: noop };
  const destAddedIds = destTasks.filter((t) => !existingDestIds.has(t.id)).map((t) => t.id);

  const removedSrc = removeTasksFromDocumentById(sourceDoc, [task.id], [origLine]);
  if (!removedSrc.changed) return { ok: false, undo: noop };

  // Apply source removal
  if (sourceDoc.id === activeDocId && applyLocalContent) {
    if (!applyLocalContent(removedSrc.nextDoc.content, "input.mewReschedule")) return { ok: false, undo: noop };
  } else {
    store.set(documentsAtom, (latest) =>
      latest.map((d) => (d.id === sourceDoc.id ? removedSrc.nextDoc : d)),
    );
  }

  // Apply destination insertion
  const destUpdated: Document = {
    ...destSource,
    content: insertedDest.content,
    tasks: destTasks,
    lastModified: Date.now(),
    version: crypto.randomUUID(),
  };
  if (destSource.id === activeDocId && applyLocalContent) {
    applyLocalContent(destUpdated.content, "input.mewReschedule");
  } else {
    store.set(documentsAtom, (latest) =>
      existingDest
        ? latest.map((d) => (d.id === destUpdated.id ? destUpdated : d))
        : [...latest, destUpdated],
    );
  }

  const destWasCreated = !existingDest;
  let undone = false;
  return {
    ok: true,
    matchedTitle: cleanTitle,
    targetDate,
    timeLabel,
    undo: () => {
      if (undone) return false;
      let reverted = false;
      const latestDocs = store.get(documentsAtom);
      const activeNow = latestDocs[store.get(activeDocumentIndexAtom)];

      // 1. Remove moved task from destination page
      const liveDest = latestDocs.find((d) => d.id === destSource.id);
      if (liveDest) {
        const res = removeTasksFromDocumentById(
          liveDest,
          destAddedIds,
          insertedDest.insertedTaskLines,
          insertedDest.createdHeaders,
        );
        if (res.changed) {
          reverted = true;
          if (activeNow?.id === liveDest.id && applyLocalContent) {
            applyLocalContent(res.nextDoc.content, "delete.mewUndo");
          } else {
            store.set(documentsAtom, (curr) =>
              curr.flatMap((d) => {
                if (d.id !== liveDest.id) return [d];
                if (destWasCreated && isPageEmptyAfterUndo(res.nextDoc)) return [];
                return [res.nextDoc];
              }),
            );
          }
        }
      }

      // 2. Restore original task onto source page
      const refreshedDocs = store.get(documentsAtom);
      const liveSrc = refreshedDocs.find((d) => d.id === sourceDoc.id);
      if (liveSrc) {
        const restored = insertStructuredTasks(liveSrc.content, [structuredOriginal], goalData);
        const restoredTasks = reconcile(liveSrc, restored.content);
        if (activeNow?.id === liveSrc.id && applyLocalContent) {
          applyLocalContent(restored.content, "delete.mewUndo");
        } else {
          store.set(documentsAtom, (curr) =>
            curr.map((d) =>
              d.id === liveSrc.id
                ? {
                    ...d,
                    content: restored.content,
                    tasks: restoredTasks,
                    lastModified: Date.now(),
                    version: crypto.randomUUID(),
                  }
                : d,
            ),
          );
        }
        reverted = true;
      }

      if (reverted) undone = true;
      return reverted;
    },
  };
}

export type RolloverTasksResult = {
  ok: boolean;
  count: number;
  fromDate?: string;
  toDate?: string;
  categoryLabel?: string;
  undo: () => boolean;
};

/**
 * Moves all open tasks (or those matching a specific category/goal) from one daily page
 * (default today) to another daily page (e.g. tomorrow) preserving `#category`/`#goal` sections,
 * with a surgical 1-tap batch Undo.
 */
export function rolloverTasksFromMew(
  input: { category?: string | null; fromDate?: string | null; toDate: string },
  activeDocId: string,
  applyLocalContent?: (nextContent: string, userEvent?: string) => boolean,
): RolloverTasksResult {
  const noop = () => false;
  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
  const today = dateKey(new Date());
  const fromDate = validIsoDate(input.fromDate) ?? today;
  const toDate = validIsoDate(input.toDate);
  if (!toDate || toDate === fromDate) return { ok: false, count: 0, undo: noop };

  const sourceDoc = docs.find((d) => !d.trashedAt && d.dateKey === fromDate);
  if (!sourceDoc || !sourceDoc.tasks?.length) return { ok: false, count: 0, undo: noop };

  if (
    store.get(trashedDocumentsAtom).some((p) => p.dateKey === toDate) &&
    !docs.some((p) => p.dateKey === toDate)
  ) {
    return { ok: false, count: 0, undo: noop };
  }
  if (docs.filter((p) => p.dateKey === toDate).length > 1) return { ok: false, count: 0, undo: noop };

  const goalData = store.get(goalsAtom);
  const filterClean = input.category?.trim().replace(/^#/, "").toLowerCase() ?? "";
  const lines = sourceDoc.content.split("\n");

  const matched: Array<{
    id: string;
    origLine: string;
    structured: ReturnType<typeof splitTaskLineAlias>;
  }> = [];

  for (const task of sourceDoc.tasks) {
    if (task.checked) continue;
    const idx = lineIndexForOffset(lines, task.from);
    if (idx === -1) continue;
    const origLine = lines[idx];
    const m = /^(\s*[-*]\s\[ \]\s+)(.+)$/.exec(origLine);
    if (!m) continue;

    const cat = task.categoryId ? goalData.categories.find((c) => c.id === task.categoryId) : undefined;
    const goal = task.goalId ? goalData.goals.find((g) => g.id === task.goalId) : undefined;
    if (filterClean) {
      const haystacks = [cat?.name, cat?.alias, goal?.name, goal?.alias, origLine]
        .filter((v): v is string => Boolean(v))
        .map((v) => v.toLowerCase());
      const matchesCategory = haystacks.some((h) => h === filterClean || h.includes(filterClean));
      if (!matchesCategory) continue;
    }

    const alias = resolveAliasForTask(task, goalData);
    const bodyWithoutInlineTag = m[2].replace(/\s+#[^\s#]+$/, "").trim();
    const structured = splitTaskLineAlias(`${bodyWithoutInlineTag}${alias ? ` #${alias}` : ""}`, goalData);
    matched.push({ id: task.id, origLine, structured });
  }

  if (matched.length === 0) return { ok: false, count: 0, undo: noop };

  const existingDest = docs.find((d) => d.dateKey === toDate);
  const destSource: Document = existingDest ?? {
    id: crypto.randomUUID(),
    dateKey: toDate,
    content: "",
    lastModified: Date.now(),
  };
  const existingDestIds = new Set((destSource.tasks ?? []).map((t) => t.id));
  const insertedDest = insertStructuredTasks(
    destSource.content,
    matched.map((item) => item.structured),
    goalData,
  );
  const destBaselineCount = destSource.tasks
    ? destSource.tasks.length
    : parseTasks(destSource.content, tags(goalData)).length;
  const destTasks = reconcile(destSource, insertedDest.content);
  if (destTasks.length !== destBaselineCount + matched.length) return { ok: false, count: 0, undo: noop };
  const destAddedIds = destTasks.filter((t) => !existingDestIds.has(t.id)).map((t) => t.id);

  const removedSrc = removeTasksFromDocumentById(
    sourceDoc,
    matched.map((item) => item.id),
    matched.map((item) => item.origLine),
  );
  if (!removedSrc.changed) return { ok: false, count: 0, undo: noop };

  if (sourceDoc.id === activeDocId && applyLocalContent) {
    if (!applyLocalContent(removedSrc.nextDoc.content, "input.mewRollover")) return { ok: false, count: 0, undo: noop };
  } else {
    store.set(documentsAtom, (latest) =>
      latest.map((d) => (d.id === sourceDoc.id ? removedSrc.nextDoc : d)),
    );
  }

  const destUpdated: Document = {
    ...destSource,
    content: insertedDest.content,
    tasks: destTasks,
    lastModified: Date.now(),
    version: crypto.randomUUID(),
  };
  if (destSource.id === activeDocId && applyLocalContent) {
    applyLocalContent(destUpdated.content, "input.mewRollover");
  } else {
    store.set(documentsAtom, (latest) =>
      existingDest
        ? latest.map((d) => (d.id === destUpdated.id ? destUpdated : d))
        : [...latest, destUpdated],
    );
  }

  const destWasCreated = !existingDest;
  let undone = false;
  return {
    ok: true,
    count: matched.length,
    fromDate,
    toDate,
    categoryLabel: input.category?.trim() || undefined,
    undo: () => {
      if (undone) return false;
      let reverted = false;
      const latestDocs = store.get(documentsAtom);
      const activeNow = latestDocs[store.get(activeDocumentIndexAtom)];

      const liveDest = latestDocs.find((d) => d.id === destSource.id);
      if (liveDest) {
        const res = removeTasksFromDocumentById(
          liveDest,
          destAddedIds,
          insertedDest.insertedTaskLines,
          insertedDest.createdHeaders,
        );
        if (res.changed) {
          reverted = true;
          if (activeNow?.id === liveDest.id && applyLocalContent) {
            applyLocalContent(res.nextDoc.content, "delete.mewUndo");
          } else {
            store.set(documentsAtom, (curr) =>
              curr.flatMap((d) => {
                if (d.id !== liveDest.id) return [d];
                if (destWasCreated && isPageEmptyAfterUndo(res.nextDoc)) return [];
                return [res.nextDoc];
              }),
            );
          }
        }
      }

      const refreshedDocs = store.get(documentsAtom);
      const liveSrc = refreshedDocs.find((d) => d.id === sourceDoc.id);
      if (liveSrc) {
        const restored = insertStructuredTasks(
          liveSrc.content,
          matched.map((item) => item.structured),
          goalData,
        );
        const restoredTasks = reconcile(liveSrc, restored.content);
        if (activeNow?.id === liveSrc.id && applyLocalContent) {
          applyLocalContent(restored.content, "delete.mewUndo");
        } else {
          store.set(documentsAtom, (curr) =>
            curr.map((d) =>
              d.id === liveSrc.id
                ? {
                    ...d,
                    content: restored.content,
                    tasks: restoredTasks,
                    lastModified: Date.now(),
                    version: crypto.randomUUID(),
                  }
                : d,
            ),
          );
        }
        reverted = true;
      }

      if (reverted) undone = true;
      return reverted;
    },
  };
}

function queryMatchesBlockClock(queryLower: string, startMin: number): boolean {
  const h24 = Math.floor(startMin / 60);
  const m = startMin % 60;
  const h12 = h24 % 12 || 12;
  const suffix = h24 < 12 ? "am" : "pm";
  const mPad = String(m).padStart(2, "0");
  const patterns = [
    `${String(h24).padStart(2, "0")}:${mPad}`,
    `${h12}:${mPad}${suffix}`,
    `${h12}:${mPad} ${suffix}`,
    ...(m === 0 ? [`${h12}${suffix}`, `${h12} ${suffix}`] : []),
  ];
  return patterns.some((p) => queryLower.includes(p));
}

export type RescheduleCalendarBlockResult = {
  ok: boolean;
  ambiguous?: boolean;
  title?: string;
  date?: string;
  timeLabel?: string;
  undo: () => Promise<boolean>;
};

/**
 * Moves a standalone Calendar block to a new time/date (falling back cleanly to
 * `rescheduleTaskFromMew` if the block lives as a timed paper task), with 1-tap Undo.
 */
export async function rescheduleCalendarBlockFromMew(
  input: { query: string; date?: string | null; start: string; end?: string | null },
  activeDocId: string,
  applyLocalContent?: (nextContent: string, userEvent?: string) => boolean,
): Promise<RescheduleCalendarBlockResult> {
  const noop = async () => false;
  const query = input.query.trim();
  const nextStart = parseHHMMToMinutes(input.start);
  if (!query || !Number.isFinite(nextStart)) return { ok: false, undo: noop };

  const today = dateKey(new Date());
  const queryLower = query.toLowerCase();
  const terms = (queryLower.match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (w) => !["my", "the", "a", "at", "pm", "am", "block", "calendar", "session", "today", "tomorrow"].includes(w),
  );

  try {
    const db = await openCalendarDB();
    let allBlocks: Block[] = [];
    try {
      allBlocks = await db.getAll("blocks");
    } finally {
      db.close();
    }

    const scoreMatch = (b: Block) => {
      const titleLower = (b.title ?? "").toLowerCase();
      const clockHit = queryMatchesBlockClock(queryLower, b.start);
      const nonDigitTerms = terms.filter((t) => !/^\d+$/.test(t));
      const titleHit =
        nonDigitTerms.length > 0 && nonDigitTerms.every((t) => titleLower.includes(t));
      if (titleHit && clockHit) return 3;
      if (titleHit) return 2;
      if (clockHit && (nonDigitTerms.length === 0 || nonDigitTerms.every((t) => titleLower.includes(t)))) return 2;
      if (clockHit) return 1;
      return 0;
    };

    const upcoming = allBlocks.filter((b) => b.date >= today);
    const pool = upcoming.length > 0 ? upcoming : allBlocks;
    const scored = pool
      .map((b) => ({ block: b, score: scoreMatch(b) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.block.date.localeCompare(b.block.date));

    if (scored.length > 0) {
      const bestScore = scored[0].score;
      const top = scored.filter((item) => item.score === bestScore);
      if (top.length > 1) return { ok: false, ambiguous: true, undo: noop };

      const prevBlock = top[0].block;
      let nextEnd: number;
      if (input.end) {
        const parsedEnd = parseHHMMToMinutes(input.end);
        if (!Number.isFinite(parsedEnd) || parsedEnd === nextStart) return { ok: false, undo: noop };
        nextEnd = parsedEnd < nextStart && parsedEnd < 720 && nextStart >= 720 ? parsedEnd + 1440 : parsedEnd;
      } else {
        const dur = Math.max(15, Math.min(720, prevBlock.end - prevBlock.start));
        nextEnd = Math.min(1439, nextStart + dur);
        if (nextEnd <= nextStart) nextEnd = nextStart + 30;
      }
      if (nextEnd <= nextStart || nextEnd - nextStart > 1440) return { ok: false, undo: noop };

      const nextBlock: Block = stamped({
        ...prevBlock,
        date: validIsoDate(input.date) ?? prevBlock.date,
        start: nextStart,
        end: nextEnd,
      });

      const writeDb = await openCalendarDB();
      try {
        await writeDb.put("blocks", nextBlock);
      } finally {
        writeDb.close();
      }
      if (typeof window !== "undefined") window.dispatchEvent(new Event("sp-calendar-change"));
      notifyLocalSyncChange({
        entityType: "calendar_block",
        entityId: nextBlock.id,
        action: "upsert",
        payload: nextBlock as unknown as Record<string, unknown>,
      });

      let undone = false;
      return {
        ok: true,
        title: nextBlock.title,
        date: nextBlock.date,
        timeLabel: formatMinutesRange12h(nextBlock.start, nextBlock.end),
        undo: async () => {
          if (undone) return false;
          try {
            const undoDb = await openCalendarDB();
            try {
              await undoDb.put("blocks", prevBlock);
            } finally {
              undoDb.close();
            }
            if (typeof window !== "undefined") window.dispatchEvent(new Event("sp-calendar-change"));
            notifyLocalSyncChange({
              entityType: "calendar_block",
              entityId: prevBlock.id,
              action: "upsert",
              payload: prevBlock as unknown as Record<string, unknown>,
            });
            undone = true;
            return true;
          } catch {
            return false;
          }
        },
      };
    }
  } catch {
    // Fall through to paper task reschedule if Calendar IDB is unavailable
  }

  // Fallback: maybe the "block" is actually a timed paper task!
  const taskRes = rescheduleTaskFromMew(input, activeDocId, applyLocalContent);
  if (taskRes.ok) {
    return {
      ok: true,
      title: taskRes.matchedTitle,
      date: taskRes.targetDate ?? undefined,
      timeLabel: taskRes.timeLabel,
      undo: async () => taskRes.undo(),
    };
  }
  return { ok: false, ambiguous: taskRes.ambiguous, undo: noop };
}

export type ApplyDayPlanResult = {
  ok: boolean;
  appliedCount: number;
  undo: () => Promise<boolean>;
};

/**
 * Applies a proposed Day Plan (batch of time blocks) atomically in one tap:
 * 1. Matches EVERY block against open paper tasks (checking both `taskQuery` and `title` with
 *    typo-tolerant fuzzy matching so tasks stay linked to paper with visible inline time pills).
 * 2. Applies all edits on each page in ONE single atomic update based on the live editor text,
 *    preserving all user edits and permanent task IDs.
 * 3. Cleans up any duplicate orphan standalone Calendar blocks matching newly scheduled tasks.
 * 4. Creates standalone Calendar blocks ONLY for genuinely non-task blocks (avoiding duplicates).
 * 5. Returns a surgical batch `undo()` that preserves any lines the user manually edited afterwards.
 */
export async function applyDayPlanFromMew(
  plan: { date?: string | null; blocks: MewPlannedBlock[] },
  activeDocId: string,
  applyLocalContent?: (nextContent: string, userEvent?: string) => boolean,
  readLiveContent?: () => string | null,
): Promise<ApplyDayPlanResult> {
  const store = getDefaultStore();
  const today = dateKey(new Date());
  const planDate = validIsoDate(plan.date) ?? today;
  const liveActiveText = readLiveContent?.();
  const docs = store
    .get(documentsAtom)
    .map((d) => (d.id === activeDocId ? hydrateDocWithLiveContent(d, liveActiveText) : d));

  const claimedTaskIds = new Set<string>();
  const undos: Array<() => Promise<boolean> | boolean> = [];
  let appliedCount = 0;

  type PlannedLineEdit = {
    taskId: string;
    lineIdx: number;
    origLine: string;
    updatedLine: string;
    cleanTitle: string;
    needsScheduleDate: boolean;
  };
  const pageEdits = new Map<string, { doc: Document; edits: PlannedLineEdit[] }>();
  const standaloneQueue: MewPlannedBlock[] = [];
  const scheduledTaskTitles: string[] = [];

  for (const item of plan.blocks.slice(0, 16)) {
    const startMin = parseHHMMToMinutes(item.start);
    const rawEnd = parseHHMMToMinutes(item.end);
    if (!Number.isFinite(startMin) || !Number.isFinite(rawEnd) || startMin === rawEnd) continue;
    const endMin = rawEnd < startMin && rawEnd < 720 && startMin >= 720 ? rawEnd + 1440 : rawEnd;
    if (endMin <= startMin || endMin - startMin > 1440) continue;

    // Try matching open paper task using taskQuery first, then block title!
    let matched: Candidate | undefined;
    for (const candidateQuery of [item.taskQuery?.trim(), item.title?.trim()]) {
      if (!candidateQuery) continue;
      const hits = findOpenTaskCandidates(docs, activeDocId, today, candidateQuery, claimedTaskIds);
      if (hits.length === 1) {
        matched = hits[0];
        break;
      }
      if (hits.length > 1) {
        // Prefer active page when multiple pages carry an identical title
        const onActive = hits.filter((h) => h.page === activeDocId);
        if (onActive.length === 1) {
          matched = onActive[0];
          break;
        }
      }
    }

    if (matched) {
      const sourceDoc = docs.find((d) => d.id === matched.page);
      const task = sourceDoc?.tasks?.find((t) => t.id === matched.id);
      if (sourceDoc && task) {
        const lines = sourceDoc.content.split("\n");
        const idx = lineIndexForOffset(lines, task.from);
        const origLine = idx >= 0 ? lines[idx] : "";
        const prefixMatch = /^(\s*[-*]\s\[ \]\s+)(.+)$/.exec(origLine);
        if (idx >= 0 && prefixMatch) {
          const inlineTagMatch = prefixMatch[2].match(/\s+#([^\s#]+)$/);
          const rawBodyWithoutTag = inlineTagMatch
            ? prefixMatch[2].slice(0, inlineTagMatch.index).trim()
            : prefixMatch[2].trim();
          const cleanTitle = (timeRange(rawBodyWithoutTag)?.title ?? rawBodyWithoutTag).trim();
          if (cleanTitle) {
            claimedTaskIds.add(task.id);
            scheduledTaskTitles.push(cleanTitle);
            const timeSuffix = ` ${formatMinutesToAtClock(startMin)} - ${formatMinutesToAtClock(endMin)}`;
            const updatedLine = `${prefixMatch[1]}${cleanTitle}${timeSuffix}${inlineTagMatch ? inlineTagMatch[0] : ""}`;
            const needsScheduleDate = sourceDoc.dateKey !== planDate;
            const bucket = pageEdits.get(sourceDoc.id) ?? { doc: sourceDoc, edits: [] };
            bucket.edits.push({
              taskId: task.id,
              lineIdx: idx,
              origLine,
              updatedLine,
              cleanTitle,
              needsScheduleDate,
            });
            pageEdits.set(sourceDoc.id, bucket);
            continue;
          }
        }
      }
    }

    standaloneQueue.push(item);
  }

  // Phase 2: Apply ONE single atomic edit per affected page so earlier edits never get overwritten!
  for (const [docId, { doc, edits }] of pageEdits) {
    const workingLines = doc.content.split("\n");
    const changedEdits: PlannedLineEdit[] = [];
    const prevScheduleDates: Record<string, string | undefined> = {};
    const scheduleDatePatch: Record<string, string> = {};

    for (const edit of edits) {
      if (edit.needsScheduleDate) {
        prevScheduleDates[edit.taskId] = doc.scheduleDates?.[edit.taskId];
        scheduleDatePatch[edit.taskId] = planDate;
      }
      if (workingLines[edit.lineIdx] !== edit.updatedLine) {
        workingLines[edit.lineIdx] = edit.updatedLine;
        changedEdits.push(edit);
      }
      appliedCount++;
    }

    const nextContent = workingLines.join("\n");
    const hasSchedulePatch = Object.keys(scheduleDatePatch).length > 0;
    if (changedEdits.length > 0 || hasSchedulePatch) {
      // Preserve every original task's permanent ID by line index (line count is unchanged!)
      const origLineToTaskId = new Map<number, string>();
      const origLines = doc.content.split("\n");
      for (const t of doc.tasks ?? []) {
        const lIdx = lineIndexForOffset(origLines, t.from);
        if (lIdx !== -1) origLineToTaskId.set(lIdx, t.id);
      }
      const mapPreservedIds = (reconciled: ReturnType<typeof reconcile>, text: string) => {
        const nextLines = text.split("\n");
        return reconciled.map((t) => {
          const lIdx = lineIndexForOffset(nextLines, t.from);
          const preserved = lIdx !== -1 ? origLineToTaskId.get(lIdx) : undefined;
          return preserved ? { ...t, id: preserved } : t;
        });
      };

      const nextScheduleDates = hasSchedulePatch
        ? { ...(doc.scheduleDates ?? {}), ...scheduleDatePatch }
        : doc.scheduleDates;

      // Heal any stale retainedBlocks on this page that fuzzy-match tasks we are scheduling now
      let cleanedRetained = doc.retainedBlocks;
      let prunedRetained = false;
      if (doc.retainedBlocks && Object.keys(doc.retainedBlocks).length > 0) {
        const nextRetained: Record<string, Block> = {};
        for (const [rk, rb] of Object.entries(doc.retainedBlocks)) {
          const dup = edits.some((e) => fuzzyTaskMatchScore(rb.title ?? "", e.cleanTitle) >= 0.62);
          if (dup) {
            prunedRetained = true;
            continue;
          }
          nextRetained[rk] = rb;
        }
        if (prunedRetained) {
          cleanedRetained = Object.keys(nextRetained).length ? nextRetained : undefined;
        }
      }

      if (docId === activeDocId && applyLocalContent && changedEdits.length > 0) {
        // Seed scheduleDates & healed retainedBlocks first so updatePaper preserves them during CodeMirror dispatch
        if (hasSchedulePatch || prunedRetained) {
          store.set(documentsAtom, (latest) =>
            latest.map((d) =>
              d.id === docId ? { ...d, scheduleDates: nextScheduleDates, retainedBlocks: cleanedRetained } : d,
            ),
          );
        }
        const ok = applyLocalContent(nextContent, "input.mewDayPlan");
        if (!ok) {
          // Fallback to atom write if editor view wasn't mounted
          const nextTasks = mapPreservedIds(reconcile(doc, nextContent), nextContent);
          store.set(documentsAtom, (latest) =>
            latest.map((d) =>
              d.id === docId
                ? {
                    ...d,
                    content: nextContent,
                    tasks: nextTasks,
                    scheduleDates: nextScheduleDates,
                    retainedBlocks: cleanedRetained,
                    lastModified: Date.now(),
                    version: crypto.randomUUID(),
                  }
                : d,
            ),
          );
        }
      } else {
        const nextTasks = mapPreservedIds(reconcile(doc, nextContent), nextContent);
        store.set(documentsAtom, (latest) =>
          latest.map((d) =>
            d.id === docId
              ? {
                  ...d,
                  content: nextContent,
                  tasks: nextTasks,
                  scheduleDates: nextScheduleDates,
                  retainedBlocks: cleanedRetained,
                  lastModified: Date.now(),
                  version: crypto.randomUUID(),
                }
              : d,
          ),
        );
      }

      if (changedEdits.length > 0 || hasSchedulePatch) {
        undos.push(() => {
          const latestDocs = store.get(documentsAtom);
          const activeNow = latestDocs[store.get(activeDocumentIndexAtom)];
          const rawLive = latestDocs.find((d) => d.id === docId);
          if (!rawLive) return false;
          const liveDoc =
            rawLive.id === activeDocId ? hydrateDocWithLiveContent(rawLive, readLiveContent?.()) : rawLive;
          const liveLines = liveDoc.content.split("\n");
          let anyLineReverted = false;

          for (const edit of changedEdits) {
            let targetIdx = -1;
            const liveTask = liveDoc.tasks?.find((t) => t.id === edit.taskId);
            if (liveTask) targetIdx = lineIndexForOffset(liveLines, liveTask.from);
            if (targetIdx === -1) targetIdx = liveLines.indexOf(edit.updatedLine);
            // Surgical guard: NEVER clobber a line the user manually edited after applying the plan
            if (targetIdx !== -1 && liveLines[targetIdx] === edit.updatedLine) {
              liveLines[targetIdx] = edit.origLine;
              anyLineReverted = true;
            }
          }

          if (!anyLineReverted && !hasSchedulePatch) return false;
          const restoredContent = liveLines.join("\n");
          const restoredScheduleDates = hasSchedulePatch
            ? (() => {
                const copy = { ...(liveDoc.scheduleDates ?? {}) };
                for (const [tid, prevDate] of Object.entries(prevScheduleDates)) {
                  if (prevDate === undefined) delete copy[tid];
                  else copy[tid] = prevDate;
                }
                return Object.keys(copy).length ? copy : undefined;
              })()
            : liveDoc.scheduleDates;

          if (activeNow?.id === docId && applyLocalContent && anyLineReverted) {
            if (hasSchedulePatch) {
              store.set(documentsAtom, (curr) =>
                curr.map((d) => (d.id === docId ? { ...d, scheduleDates: restoredScheduleDates } : d)),
              );
            }
            return applyLocalContent(restoredContent, "delete.mewUndo");
          }
          const restoredTasks = mapPreservedIds(reconcile(liveDoc, restoredContent), restoredContent);
          store.set(documentsAtom, (curr) =>
            curr.map((d) =>
              d.id === docId
                ? {
                    ...d,
                    content: restoredContent,
                    tasks: restoredTasks,
                    scheduleDates: restoredScheduleDates,
                    lastModified: Date.now(),
                    version: crypto.randomUUID(),
                  }
                : d,
            ),
          );
          return true;
        });
      }
    }
  }

  // Phase 3: Remove any duplicate orphan standalone Calendar blocks on `planDate` that match newly scheduled tasks
  let existingStandaloneOnDate: Block[] = [];
  try {
    const db = await openCalendarDB();
    try {
      existingStandaloneOnDate = (await db.getAll("blocks")).filter((b) => b.date === planDate && !b.taskId);
    } finally {
      db.close();
    }
  } catch {
    existingStandaloneOnDate = [];
  }

  if (scheduledTaskTitles.length > 0 && existingStandaloneOnDate.length > 0) {
    const toRemove = existingStandaloneOnDate.filter((b) =>
      scheduledTaskTitles.some((taskTitle) => fuzzyTaskMatchScore(b.title ?? "", taskTitle) >= 0.62),
    );
    if (toRemove.length > 0) {
      try {
        const db = await openCalendarDB();
        try {
          for (const orphan of toRemove) await db.delete("blocks", orphan.id);
        } finally {
          db.close();
        }
        if (typeof window !== "undefined") window.dispatchEvent(new Event("sp-calendar-change"));
        for (const orphan of toRemove) {
          notifyLocalSyncChange({
            entityType: "calendar_block",
            entityId: orphan.id,
            action: "delete",
            payload: { id: orphan.id },
          });
        }
        undos.push(async () => {
          try {
            const restoreDb = await openCalendarDB();
            try {
              for (const orphan of toRemove) await restoreDb.put("blocks", orphan);
            } finally {
              restoreDb.close();
            }
            if (typeof window !== "undefined") window.dispatchEvent(new Event("sp-calendar-change"));
            for (const orphan of toRemove) {
              notifyLocalSyncChange({
                entityType: "calendar_block",
                entityId: orphan.id,
                action: "upsert",
                payload: orphan as unknown as Record<string, unknown>,
              });
            }
            return true;
          } catch {
            return false;
          }
        });
        existingStandaloneOnDate = existingStandaloneOnDate.filter(
          (b) => !toRemove.some((r) => r.id === b.id),
        );
      } catch {
        // Ignore IDB cleanup failures
      }
    }
  }

  // Phase 4: Create standalone blocks ONLY for genuinely non-task items (skipping exact duplicates)
  for (const item of standaloneQueue) {
    const startMin = parseHHMMToMinutes(item.start);
    const rawEnd = parseHHMMToMinutes(item.end);
    const endMin = rawEnd < startMin && rawEnd < 720 && startMin >= 720 ? rawEnd + 1440 : rawEnd;
    const alreadyExists = existingStandaloneOnDate.some(
      (b) => b.start === startMin && b.end === endMin && fuzzyTaskMatchScore(b.title ?? "", item.title) >= 0.75,
    );
    if (alreadyExists) {
      appliedCount++;
      continue;
    }
    const blockRes = await createCalendarBlockFromMew({
      title: item.title,
      date: planDate,
      start: item.start,
      end: item.end,
    });
    if (blockRes.ok) {
      appliedCount++;
      undos.push(blockRes.undo);
    }
  }

  let undone = false;
  return {
    ok: appliedCount > 0,
    appliedCount,
    undo: async () => {
      if (undone || undos.length === 0) return false;
      let anyReverted = false;
      for (let i = undos.length - 1; i >= 0; i--) {
        const res = await undos[i]();
        if (res) anyReverted = true;
      }
      if (anyReverted) undone = true;
      return anyReverted;
    },
  };
}

export type SaveReflectionResult = {
  ok: boolean;
  date?: string;
  undo: () => boolean;
};

/**
 * Writes a concise 2–4 line Evening Muhasabah reflection onto today's (or specified) daily page
 * ONLY after explicit user confirmation, with surgical 1-tap Undo that preserves later edits.
 */
export function saveReflectionFromMew(
  input: {
    date?: string | null;
    wins?: string[];
    lesson?: string | null;
    tomorrowIntention?: string | null;
    text?: string | null;
  },
  activeDocId: string,
  applyLocalContent?: (nextContent: string, userEvent?: string) => boolean,
): SaveReflectionResult {
  const noop = () => false;
  const lines: string[] = [];
  const cleanWins = (input.wins ?? [])
    .map((w) => w.replace(/\s+/g, " ").trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 4);
  const cleanLesson = input.lesson?.replace(/\s+/g, " ").trim().slice(0, 180) || "";
  const cleanTomorrow = input.tomorrowIntention?.replace(/\s+/g, " ").trim().slice(0, 180) || "";
  const cleanText = input.text?.replace(/\r\n/g, "\n").trim().slice(0, 400) || "";

  if (cleanWins.length) lines.push(`- Wins: ${cleanWins.join("; ")}`);
  if (cleanLesson) lines.push(`- Reflection: ${cleanLesson}`);
  if (cleanTomorrow) lines.push(`- Tomorrow's niyyah: ${cleanTomorrow}`);
  if (lines.length === 0 && cleanText) {
    for (const part of cleanText.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 4)) {
      lines.push(part.startsWith("-") ? part : `- ${part}`);
    }
  }
  if (lines.length === 0) return { ok: false, undo: noop };

  const blockText = `### Muhasabah\n${lines.join("\n")}`;
  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
  const targetDate = validIsoDate(input.date) ?? dateKey(new Date());

  if (
    store.get(trashedDocumentsAtom).some((p) => p.dateKey === targetDate) &&
    !docs.some((p) => p.dateKey === targetDate)
  ) {
    return { ok: false, undo: noop };
  }

  const existing = docs.find((d) => !d.trashedAt && d.dateKey === targetDate);
  const targetDoc: Document = existing ?? {
    id: crypto.randomUUID(),
    dateKey: targetDate,
    content: "",
    lastModified: Date.now(),
  };
  const trimmed = targetDoc.content.replace(/\s+$/, "");
  const separator = trimmed.length > 0 ? "\n\n" : "";
  const insertedSegment = `${separator}${blockText}`;
  const nextContent = `${trimmed}${insertedSegment}`;
  const nextTasks = reconcile(targetDoc, nextContent);

  if (targetDoc.id === activeDocId && applyLocalContent) {
    if (!applyLocalContent(nextContent, "input.mewReflection")) return { ok: false, undo: noop };
  } else {
    const updated: Document = {
      ...targetDoc,
      content: nextContent,
      tasks: nextTasks,
      lastModified: Date.now(),
      version: crypto.randomUUID(),
    };
    store.set(documentsAtom, (latest) =>
      existing ? latest.map((d) => (d.id === updated.id ? updated : d)) : [...latest, updated],
    );
  }

  const wasCreated = !existing;
  let undone = false;
  return {
    ok: true,
    date: targetDate,
    undo: () => {
      if (undone) return false;
      const latestDocs = store.get(documentsAtom);
      const activeNow = latestDocs[store.get(activeDocumentIndexAtom)];
      const liveDoc = latestDocs.find((d) => d.id === targetDoc.id);
      if (!liveDoc) return false;

      const idx = liveDoc.content.lastIndexOf(blockText);
      if (idx === -1) return false;
      const before = liveDoc.content.slice(0, idx).replace(/\n+$/, "");
      const after = liveDoc.content.slice(idx + blockText.length).replace(/^\n+/, "");
      const revertedContent = before && after ? `${before}\n\n${after}` : `${before}${after}`;

      if (activeNow?.id === liveDoc.id && applyLocalContent) {
        if (!applyLocalContent(revertedContent, "delete.mewUndo")) return false;
      } else {
        const revertedTasks = reconcile(liveDoc, revertedContent);
        const nextDoc: Document = {
          ...liveDoc,
          content: revertedContent,
          tasks: revertedTasks,
          lastModified: Date.now(),
          version: crypto.randomUUID(),
        };
        store.set(documentsAtom, (curr) =>
          curr.flatMap((d) => {
            if (d.id !== liveDoc.id) return [d];
            if (wasCreated && isPageEmptyAfterUndo(nextDoc)) return [];
            return [nextDoc];
          }),
        );
      }
      undone = true;
      return true;
    },
  };
}

export type MewContextSpark = {
  text: string;
  prompt: string;
  accent: "focus" | "prayer" | "evening" | "fitness" | "default";
};

/**
 * Builds one quiet, high-signal tappable context line to display inside Mew Pill when fresh
 * (`turns.length === 0`). Returns `null` when nothing notable is worth surfacing.
 */
export function buildMewContextSpark(now = new Date()): MewContextSpark | null {
  const store = getDefaultStore();
  const today = dateKey(now);
  const hour = now.getHours();
  const minuteNow = hour * 60 + now.getMinutes();

  // 1. Live Focus timer takes priority
  try {
    const session = getFocusController().getSnapshot().session;
    if (session && (session.status === "running" || session.status === "paused")) {
      const rem = Math.max(1, Math.round(computeRemainingMs(session, now.getTime()) / 60000));
      const stateWord = session.status === "paused" ? "paused" : `${rem}m left`;
      return {
        text: `Focus ${stateWord}${session.taskTitle ? ` · ${session.taskTitle.slice(0, 26)}` : ""}`,
        prompt: "How is my focus session going?",
        accent: "focus",
      };
    }
  } catch {
    // Ignore when focus controller is unavailable
  }

  const docs = store.get(documentsAtom).filter((d) => !d.trashedAt);
  const todayTasks = docs.flatMap((p) =>
    (p.tasks ?? [])
      .filter((t) => (p.scheduleDates?.[t.id] ?? p.dateKey) === today)
      .map((t) => ({ checked: t.checked, title: t.title })),
  );
  const openToday = todayTasks
    .filter((t) => !t.checked)
    .sort((a, b) => (timeRange(a.title)?.start ?? 2000) - (timeRange(b.title)?.start ?? 2000));
  const doneToday = todayTasks.filter((t) => t.checked).length;

  // 2. Evening Muhasabah prompt (7 PM – 11:59 PM) when there's real activity today
  if (hour >= 19 && (doneToday > 0 || openToday.length > 0)) {
    const parts = [];
    if (doneToday > 0) parts.push(`${doneToday} done`);
    if (openToday.length > 0) parts.push(`${openToday.length} open`);
    return {
      text: `Evening · ${parts.join(", ")} · Start muhasabah`,
      prompt: "Let's do muhasabah",
      accent: "evening",
    };
  }

  // 3. Opt-in upcoming prayer within 90 minutes
  const prayerPrefs = store.get(prayerPrefsAtom);
  if (prayerPrefs.enabled) {
    const daily = computeDailyPrayerTimes(prayerPrefs, today);
    const next = nextUpcomingPrayer(daily, minuteNow);
    if (next && next.minute - minuteNow <= 90) {
      const clock12 = formatPrayerClock12h(next.time);
      return {
        text: `${next.name} at ${clock12}${openToday.length > 0 ? ` · ${openToday.length} open today` : ""}`,
        prompt: `Help me plan around ${next.name} at ${clock12}`,
        accent: "prayer",
      };
    }
  }

  // 4. Next timed task block today
  const nextTimed = openToday.find((t) => {
    const r = timeRange(t.title);
    return r && r.start > minuteNow;
  });
  if (nextTimed) {
    const r = timeRange(nextTimed.title)!;
    const h = Math.floor(r.start / 60);
    const m = r.start % 60;
    const clock12 = `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""} ${h < 12 ? "AM" : "PM"}`;
    const shortTitle = r.title.replace(/\s+#[^\s]+$/, "").trim().slice(0, 24);
    return {
      text: `${openToday.length} open · Next: ${shortTitle} ${clock12}`,
      prompt: "Review my schedule and what I should tackle next",
      accent: "default",
    };
  }

  // 5. Open tasks today -> quick "Plan my day" spark
  if (openToday.length > 0) {
    return {
      text: `${openToday.length} open today · Plan my day`,
      prompt: "Plan my day around my open tasks with 15-minute buffers",
      accent: "default",
    };
  }

  // 6. Recent fitness highlight
  const fitnessSnap = buildMewFitnessSnapshot(store.get(fitnessAtom), today);
  if (fitnessSnap && (fitnessSnap.todayCalories > 0 || fitnessSnap.topLifts.length > 0)) {
    const top = fitnessSnap.topLifts[0];
    const detail =
      fitnessSnap.todayCalories > 0
        ? `${fitnessSnap.todayCalories} kcal today`
        : top.deltaLbs && top.deltaLbs > 0
          ? `${top.exercise} +${top.deltaLbs} lbs`
          : `${top.exercise} ${top.latestLbs} lbs`;
    return {
      text: `${detail} · Review fitness`,
      prompt: "How is my gym and calorie progress going?",
      accent: "fitness",
    };
  }

  return null;
}

const LOCAL_PLAN_QUERY_RE =
  /\b(plan\s+(?:out\s+)?my\s+(?:day|afternoon|morning|evening|tomorrow|schedule)|(?:add|make|create|set\s+up|build)\s+(?:the\s+|my\s+)?(?:focus|focal|time)\s*blocks\b|time[- ]?block\s+(?:my\s+)?(?:day|afternoon|morning|evening|tasks)|schedule\s+(?:all\s+)?my\s+(?:open\s+)?tasks)\b/i;

const LOCAL_PLAN_REPLY_RE =
  /\b(mapped out your day|set up your (?:daytime )?focus blocks|scheduled your (?:day|tasks|focus blocks)|built your day plan|laid out your day)\b/i;

export function shouldSynthesizeLocalDayPlan(transcript: string, reply?: string): boolean {
  return LOCAL_PLAN_QUERY_RE.test(transcript) || (Boolean(reply) && LOCAL_PLAN_REPLY_RE.test(reply!));
}

/**
 * Deterministic client-side salah-aware day-plan synthesizer used as a guaranteed fallback
 * if the LLM ever replies that it mapped/set up focus blocks without emitting `plan_day_blocks`.
 */
export function buildLocalDayPlanFromWorkspace(
  planDate: string,
  activeDocId: string,
  queryText?: string,
  readLiveContent?: () => string | null,
  now = new Date(),
): { date: string; blocks: MewPlannedBlock[] } | null {
  const store = getDefaultStore();
  const liveText = readLiveContent?.();
  const docs = store
    .get(documentsAtom)
    .filter((d) => !d.trashedAt)
    .map((d) => (d.id === activeDocId ? hydrateDocWithLiveContent(d, liveText) : d));
  const goalData = store.get(goalsAtom);
  const activeDoc = docs.find((d) => d.id === activeDocId) ?? docs.find((d) => d.dateKey === planDate);
  if (!activeDoc) return null;

  const rawTasks = (activeDoc.tasks ?? [])
    .filter((t) => !t.checked && t.title.trim())
    .map((t) => ({
      title: (timeRange(t.title)?.title ?? t.title).replace(/\s+#[^\s#]+$/, "").trim(),
      alias: (
        goalData.goals.find((g) => g.id === t.goalId) ?? goalData.categories.find((c) => c.id === t.categoryId)
      )?.alias,
    }))
    .filter((t) => t.title.length > 0)
    .slice(0, 16);

  if (rawTasks.length === 0) return null;

  const prayerPrefs = store.get(prayerPrefsAtom);
  const prayerSched = prayerPrefs.enabled ? computeDailyPrayerTimes(prayerPrefs, planDate) : null;
  const busy: Array<{ start: number; end: number }> = [];
  if (prayerSched) {
    busy.push(
      { start: prayerSched.minutes.fajr, end: prayerSched.minutes.fajr + 20 },
      { start: prayerSched.minutes.dhuhr, end: prayerSched.minutes.dhuhr + 45 },
      { start: prayerSched.minutes.asr, end: prayerSched.minutes.asr + 20 },
      { start: prayerSched.minutes.maghrib, end: prayerSched.minutes.maghrib + 25 },
      { start: prayerSched.minutes.isha, end: prayerSched.minutes.isha + 20 },
    );
  }

  const round5 = (m: number) => Math.ceil(m / 5) * 5;
  const toHHMM = (m: number) => {
    const c = Math.max(0, Math.min(23 * 60 + 59, Math.round(m)));
    return `${String(Math.floor(c / 60)).padStart(2, "0")}:${String(c % 60).padStart(2, "0")}`;
  };
  const isTahajjud = (title: string) => /\b(tahaj+ud|thaj+ud|qiyam)\b/i.test(title);
  const isGym = (title: string, alias?: string) =>
    (alias ?? "").toLowerCase() === "gym" || /\b(walk(?:ing)?|steps|gym|workout|run|lift|cardio)\b/i.test(title);
  const isQuick = (title: string) =>
    /\b(email|reach out|message|dm|call|update|follow up|reply|check|submit|send)\b/i.test(title) &&
    !/\b(\d{2,}\s*(?:jobs|roles|applications))\b/i.test(title);
  const estDur = (title: string, alias?: string) => {
    const l = title.toLowerCase();
    if (isTahajjud(l)) return 30;
    if (isGym(l, alias)) return 50;
    if (/\b(20|15|10)\s*(?:jobs|roles|applications)\b/.test(l)) return 90;
    if (/\b(apply\s+to\s+universit|roadmap|study|deep\s*work|project|build)\b/.test(l)) return 65;
    if (/\b(leetcode|dsa|algorithm|revise|revising|coding|practice)\b/.test(l)) return 60;
    if (/\b(\d+\s*outreach|outreach\s+emails)\b/.test(l)) return 45;
    if (isQuick(l)) return 25;
    if (/\b(apply|application)\b/.test(l)) return 40;
    return 45;
  };
  const rankOf = (title: string, alias?: string) => {
    const l = title.toLowerCase();
    const c = (alias ?? "").toLowerCase();
    if (isTahajjud(l)) return 0;
    if (c === "deen" || /\b(quran|zikr|dhikr|dua)\b/.test(l)) return 1;
    if (/\b(20|15|10)\s*(?:jobs|roles)\b/.test(l)) return 2;
    if (c === "career" || /\b(apply|outreach|reach out|email|university|application|founder)\b/.test(l)) return 3;
    if (isGym(l, alias)) return 5;
    return 4;
  };

  const nowMin = now.getHours() * 60 + now.getMinutes();
  const explicit = (queryText ?? "").toLowerCase().match(
    /\b(?:wake(?: up)?|start(?:ing)?|from)\s+(?:at\s+|around\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i,
  );
  let defaultStart =
    nowMin >= 6 * 60 && nowMin < 20 * 60 ? round5(Math.max(nowMin + 10, 7 * 60)) : 9 * 60;
  if (explicit) {
    const h = (Number(explicit[1]) % 12) + (explicit[3].toLowerCase() === "pm" ? 12 : 0);
    defaultStart = h * 60 + Number(explicit[2] ?? 0);
  } else if (/\bafter\s+fajr\b/i.test(queryText ?? "") && prayerSched) {
    defaultStart = round5(prayerSched.minutes.fajr + 25);
  }
  if (!prayerSched && defaultStart < 12 * 60) {
    busy.push({ start: 12 * 60 + 30, end: 13 * 60 + 10 });
  }

  const blocks: MewPlannedBlock[] = [];
  const placed = new Set<number>();
  const canPreFajr = nowMin < 5 * 60 + 15 || nowMin >= 21 * 60;
  if (canPreFajr) {
    rawTasks.forEach((t, i) => {
      if (!isTahajjud(t.title)) return;
      const endMin = prayerSched ? Math.max(4 * 60 + 30, prayerSched.minutes.fajr - 5) : 5 * 60 + 35;
      const startMin = Math.max(4 * 60, endMin - 30);
      blocks.push({ title: t.title, taskQuery: t.title, start: toHHMM(startMin), end: toHHMM(endMin) });
      busy.push({ start: startMin, end: endMin + 5 });
      placed.add(i);
    });
  }

  const remaining = rawTasks
    .map((task, idx) => ({ task, idx, rank: rankOf(task.title, task.alias) }))
    .filter((x) => !placed.has(x.idx))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx);

  const dayEnd = 22 * 60 + 30;
  const totalEst = remaining.reduce((acc, r) => acc + estDur(r.task.title, r.task.alias), 0);
  const tight = totalEst + remaining.length * 15 > Math.max(120, dayEnd - defaultStart - 120);
  let cursor = defaultStart;

  for (const { task } of remaining) {
    const base = estDur(task.title, task.alias);
    const dur = tight && base > 45 ? Math.max(40, base - 15) : base;
    const buf = tight && isQuick(task.title) ? 5 : tight ? 10 : 15;
    const findSlot = (d: number) => {
      let c = round5(cursor);
      while (c + d <= dayEnd) {
        const e = c + d;
        const hit = busy.find((b) => b.start < e && c < b.end);
        if (!hit) return { start: c, end: e };
        c = round5(hit.end + 5);
      }
      return null;
    };
    const slot = findSlot(dur) ?? (dur > 30 ? findSlot(25) : null);
    if (!slot) continue;
    blocks.push({ title: task.title, taskQuery: task.title, start: toHHMM(slot.start), end: toHHMM(slot.end) });
    busy.push({ start: slot.start, end: slot.end });
    cursor = round5(slot.end + buf);
  }

  blocks.sort((a, b) => a.start.localeCompare(b.start));
  return blocks.length > 0 ? { date: planDate, blocks } : null;
}
