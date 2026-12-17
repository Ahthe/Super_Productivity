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
  | { type: "log_bodyweight"; weightLbs: number; date?: string | null };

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

  const base = {
    intent,
    time: now.toTimeString().slice(0, 5),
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
        weekly: weeklyTarget ? ([progress(g, data, docs, "weekly", now, history), weeklyTarget] as [number, number]) : undefined,
        monthly: monthlyTarget ? ([progress(g, data, docs, "monthly", now, history), monthlyTarget] as [number, number]) : undefined,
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

  const recentDays = pastDatedDocs.slice(0, 5).map((d) => {
    const docTasks = d.tasks ?? [];
    const doneCount = Math.max(
      docTasks.filter((t) => t.checked).length,
      Object.keys(d.completed ?? {}).length,
    );
    const missedList = docTasks
      .filter((t) => !t.checked && t.title.trim())
      .map((t) => t.title.trim().slice(0, 72));
    return {
      date: d.dateKey as string,
      done: doneCount,
      open: missedList.length,
      ...(missedList.length ? { missed: missedList.slice(0, 5) } : {}),
    };
  });

  // Detect tasks repeatedly left unchecked across multiple dated days (including today's still-open tasks)
  const missedDaySets = new Map<string, { label: string; dates: Set<string> }>();
  for (const d of docs) {
    if (d.trashedAt || !d.dateKey || d.dateKey > today) continue;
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
    .filter((g) => g.weekly && daysIntoWeek >= 3 && g.weekly[1] > 0 && g.weekly[0] / g.weekly[1] < (daysIntoWeek / 7) * 0.65)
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
  return {
    ...base,
    activeDate: activeDoc?.dateKey,
    categories,
    goals,
    todayOpen: todays.length,
    todayDone: Math.max(tasks.filter((t) => t.checked && t.date === today).length, todayDoneTasks.length),
    ...(todayDoneTasks.length ? { todayDoneTasks } : {}),
    olderOpen: older.length,
    undatedOpen: open.filter((t) => !t.date).length,
    upcoming: open
      .filter((t) => t.date && t.date > today)
      .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""))
      .slice(0, 6),
    sample: [...todays.slice(0, 20), ...older.slice(0, 5), ...open.filter((t) => !t.date).slice(0, 3)],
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

/**
 * Immediately inserts unambiguous tasks into the active or target dated pages
 * and returns a clean reversible `undo()` handler for 1-tap rollback.
 */
export function addProposalsWithUndo(
  items: { line: string; date: string | null }[],
  currentId: string,
  add: (s: string) => boolean,
  removeLocalLines?: (lines: string[]) => boolean,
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
  const snapshots = new Map<string, Document | null>();
  const local = groups.get(current.dateKey ?? "");
  for (const [date, lines] of groups) {
    const doc = date ? docs.find((d) => d.dateKey === date) : current;
    const source = doc ?? { id: crypto.randomUUID(), dateKey: date, content: "", lastModified: Date.now() };
    const content =
      source.content +
      (source.content && !source.content.endsWith("\n") ? "\n" : "") +
      lines.map((l) => `- [ ] ${l}`).join("\n");
    const tasks = reconcile(source, content);
    if (tasks.length !== (source.tasks?.length ?? 0) + lines.length) return { ok: false, undo: noop };
    if (source.id !== current.id) {
      snapshots.set(source.id, doc ? { ...doc } : null);
      updates.push({ ...source, content, tasks, lastModified: Date.now(), version: crypto.randomUUID() });
    }
  }
  if (local && !add(local.join("\n- [ ] "))) return { ok: false, undo: noop };
  if (updates.length)
    store.set(documentsAtom, (latest) => [
      ...latest.map((doc) => updates.find((u) => u.id === doc.id) ?? doc),
      ...updates.filter((u) => !latest.some((doc) => doc.id === u.id)),
    ]);

  const undo = () => {
    let reverted = false;
    if (local && removeLocalLines) {
      reverted = removeLocalLines(local) || reverted;
    }
    if (updates.length) {
      store.set(documentsAtom, (latest) => {
        const next: Document[] = [];
        for (const doc of latest) {
          if (!snapshots.has(doc.id)) {
            next.push(doc);
            continue;
          }
          const orig = snapshots.get(doc.id);
          if (orig) {
            next.push({ ...orig, lastModified: Date.now(), version: crypto.randomUUID() });
          }
          // If the dated page was freshly created solely for this task, remove it cleanly
          reverted = true;
        }
        return next;
      });
    }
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
 * and marks it completed (`- [x]`), returning a 1-tap Undo handler.
 */
export function completeTaskInWorkspace(
  query: string,
  completeInEditor?: (query: string) => { title: string; undo: () => boolean } | null,
): CompleteTaskResult {
  const noop = () => false;
  const cleaned = query.trim().toLowerCase();
  if (!cleaned) return { ok: false, undo: noop };

  if (completeInEditor) {
    const hit = completeInEditor(cleaned);
    if (hit) {
      window.dispatchEvent(new CustomEvent("sp-task-completed"));
      return { ok: true, matchedTitle: hit.title, undo: hit.undo };
    }
  }

  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
  const today = dateKey(new Date());
  const candidates = docs.filter((d) => !d.trashedAt && d.dateKey === today);
  const terms = cleaned.split(/\s+/).filter((w) => w.length > 1);

  for (const doc of candidates) {
    const lines = doc.content.split("\n");
    const matchIdx = lines.findIndex((line) => {
      const m = /^(\s*[-*]\s)\[ \](\s+)(.+)$/.exec(line);
      if (!m) return false;
      const lower = m[3].toLowerCase();
      return lower.includes(cleaned) || (terms.length > 0 && terms.every((t) => lower.includes(t)));
    });
    if (matchIdx === -1) continue;
    const origLine = lines[matchIdx];
    const nextLines = [...lines];
    nextLines[matchIdx] = origLine.replace(/^(\s*[-*]\s)\[ \]/, "$1[x]");
    const nextContent = nextLines.join("\n");
    const nextTasks = reconcile(doc, nextContent);
    const title = origLine.replace(/^\s*[-*]\s\[ \]\s+/, "").trim();
    const origSnapshot = { ...doc };

    store.set(documentsAtom, (latest) =>
      latest.map((d) =>
        d.id === doc.id
          ? { ...d, content: nextContent, tasks: nextTasks, lastModified: Date.now(), version: crypto.randomUUID() }
          : d,
      ),
    );
    window.dispatchEvent(new CustomEvent("sp-task-completed"));

    return {
      ok: true,
      matchedTitle: title,
      undo: () => {
        store.set(documentsAtom, (latest) =>
          latest.map((d) =>
            d.id === doc.id ? { ...origSnapshot, lastModified: Date.now(), version: crypto.randomUUID() } : d,
          ),
        );
        return true;
      },
    };
  }

  return { ok: false, undo: noop };
}
