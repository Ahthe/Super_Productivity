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
import { dateKey, pageCommands } from "../pages/navigation";
import { registry } from "../modules/registry";
import { timeRange } from "../calendar/schedule";

export type Proposal = {
  title: string;
  alias?: string | null;
  date: string | null;
  start: string | null;
  end: string | null;
};
export type Answer = {
  transcript: string;
  reply?: string;
  memory?: string;
  tasks: Proposal[];
  clarification: string | null;
};

export function contextForMew(share: boolean) {
  const now = new Date();
  const today = dateKey(now);
  const guide = {
    commands: Object.entries(registry).map(([name, v]) => [name, ...v.aliases]),
    system: Object.values(pageCommands),
    time: now.toTimeString().slice(0, 5),
  };
  if (!share) return guide;
  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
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
    activeDate: docs[store.get(activeDocumentIndexAtom)]?.dateKey,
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
  const store = getDefaultStore();
  const docs = store.get(documentsAtom);
  const current = docs[store.get(activeDocumentIndexAtom)];
  if (!current || current.id !== currentId || !items.length) return false;
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const key = item.date ?? current.dateKey ?? "";
    if (key && store.get(trashedDocumentsAtom).some((p) => p.dateKey === key) && !docs.some((p) => p.dateKey === key))
      return false;
    if (docs.filter((p) => key && p.dateKey === key).length > 1) return false;
    groups.set(key, [...(groups.get(key) ?? []), item.line]);
  }
  const updates: Document[] = [];
  const local = groups.get(current.dateKey ?? "");
  for (const [date, lines] of groups) {
    const doc = date ? docs.find((d) => d.dateKey === date) : current;
    const source = doc ?? { id: crypto.randomUUID(), dateKey: date, content: "", lastModified: Date.now() };
    const content =
      source.content +
      (source.content && !source.content.endsWith("\n") ? "\n" : "") +
      lines.map((l) => "- [ ] " + l).join("\n");
    const tasks = reconcile(source, content);
    if (tasks.length !== (source.tasks?.length ?? 0) + lines.length) return false;
    if (source.id !== current.id)
      updates.push({ ...source, content, tasks, lastModified: Date.now(), version: crypto.randomUUID() });
  }
  if (local && !add(local.join("\n- [ ] "))) return false;
  if (updates.length)
    store.set(documentsAtom, (latest) => [
      ...latest.map((doc) => updates.find((u) => u.id === doc.id) ?? doc),
      ...updates.filter((u) => !latest.some((doc) => doc.id === u.id)),
    ]);
  return true;
}
