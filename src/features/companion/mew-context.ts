import { getDefaultStore } from "jotai";
import {
  activeDocumentIndexAtom,
  documentsAtom,
  trashedDocumentsAtom,
  type Document,
} from "../../utils/atoms/multi-document";
import { historicalActivityAtom } from "../goals/historical-activity";
import { goalsAtom, progress } from "../goals/model";
import { reconcile } from "../goals/tasks";
import { dateKey, pageCommands, pageTitle } from "../pages/navigation";
import { registry } from "../modules/registry";
import { timeRange } from "../calendar/schedule";

export type Proposal = {
  title: string;
  alias?: string | null;
  date: string | null;
  start: string | null;
  end: string | null;
};

export type MewViewTarget = "calendar" | "dashboard" | "goals" | "unfinished" | "today" | "focus" | "deepwork";

export type MewAgentAction =
  | { type: "complete_task"; query: string }
  | { type: "open_view"; target: MewViewTarget };

export type Answer = {
  transcript: string;
  reply?: string;
  memory?: string;
  tasks: Proposal[];
  actions?: MewAgentAction[];
  endConversation?: boolean;
  clarification: string | null;
  speechAudioBase64?: string;
  speechMimeType?: string;
  speechProvider?: "fish-audio" | "gemini-tts";
};

export function contextForMew(share: boolean) {
  const now = new Date();
  const today = dateKey(now);
  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
  const activeDoc = docs[store.get(activeDocumentIndexAtom)];
  const guide = {
    commands: Object.entries(registry).map(([name, v]) => [name, ...v.aliases]),
    system: Object.values(pageCommands),
    time: now.toTimeString().slice(0, 5),
    activePage: activeDoc ? pageTitle(activeDoc) : undefined,
  };
  if (!share) return guide;
  const data = store.get(goalsAtom);
  const history = store.get(historicalActivityAtom);
  const categories = data.categories
    .slice(0, 24)
    .map((c) => ({ name: c.name.slice(0, 40), alias: c.alias.slice(0, 36) }));
  const goals = data.goals
    .filter((g) => !g.archived)
    .slice(0, 16)
    .map((g) => ({
      name: g.name.slice(0, 40),
      alias: g.alias.slice(0, 36),
      unit: g.unit.slice(0, 24),
      category: data.categories.find((c) => c.id === g.categoryId)?.alias.slice(0, 36),
      weekly: g.weekly && [progress(g, data, docs, "weekly", now, history), g.weekly],
      monthly: g.monthly && [progress(g, data, docs, "monthly", now, history), g.monthly],
    }));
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
  const older = open.filter((t) => t.date && t.date < today);
  return {
    ...guide,
    activeDate: activeDoc?.dateKey,
    categories,
    goals,
    todayOpen: todays.length,
    todayDone: tasks.filter((t) => t.checked && t.date === today).length,
    olderOpen: older.length,
    undatedOpen: open.filter((t) => !t.date).length,
    upcoming: open
      .filter((t) => t.date && t.date > today)
      .sort((a, b) => a.date!.localeCompare(b.date!))
      .slice(0, 6),
    sample: [...todays.slice(0, 20), ...older.slice(0, 5), ...open.filter((t) => !t.date).slice(0, 3)],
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
      return "@" + (h % 12 || 12) + (m ? ":" + String(m).padStart(2, "0") : "") + (h < 12 ? "am" : "pm");
    };
    title += " " + clock(t.start) + " - " + clock(t.end);
    if (!timeRange(title)) return null;
  }
  return title + (alias ? " #" + alias : "");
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
      lines.map((l) => "- [ ] " + l).join("\n");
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
            d.id === doc.id
              ? { ...origSnapshot, lastModified: Date.now(), version: crypto.randomUUID() }
              : d,
          ),
        );
        return true;
      },
    };
  }

  return { ok: false, undo: noop };
}
