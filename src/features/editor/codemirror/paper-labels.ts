import { Decoration, type EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";
import type { Range, Text } from "@codemirror/state";
import { getDefaultStore } from "jotai";
import { goalsAtom, type Goals } from "../../goals/model";
import { timeRange } from "../../calendar/schedule";
import { DAY } from "../../calendar/timeline";

function time(number: number, suffix = true) {
  const hour = Math.floor((number % DAY) / 60);
  return (
    String(hour % 12 || 12) + ":" + String(number % 60).padStart(2, "0") + (suffix ? (hour >= 12 ? " PM" : " AM") : "")
  );
}

export function timeLabel(start: number, end: number) {
  return time(start, Math.floor(start / 720) !== Math.floor(end / 720)) + "–" + time(end) + (end >= DAY ? " +1" : "");
}

class Label extends WidgetType {
  constructor(
    readonly start: number,
    readonly value: string,
    readonly kind: string,
  ) {
    super();
  }
  eq(other: Label) {
    return other.start === this.start && other.value === this.value && other.kind === this.kind;
  }
  toDOM(view: EditorView) {
    const node = view.dom.ownerDocument.createElement("span");
    node.className = "sp-paper-label sp-paper-" + this.kind;
    node.textContent = this.value;
    node.title = "Edit " + this.kind;
    node.onmousedown = (e) => e.preventDefault();
    node.onclick = (e) => {
      e.preventDefault();
      view.dispatch({ selection: { anchor: this.start + 1 }, scrollIntoView: true });
      view.focus();
    };
    return node;
  }
}

type FenceRange = readonly [startLine: number, endLine: number];

let cachedGoalsRef: Goals | null = null;
let cachedNamesMap = new Map<string, string>();

function getGoalNames(): Map<string, string> {
  const data = getDefaultStore().get(goalsAtom);
  if (data === cachedGoalsRef) return cachedNamesMap;
  cachedGoalsRef = data;
  cachedNamesMap = new Map(
    [...data.categories, ...data.goals.filter((g) => !g.archived)].map((g) => [g.alias.toLowerCase(), g.name]),
  );
  return cachedNamesMap;
}

function computeFences(doc: Text): FenceRange[] {
  const ranges: FenceRange[] = [];
  let fence = "";
  let fenceStart = 0;
  let lineNo = 0;
  const iter = doc.iterLines();
  while (!iter.next().done) {
    lineNo++;
    const text = iter.value;
    // Fast pre-check avoids trim + regex on 99.9% of lines
    if (text.indexOf("```") === -1 && text.indexOf("~~~") === -1) continue;
    const raw = text.trim();
    const marker = raw.match(/^(`{3,}|~{3,})/)?.[1];
    if (!marker) continue;
    if (fence) {
      if (marker === raw && marker.startsWith(fence)) {
        ranges.push([fenceStart, lineNo]);
        fence = "";
      }
    } else {
      fence = marker;
      fenceStart = lineNo;
    }
  }
  if (fence) {
    ranges.push([fenceStart, lineNo]);
  }
  return ranges;
}

function isLineFenced(lineNo: number, fences: readonly FenceRange[]): boolean {
  if (fences.length === 0) return false;
  let lo = 0;
  let hi = fences.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = fences[mid];
    if (lineNo < start) hi = mid - 1;
    else if (lineNo > end) lo = mid + 1;
    else return true;
  }
  return false;
}

function changeMightTouchFence(update: ViewUpdate, hadFences: boolean): boolean {
  if (hadFences) return true;
  let touched = false;
  update.changes.iterChanges((_fromA, _toA, fromB, toB) => {
    if (touched) return;
    const startLine = update.state.doc.lineAt(fromB).number;
    const endLine = update.state.doc.lineAt(toB).number;
    for (let ln = startLine; ln <= endLine; ln++) {
      const txt = update.state.doc.line(ln).text;
      if (txt.includes("```") || txt.includes("~~~")) {
        touched = true;
        return;
      }
    }
  });
  return touched;
}

function build(view: EditorView, fences: readonly FenceRange[]) {
  const { doc, selection } = view.state;
  const names = getGoalNames();
  const ranges: Range<Decoration>[] = [];
  const seenLines = new Set<number>();

  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = doc.lineAt(pos);
      pos = line.to + 1;
      if (seenLines.has(line.number)) continue;
      seenLines.add(line.number);

      const lineText = line.text;
      if (!lineText.includes("@") && !lineText.includes("#")) continue;
      if (isLineFenced(line.number, fences)) continue;

      const raw = lineText.trim();
      if (!raw) continue;

      const add = (startPos: number, endPos: number, value: string, kind: string) => {
        if (view.hasFocus && selection.ranges.some((r) => r.from < endPos && r.to > startPos)) return;
        ranges.push(Decoration.replace({ widget: new Label(startPos, value, kind) }).range(startPos, endPos));
      };

      const task = /^[-*]\s+\[[ xX]\]\s+/.test(raw);
      const tag = raw.match(/(?:^|\s)#(\S+)$/);
      let text = raw;
      if (tag && (task || (raw.startsWith("#") && tag.index === 0))) {
        const name = names.get(tag[1].toLowerCase());
        if (name) {
          const start = line.from + lineText.lastIndexOf("#");
          add(start, start + tag[1].length + 1, name, "goal");
          text = raw.slice(0, tag.index).trimEnd();
        }
      }
      if (!task && !text.startsWith("@")) continue;
      const times = timeRange(task ? text : "Time " + text);
      if (!times || (!task && times.title !== "Time")) continue;
      const rawOffset = lineText.indexOf(raw);
      const end = line.from + rawOffset + text.length;
      const labelFrom = task ? line.from + lineText.indexOf("@", rawOffset + times.title.length) : end - text.length;
      if (labelFrom >= line.from && labelFrom < end) {
        if (task && rawOffset > 0) {
          // Keep wrapped labels at the task's indentation without changing Markdown.
          let columns = 0;
          for (const char of lineText.slice(0, rawOffset)) {
            columns += char === "\t" ? view.state.tabSize - (columns % view.state.tabSize) : 1;
          }
          ranges.push(
            Decoration.line({
              class: "sp-timed-task",
              attributes: { style: `--sp-task-indent: min(${columns}ch, 30%)` },
            }).range(line.from),
          );
        }
        add(labelFrom, end, timeLabel(times.start, times.end), "time");
      }
    }
  }
  return Decoration.set(ranges, true);
}

export const paperLabels = ViewPlugin.fromClass(
  class {
    fences: FenceRange[];
    decorations: ReturnType<typeof build>;
    off: () => void;
    constructor(view: EditorView) {
      this.fences = computeFences(view.state.doc);
      this.decorations = build(view, this.fences);
      this.off = getDefaultStore().sub(goalsAtom, () =>
        queueMicrotask(() => {
          if (view.dom.isConnected) {
            this.decorations = build(view, this.fences);
            view.dispatch({});
          }
        }),
      );
    }
    update(u: ViewUpdate) {
      let fencesChanged = false;
      if (u.docChanged && changeMightTouchFence(u, this.fences.length > 0)) {
        this.fences = computeFences(u.state.doc);
        fencesChanged = true;
      }
      if (!u.docChanged && !u.selectionSet && !u.viewportChanged && !u.focusChanged) return;

      // Fast O(1) path: when ordinary typing or caret movement stays on plain lines
      // containing neither `@` nor `#` (and fences/viewport/focus didn't change), map existing
      // decorations directly instead of rescanning all visible lines.
      if (!fencesChanged && !u.viewportChanged && !u.focusChanged) {
        const prevSel = u.startState.selection.main;
        const nextSel = u.state.selection.main;
        if (prevSel.empty && nextSel.empty) {
          const prevLine = u.startState.doc.lineAt(prevSel.head).text;
          const nextLine = u.state.doc.lineAt(nextSel.head).text;
          let plain = !prevLine.includes("@") && !prevLine.includes("#") && !nextLine.includes("@") && !nextLine.includes("#");
          if (plain && u.docChanged) {
            u.changes.iterChanges((fromA, toA, fromB, toB) => {
              if (!plain) return;
              const startA = u.startState.doc.lineAt(fromA).number;
              const endA = u.startState.doc.lineAt(toA).number;
              const startB = u.state.doc.lineAt(fromB).number;
              const endB = u.state.doc.lineAt(toB).number;
              if (endA - startA > 1 || endB - startB > 1) {
                plain = false;
                return;
              }
              for (let ln = startA; ln <= endA; ln++) {
                const t = u.startState.doc.line(ln).text;
                if (t.includes("@") || t.includes("#")) plain = false;
              }
              for (let ln = startB; ln <= endB; ln++) {
                const t = u.state.doc.line(ln).text;
                if (t.includes("@") || t.includes("#")) plain = false;
              }
            });
          }
          if (plain) {
            if (u.docChanged) {
              this.decorations = this.decorations.map(u.changes);
            }
            return;
          }
        }
      }

      this.decorations = build(u.view, this.fences);
    }
    destroy() {
      this.off();
    }
  },
  { decorations: (p) => p.decorations },
);
