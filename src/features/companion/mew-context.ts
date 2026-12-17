import type { Candidate } from "./coach/resolve";
import { getDefaultStore } from "jotai";
import {
  activeDocumentIndexAtom,
  type Document,
  documentsAtom,
  trashedDocumentsAtom,
} from "../../utils/atoms/multi-document";
import { timeRange } from "../calendar/schedule";
import { buildMewFitnessSnapshot, fitnessAtom } from "../fitness/model";
import { computeElapsedMs, computeRemainingMs, getFocusController } from "../focus/timer-engine";
import { historicalActivityAtom } from "../goals/historical-activity";
import { goalsAtom, progress } from "../goals/model";
import { targetFor } from "../goals/targets";
import { reconcile } from "../goals/tasks";
import { registry } from "../modules/registry";
import { dateKey, pageCommands, pageTitle } from "../pages/navigation";
import { groupMemoriesByBucket, type MemoryBucket, type MewMemoryItem } from "./memory-utils";
import type { retrieve } from "./retrieve";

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

export type MewAgentAction =
  | { type: "complete_task"; query: string }
  | { type: "open_view"; target: MewViewTarget }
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
  | { type: "start_focus"; minutes: number; label?: string }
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
    /\b(lazy|procrastinat\w*|slack\w*|unmotivated|don'?t feel like|skip(?:ping)?\s+(?:today|tomorrow|days?)|review my day|how did i do|what did i (?:do|finish|complete)|hold me accountable|scold me|pattern|missed|what do you remember|do you remember|plan my day|what should i|how am i doing|briefing|overwhelmed|stressed|tired|anxious|calories?|kcal|ate|eaten|protein|workout|lifted|bench|squat|deadlift|pounds|lbs|body\s*weight|weighed|gym progress|weight progression)\b/.test(
      cleaned,
    )
  ) {
    return "coaching";
  }

  if (
    /\b(mark|check\s*off|tick\s*off|complete|completed|finished|done with|cross\s*off)\b/.test(cleaned) &&
    !/\b(add|schedule|create|remind me to|put)\b/.test(cleaned)
  ) {
    return "complete";
  }

  if (
    /\b(add|schedule|create|put|book|block|remind me|remember\s+(?:that|i|my|to|this)|keep in mind|don'?t forget|save.*memory|forget\s+(?:that|my|about))\b/.test(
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
  const sample = [...todays.slice(0, 10), ...older.slice(0, 3), ...open.filter((t) => !t.date).slice(0, 2)];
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
  lines: string[];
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
  fallbackLines: string[],
): { changed: boolean; nextDoc: Document } {
  const lines = doc.content.split("\n");
  const removeIndices = new Set<number>();
  const removedIds = new Set<string>();

  if (doc.tasks && doc.tasks.length > 0 && taskIds.length > 0) {
    for (const id of taskIds) {
      const task = doc.tasks.find((t) => t.id === id);
      if (!task) continue;
      const idx = lineIndexForOffset(lines, task.from);
      if (!fallbackLines.some((line) => lines[idx] === "- [ ] " + line)) continue;
      if (idx !== -1 && !removeIndices.has(idx)) {
        removeIndices.add(idx);
        removedIds.add(id);
      }
    }
  } else if (!doc.tasks && fallbackLines.length > 0) {
    // Only fall back to exact line matching when task ID metadata is absent
    const remaining = fallbackLines.map((l) => `- [ ] ${l}`);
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

  const nextContent = lines.filter((_, idx) => !removeIndices.has(idx)).join("\n");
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
 * and returns a surgical, permanent-ID reversible `undo()` handler that never
 * overwrites or deletes subsequent edits or remote changes.
 */
export function addProposalsWithUndo(
  items: { line: string; date: string | null }[],
  currentId: string,
  add: (s: string) => boolean,
  removeLocalLines?: (lines: string[], ids: string[]) => boolean,
): AddProposalsResult {
  const noop = () => false;
  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
  const current = docs[store.get(activeDocumentIndexAtom)];
  if (!current || current.id !== currentId || !items.length) return { ok: false, undo: noop };
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const key = item.date ?? current.dateKey ?? "";
    if (key && store.get(trashedDocumentsAtom).some((p) => p.dateKey === key) && !docs.some((p) => p.dateKey === key))
      return { ok: false, undo: noop };
    if (docs.filter((p) => key && p.dateKey === key).length > 1) return { ok: false, undo: noop };
    groups.set(key, [...(groups.get(key) ?? []), item.line]);
  }
  const updates: Document[] = [];
  const undoRecords = new Map<string, AddedPageUndoRecord>();
  const local = groups.get(current.dateKey ?? "");
  for (const [date, lines] of groups) {
    const doc = date ? docs.find((d) => d.dateKey === date) : current;
    const source = doc ?? { id: crypto.randomUUID(), dateKey: date, content: "", lastModified: Date.now() };
    const existingIds = new Set((source.tasks ?? []).map((t) => t.id));
    const content =
      source.content +
      (source.content && !source.content.endsWith("\n") ? "\n" : "") +
      lines.map((l) => `- [ ] ${l}`).join("\n");
    const tasks = reconcile(source, content);
    if (tasks.length !== (source.tasks?.length ?? 0) + lines.length) return { ok: false, undo: noop };
    const addedTaskIds = tasks.filter((t) => !existingIds.has(t.id)).map((t) => t.id);
    if (source.id !== current.id) {
      undoRecords.set(source.id, {
        docId: source.id,
        wasCreated: !doc,
        taskIds: addedTaskIds,
        lines: [...lines],
      });
      updates.push({ ...source, content, tasks, lastModified: Date.now(), version: crypto.randomUUID() });
    }
  }
  const beforeLocalIds = new Set((current.tasks ?? []).map((t) => t.id));
  if (local && !add(local.join("\n- [ ] "))) return { ok: false, undo: noop };
  const afterLocalDoc = store.get(documentsAtom).find((d) => d.id === current.id);
  const localAddedTaskIds = local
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
    if (local) {
      const latestDocs = store.get(documentsAtom);
      const activeDoc = latestDocs[store.get(activeDocumentIndexAtom)];
      if (activeDoc?.id === current.id && removeLocalLines) {
        reverted = removeLocalLines(local, localAddedTaskIds) || reverted;
      } else if (localAddedTaskIds.length > 0) {
        store.set(documentsAtom, (latest) =>
          latest.map((doc) => {
            if (doc.id !== current.id) return doc;
            const res = removeTasksFromDocumentById(doc, localAddedTaskIds, local);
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
          const res = removeTasksFromDocumentById(doc, rec.taskIds, rec.lines);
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
