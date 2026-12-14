import { MapMode, StateEffect, type Transaction } from "@codemirror/state";
import { invertedEffects } from "@codemirror/commands";
import { getDefaultStore } from "jotai";
import type { Document } from "../../utils/atoms/multi-document";
import { taskStorage } from "../editor/tasks/task-storage";
import { goalsAtom, promptAtom, suggest, tags } from "./model";
import { parseTasks, type Parsed } from "./parse";
import { dateKey } from "../pages/navigation";
import { scheduledBlocks, timeRange } from "../calendar/schedule";

export type Task = Parsed & { id: string };
export type Done = { date: string; goalId?: string; categoryId?: string; title: string };
const restore = StateEffect.define<{ tasks: Task[]; completed: Record<string, Done> }>();
export function taskHistory(read: () => Document | undefined) {
  return invertedEffects.of((tr) => {
    if (!tr.docChanged) return [];
    const doc = read();
    return doc ? [restore.of({ tasks: doc.tasks ?? [], completed: doc.completed ?? {} })] : [];
  });
}

export function reconcile(doc: Document, text: string, tr?: Transaction): Task[] {
  const parsed = parseTasks(text, tags());
  const old = doc.tasks ?? [];
  const saved = tr?.effects.filter((effect) => effect.is(restore)).at(-1)?.value;
  if (saved && saved.tasks.length === parsed.length && parsed.every((p, i) => p.from === saved.tasks[i].from)) {
    return parsed.map((p, i) => ({ ...p, id: saved.tasks[i].id }));
  }
  const anchors = new Map<number, string>();
  if (tr) {
    const ranges: { from: number; to: number; dest: number }[] = [];
    if (tr.isUserEvent("move.task")) tr.changes.iterChanges((from, to, dest) => ranges.push({ from, to, dest }), true);
    for (const task of old) {
      const line = tr.startState.doc.lineAt(task.from);
      const pos = line.from + Math.max(0, line.text.indexOf("["));
      const swapped = ranges.findIndex((range) => range.from <= pos && pos < range.to);
      const next =
        swapped !== -1 && ranges.length === 2
          ? ranges[1 - swapped].dest + pos - ranges[swapped].from
          : tr.changes.mapPos(pos, 1, MapMode.TrackAfter);
      if (next !== null) anchors.set(tr.newDoc.lineAt(next).from, task.id);
    }
  } else if (doc.content === text) {
    for (const task of old) anchors.set(task.from, task.id);
  } else {
    // A batch formatter can replace the whole buffer. Match unchanged tasks in occurrence order.
    const ids = new Map<string, string[]>();
    for (const task of old) {
      const group = ids.get(task.title) ?? [];
      group.push(task.id);
      ids.set(task.title, group);
    }
    for (const task of parsed) {
      const id = ids.get(task.title)?.shift();
      if (id) anchors.set(task.from, id);
    }
  }
  return parsed.map((p) => ({ ...p, id: anchors.get(p.from) ?? crypto.randomUUID() }));
}

export function updatePaper(doc: Document, text: string, tr?: Transaction): Document {
  const tasks = reconcile(doc, text, tr);
  const completed = { ...doc.completed };
  const old = new Map(doc.tasks?.map((t) => [t.id, t]));
  const history = tr?.effects.filter((effect) => effect.is(restore)).at(-1)?.value;
  if (history) {
    for (const id of Object.keys(completed))
      if (!history.completed[id]) {
        delete completed[id];
        taskStorage.deleteById(id);
      }
    for (const [id, event] of Object.entries(history.completed)) {
      if (!completed[id])
        taskStorage.save({
          id,
          taskIdentifier: id,
          originalLine: "- [x] " + event.title,
          content: event.title,
          section: undefined,
          completedAt: event.date + "T12:00:00",
        });
      completed[id] = event;
    }
  } else if (tr && !tr.isUserEvent("input.paste") && !tr.isUserEvent("input.drop")) {
    for (const task of tasks) {
      const prev = old.get(task.id);
      if (!prev || prev.checked === task.checked) continue;
      const store = getDefaultStore();
      if (!task.checked) {
        delete completed[task.id];
        taskStorage.deleteById(task.id);
        if (store.get(promptAtom)?.taskId === task.id) store.set(promptAtom, null);
        continue;
      }
      const { title, categoryId, goalId, id } = task;
      completed[id] = { title, categoryId, goalId, date: dateKey(new Date()) };
      taskStorage.save({
        id,
        taskIdentifier: id,
        originalLine: tr.newDoc.lineAt(task.from).text,
        content: title,
        section: undefined,
        completedAt: new Date().toISOString(),
      });
      const data = store.get(goalsAtom);
      const possible = data.goals.filter(
        (g) =>
          !g.archived &&
          (goalId ? g.id === goalId : categoryId === g.categoryId && suggest(title, g.unit) !== undefined),
      );
      const goal = possible.length === 1 ? possible[0] : undefined;
      if (goal && ["Quantity", "Duration"].includes(goal.method) && !data.entries.some((e) => e.taskId === id))
        store.set(promptAtom, { taskId: id, goalId: goal.id, amount: suggest(title, goal.unit) });
    }
  }
  const scheduleDates: Record<string, string> = {};
  for (const task of tasks) {
    if (!timeRange(task.title)) continue;
    const date = doc.scheduleDates?.[task.id] ?? (!doc.dateKey ? dateKey(new Date()) : undefined);
    if (date) scheduleDates[task.id] = date;
  }
  const current = new Set(tasks.map((t) => t.id));
  const retainedBlocks = { ...doc.retainedBlocks };
  if (doc.tasks?.some((t) => !current.has(t.id) && timeRange(t.title))) {
    for (const b of scheduledBlocks([doc])) if (b.taskId && !current.has(b.taskId)) retainedBlocks[b.id] = b;
  }
  for (const task of tasks) delete retainedBlocks["paper:" + task.id];
  return { ...doc, retainedBlocks, scheduleDates, content: text, tasks, completed, lastModified: Date.now() };
}
