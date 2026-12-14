import { Prec, StateEffect, StateField, Transaction, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, showTooltip } from "@codemirror/view";
import { invertedEffects, isolateHistory, undo } from "@codemirror/commands";
import { getDefaultStore } from "jotai";
import { createRoot } from "react-dom/client";
import { lazy, Suspense } from "react";
import { documentsAtom } from "../../utils/atoms/multi-document";
import { goalsAtom } from "../goals/model";
import { registry, slashMatch, type Module, type Kind } from "./registry";
import "./modules.css";

const Panel = lazy(() => import("./panel"));
const replace = StateEffect.define<Module[]>({
  map: (items, changes) => items.map((m) => ({ ...m, at: changes.mapPos(m.at, -1) })),
});
const modules = StateField.define<Module[]>({
  create: () => [],
  update(items, tr) {
    const edit = tr.effects.find((e) => e.is(replace));
    if (edit) return edit.value;
    if (!tr.docChanged || !items.length) return items;
    return items.map((m) => ({ ...m, at: tr.changes.mapPos(m.at, -1) }));
  },
});
const move = StateEffect.define<number | null>();
type Menu = ReturnType<typeof slashMatch>;
const menu = StateField.define<Menu>({
  create: () => null,
  update(current, tr) {
    const action = tr.effects.find((e) => e.is(move));
    if (action && current)
      return action.value === null
        ? null
        : { ...current, index: (current.index + action.value + current.kinds.length) % current.kinds.length };
    if (!tr.docChanged) return tr.selection ? null : current;
    if (
      (!tr.isUserEvent("input.type") && !(current && tr.isUserEvent("delete.backward"))) ||
      tr.isUserEvent("input.type.compose")
    )
      return null;
    const { main, ranges } = tr.newSelection;
    if (!main.empty || ranges.length !== 1) return null;
    const line = tr.newDoc.lineAt(main.head);
    if (line.to !== main.head || !/^\s*\/[a-z]*$/i.test(line.text)) return null;
    if (!current && !line.text.endsWith("/")) return null;
    return slashMatch(tr.newDoc.sliceString(0, main.head), "");
  },
});
function accept(view: EditorView, kind?: Kind) {
  const hit = view.state.field(menu);
  if (!hit || view.composing) return false;
  const line = view.state.doc.lineAt(hit.from);
  const item: Module = {
    kind: kind ?? hit.kinds[hit.index],
    id: crypto.randomUUID(),
    categoryId: hit.categoryId,
    goalId: hit.goalId,
    at: line.from,
  };
  const changes = view.state.changes({ from: hit.from, to: line.to });
  view.dispatch({
    changes,
    effects: replace.of([...view.state.field(modules).map((m) => ({ ...m, at: changes.mapPos(m.at, -1) })), item]),
    annotations: isolateHistory.of("full"),
    userEvent: "input.complete",
    scrollIntoView: true,
  });
  view.focus();
  return true;
}
const tooltip = showTooltip.compute([menu], (state) => {
  const hit = state.field(menu);
  if (!hit) return null;
  return {
    pos: hit.from,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "sp-commands";
      dom.setAttribute("role", "listbox");
      const data = getDefaultStore().get(goalsAtom);
      const scope = data.goals.find((g) => g.id === hit.goalId) ?? data.categories.find((c) => c.id === hit.categoryId);
      hit.kinds.forEach((k, i) => {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(hit.index === i));
        button.textContent = registry[k].name;
        const detail = document.createElement("small");
        detail.textContent = scope?.name ?? (k === "calendar" ? "Day" : k === "progress" ? "Choose goal" : "Overview");
        button.append(detail);
        button.onmousedown = (e) => e.preventDefault();
        button.onclick = () => accept(view, k);
        dom.append(button);
      });
      return { dom };
    },
  };
});
const bindings = Prec.highest(
  keymap.of([
    ...["ArrowDown", "ArrowUp", "Escape"].map((key, i) => ({
      key,
      run: (view: EditorView) => {
        if (!view.state.field(menu) || view.composing) return false;
        view.dispatch({ effects: move.of(i === 2 ? null : i === 0 ? 1 : -1) });
        return true;
      },
    })),
    { key: "Enter", run: (view) => accept(view) },
    {
      key: "Backspace",
      run: (view) => {
        const { state } = view;
        const cursor = state.selection.main;
        if (!cursor.empty || state.field(menu) || view.composing) return false;
        const line = state.doc.lineAt(cursor.head);
        const item = state
          .field(modules)
          .findLast(
            (m) => m.at === cursor.head || (m.at === line.from && !state.sliceDoc(line.from, cursor.head).trim()),
          );
        const el = item && view.dom.querySelector<HTMLElement>('[data-module="' + item.id + '"]');
        if (!el) return false;
        el.focus();
        return true;
      },
    },
  ]),
);
const cleanup = new WeakMap<HTMLElement, () => void>();
class Block extends WidgetType {
  constructor(
    readonly item: Module,
    readonly page?: string,
  ) {
    super();
  }
  eq(other: Block) {
    return (
      this.page === other.page && JSON.stringify({ ...this.item, at: 0 }) === JSON.stringify({ ...other.item, at: 0 })
    );
  }
  toDOM(view: EditorView) {
    const el = view.dom.ownerDocument.createElement("div");
    el.dataset.module = this.item.id;
    el.tabIndex = 0;
    el.contentEditable = "false";
    el.setAttribute("aria-label", registry[this.item.kind].name + " module");
    const root = createRoot(el);
    const update = (patch: Partial<Module> | null) => {
      if (!el.isConnected) return;
      const list = view.state.field(modules);
      const active = list.find((m) => m.id === this.item.id);
      if (!active) return;
      const items = patch ? list.map((m) => (m === active ? { ...m, ...patch } : m)) : list.filter((m) => m !== active);
      // Return to the slash position after indentation so the next command keeps its scope.
      const line = view.state.doc.lineAt(active.at);
      const anchor = active.at === line.from ? line.to - line.text.trimStart().length : active.at;
      view.dispatch({
        effects: replace.of(items),
        selection: { anchor },
        annotations: isolateHistory.of("full"),
      });
      view.focus();
    };
    el.onkeydown = (e) => {
      if (e.target !== el) return;
      if (e.key === "Backspace" || e.key === "Delete" || e.key === "\\") update(null);
      else if (e.key === "Escape") view.focus();
      else if ((e.ctrlKey || e.metaKey) && e.key === "z") {
        undo(view);
        view.focus();
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    root.render(
      <Suspense
        fallback={
          <div
            className="sp-loading"
            style={{
              minHeight: this.item.collapsed
                ? 44
                : this.item.kind === "dashboard"
                  ? 600
                  : this.item.kind === "heatmap"
                    ? 300
                    : 104,
            }}
          >
            Loading {registry[this.item.kind].name}…
          </div>
        }
      >
        <Panel item={this.item} page={this.page} update={update} />
      </Suspense>,
    );
    const observer = new ResizeObserver(() => view.requestMeasure());
    observer.observe(el);
    cleanup.set(el, () => {
      observer.disconnect();
      queueMicrotask(() => root.unmount());
    });
    return el;
  }
  destroy(el: HTMLElement) {
    cleanup.get(el)?.();
    cleanup.delete(el);
  }
}
function pinned(state: EditorState) {
  return state.field(modules).filter((m) => m.pinned);
}
export function inlineModules(page?: string) {
  const store = getDefaultStore();
  return [
    modules.init((state) =>
      (store.get(documentsAtom).find((d) => d.id === page)?.modules ?? []).map((m) => ({
        ...m,
        at: Math.min(state.doc.length, Math.max(0, m.at)),
      })),
    ),
    menu,
    tooltip,
    bindings,
    EditorView.domEventHandlers({
      blur: (_, view) => {
        if (view.state.field(menu)) view.dispatch({ effects: move.of(null) });
      },
    }),
    EditorView.decorations.compute([modules], (state) =>
      Decoration.set(
        state
          .field(modules)
          .map((item) => Decoration.widget({ widget: new Block(item, page), block: true, side: -1 }).range(item.at)),
        true,
      ),
    ),
    invertedEffects.of((tr) =>
      tr.effects.some((e) => e.is(replace)) ? [replace.of(tr.startState.field(modules))] : [],
    ),
    EditorView.updateListener.of(({ state, startState, transactions }) => {
      if (
        !page ||
        state.field(modules) === startState.field(modules) ||
        transactions.every((tr) => tr.annotation(Transaction.addToHistory) === false && !tr.docChanged)
      )
        return;
      const items = pinned(state);
      if (JSON.stringify(pinned(startState)) !== JSON.stringify(items))
        store.set(documentsAtom, (prev) => prev.map((d) => (d.id === page ? { ...d, modules: items } : d)));
    }),
  ];
}
