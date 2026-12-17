import { invertedEffects } from "@codemirror/commands";
import { MapMode, StateEffect, type Transaction } from "@codemirror/state";
import { getDefaultStore } from "jotai";
import type { Document } from "../../utils/atoms/multi-document";
import { haptic } from "../../utils/haptics";
import { scheduledBlocks, timeRange } from "../calendar/schedule";
import { taskStorage } from "../editor/tasks/task-storage";
import { dateKey } from "../pages/navigation";
import { goalsAtom, promptAtom, suggest, tags } from "./model";
import { type Parsed, parseTasks } from "./parse";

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

const STRUCTURAL_LINE_RE = /^\s*(?:[-*]\s+\[|#|`{3}|~{3})/;

function leadingIndentWidth(line: string): number {
  const lead = line.slice(0, line.length - line.trimStart().length);
  return lead.replaceAll("\t", "    ").length;
}

/**
 * Sound O(1) fast-path check: returns shifted tasks without full re-parsing when an edit
 * modifies only a single non-empty plain-prose line with unchanged indentation, no structural
 * markers before or after, and no history-restore effect.
 */
function tryFastProseUpdate(doc: Document, text: string, tr?: Transaction): Document | null {
  if (!tr || !doc.tasks) return null;
  if (tr.isUserEvent("move.task") || tr.effects.some((e) => e.is(restore))) return null;
  if (tr.startState.doc.lines !== tr.newDoc.lines) return null;

  let changeCount = 0;
  let fromA = 0;
  let toA = 0;
  let fromB = 0;
  let toB = 0;
  tr.changes.iterChanges((fA, tA, fB, tB) => {
    changeCount++;
    fromA = fA;
    toA = tA;
    fromB = fB;
    toB = tB;
  });
  if (changeCount !== 1) return null;

  const oldLine = tr.startState.doc.lineAt(fromA);
  if (toA > oldLine.to) return null;
  const newLine = tr.newDoc.lineAt(fromB);
  if (toB > newLine.to) return null;

  const oldText = oldLine.text;
  const newText = newLine.text;
  if (!oldText.trim() || !newText.trim()) return null;
  if (STRUCTURAL_LINE_RE.test(oldText) || STRUCTURAL_LINE_RE.test(newText)) return null;
  if (leadingIndentWidth(oldText) !== leadingIndentWidth(newText)) return null;

  const delta = newText.length - oldText.length;
  let tasks = doc.tasks;
  if (delta !== 0 && tasks.length > 0 && tasks[tasks.length - 1].from > oldLine.to) {
    tasks = tasks.map((t) => (t.from > oldLine.to ? { ...t, from: t.from + delta } : t));
  }

  return {
    ...doc,
    content: text,
    tasks,
    lastModified: Date.now(),
  };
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

function recordsShallowEqual<T>(a: Record<string, T> | undefined, b: Record<string, T>): boolean {
  const keysA = a ? Object.keys(a) : [];
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysB) {
    if (!a || a[k] !== b[k]) return false;
  }
  return true;
}

export function updatePaper(doc: Document, text: string, tr?: Transaction): Document {
  const fast = tryFastProseUpdate(doc, text, tr);
  if (fast) return fast;

  const tasks = reconcile(doc, text, tr);
  let completed = doc.completed;
  let completedMutated = false;
  const ensureCompletedClone = (): Record<string, Done> => {
    if (!completedMutated || !completed) {
      completed = { ...doc.completed };
      completedMutated = true;
    }
    return completed;
  };

  const old = new Map(doc.tasks?.map((t) => [t.id, t]));
  const history = tr?.effects.filter((effect) => effect.is(restore)).at(-1)?.value;
  if (history) {
    const nextCompleted = ensureCompletedClone();
    for (const id of Object.keys(nextCompleted))
      if (!history.completed[id]) {
        delete nextCompleted[id];
        taskStorage.deleteById(id);
      }
    for (const [id, event] of Object.entries(history.completed)) {
      if (!nextCompleted[id])
        taskStorage.save({
          id,
          taskIdentifier: id,
          originalLine: `- [x] ${event.title}`,
          content: event.title,
          section: undefined,
          completedAt: `${event.date}T12:00:00`,
        });
      nextCompleted[id] = event;
    }
  } else if (tr && !tr.isUserEvent("input.paste") && !tr.isUserEvent("input.drop")) {
    let anyNewlyCompleted = false;
    for (const task of tasks) {
      const prev = old.get(task.id);
      if (!prev || prev.checked === task.checked) continue;
      const store = getDefaultStore();
      const nextCompleted = ensureCompletedClone();
      if (!task.checked) {
        delete nextCompleted[task.id];
        taskStorage.deleteById(task.id);
        if (store.get(promptAtom)?.taskId === task.id) store.set(promptAtom, null);
        continue;
      }
      anyNewlyCompleted = true;
      const { title, categoryId, goalId, id } = task;
      nextCompleted[id] = { title, categoryId, goalId, date: dateKey(new Date()) };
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
    if (anyNewlyCompleted && typeof window !== "undefined") {
      haptic("success");
      window.dispatchEvent(new CustomEvent("sp-task-completed"));
    }
  }

  const nextScheduleDates: Record<string, string> = {};
  for (const task of tasks) {
    if (!timeRange(task.title)) continue;
    const date = doc.scheduleDates?.[task.id] ?? (!doc.dateKey ? dateKey(new Date()) : undefined);
    if (date) nextScheduleDates[task.id] = date;
  }
  const scheduleDates = recordsShallowEqual(doc.scheduleDates, nextScheduleDates)
    ? doc.scheduleDates
    : nextScheduleDates;

  const current = new Set(tasks.map((t) => t.id));
  let retainedBlocks = doc.retainedBlocks;
  const lostTimed = doc.tasks?.some((t) => !current.has(t.id) && timeRange(t.title));
  const hasRestoredRetained = retainedBlocks && tasks.some((t) => Boolean(retainedBlocks?.[`paper:${t.id}`]));
  if (lostTimed || hasRestoredRetained) {
    const nextRetained = { ...doc.retainedBlocks };
    if (lostTimed) {
      for (const b of scheduledBlocks([doc])) if (b.taskId && !current.has(b.taskId)) nextRetained[b.id] = b;
    }
    for (const task of tasks) delete nextRetained[`paper:${task.id}`];
    retainedBlocks = nextRetained;
  }

  return { ...doc, retainedBlocks, scheduleDates, content: text, tasks, completed, lastModified: Date.now() };
}
