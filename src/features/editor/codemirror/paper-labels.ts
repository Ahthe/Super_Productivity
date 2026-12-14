import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";
import { getDefaultStore } from "jotai";
import { goalsAtom } from "../../goals/model";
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
function build(view: EditorView) {
  const { doc, selection } = view.state;
  const data = getDefaultStore().get(goalsAtom);
  const names = new Map(
    [...data.categories, ...data.goals.filter((g) => !g.archived)].map((g) => [g.alias.toLowerCase(), g.name]),
  );
  const ranges: import("@codemirror/state").Range<Decoration>[] = [];
  let fence = "";
  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i);
    if (line.from > view.viewport.to) break;
    const raw = line.text.trim();
    const marker = raw.match(/^(\x60{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker === raw && marker.startsWith(fence)) fence = "";
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (!raw || line.to < view.viewport.from || (!raw.includes("@") && !raw.includes("#"))) continue;
    const add = (from: number, to: number, value: string, kind: string) => {
      if (view.hasFocus && selection.ranges.some((r) => r.from < to && r.to > from)) return;
      ranges.push(Decoration.replace({ widget: new Label(from, value, kind) }).range(from, to));
    };
    const task = /^[-*]\s+\[[ xX]\]\s+/.test(raw);
    const tag = raw.match(/(?:^|\s)#(\S+)$/);
    let text = raw;
    if (tag && (task || (raw.startsWith("#") && tag.index === 0))) {
      const name = names.get(tag[1].toLowerCase());
      if (name) {
        const start = line.from + line.text.lastIndexOf("#");
        add(start, start + tag[1].length + 1, name, "goal");
        text = raw.slice(0, tag.index).trimEnd();
      }
    }
    if (!task && !text.startsWith("@")) continue;
    const times = timeRange(task ? text : "Time " + text);
    if (!times || (!task && times.title !== "Time")) continue;
    const end = line.from + line.text.indexOf(raw) + text.length;
    const from = task
      ? line.from + line.text.indexOf("@", line.text.indexOf(raw) + times.title.length)
      : end - text.length;
    if (from >= line.from && from < end) add(from, end, timeLabel(times.start, times.end), "time");
  }
  return Decoration.set(ranges, true);
}
export const paperLabels = ViewPlugin.fromClass(
  class {
    decorations: ReturnType<typeof build>;
    off: () => void;
    constructor(view: EditorView) {
      this.decorations = build(view);
      this.off = getDefaultStore().sub(goalsAtom, () =>
        queueMicrotask(() => {
          if (view.dom.isConnected) {
            this.decorations = build(view);
            view.dispatch({});
          }
        }),
      );
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.selectionSet || u.viewportChanged || u.focusChanged) this.decorations = build(u.view);
    }
    destroy() {
      this.off();
    }
  },
  { decorations: (p) => p.decorations },
);
