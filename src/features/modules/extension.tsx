import { Prec, StateEffect, StateField, Transaction, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, showTooltip, tooltips, type Tooltip, type TooltipView } from "@codemirror/view";
import { invertedEffects, isolateHistory, undo } from "@codemirror/commands";
import { getDefaultStore } from "jotai";
import { createRoot } from "react-dom/client";
import { lazy, Suspense } from "react";
import { documentsAtom } from "../../utils/atoms/multi-document";
import { goalsAtom } from "../goals/model";
import { registry, slashMatch, type Module, type Kind } from "./registry";
import { requestEditorFocus } from "../../utils/focus-policy";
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
    if (line.to !== main.head || !/^\s*\/([a-z]*(?:[ \t]+\d{0,3})?)?$/i.test(line.text)) return null;
    if (!current && !line.text.endsWith("/")) return null;
    return slashMatch(tr.newDoc.sliceString(0, main.head), "");
  },
});

const CMD_ICONS: Record<Kind, string> = {
  heatmap:
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="1.5" y="1.5" width="3.5" height="3.5" rx="1"/><rect x="6.25" y="1.5" width="3.5" height="3.5" rx="1" opacity=".45"/><rect x="11" y="1.5" width="3.5" height="3.5" rx="1" opacity=".8"/><rect x="1.5" y="6.25" width="3.5" height="3.5" rx="1" opacity=".6"/><rect x="6.25" y="6.25" width="3.5" height="3.5" rx="1"/><rect x="11" y="6.25" width="3.5" height="3.5" rx="1" opacity=".3"/><rect x="1.5" y="11" width="3.5" height="3.5" rx="1" opacity=".3"/><rect x="6.25" y="11" width="3.5" height="3.5" rx="1" opacity=".75"/><rect x="11" y="11" width="3.5" height="3.5" rx="1"/></svg>',
  dashboard:
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="9" width="3" height="5" rx="0.75"/><rect x="6.5" y="5.5" width="3" height="8.5" rx="0.75"/><rect x="11" y="2.5" width="3" height="11.5" rx="0.75"/></svg>',
  calendar:
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="12" height="11" rx="2"/><path d="M5 1.8v2.4M11 1.8v2.4M2 6.5h12"/></svg>',
  progress:
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5" opacity=".3"/><path d="M8 2.5A5.5 5.5 0 1 1 2.8 9.8"/></svg>',
  gym:
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 8h5M3.5 5.5v5M12.5 5.5v5M2 6.75v2.5M14 6.75v2.5"/></svg>',
  pomodoro:
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8.75" r="5.25"/><path d="M8 5.75v3l2 1.25M6.25 1.75h3.5"/></svg>',
  rain:
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 10.2h7.4a2.4 2.4 0 0 0 .3-4.78A3.6 3.6 0 0 0 4.9 4.7a2.7 2.7 0 0 0-.7 5.5ZM5.5 12.2l-.7 1.6M8.5 12.2l-.7 1.6M11.5 12.2l-.7 1.6"/></svg>',
  ambience:
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 8c1.1-2.4 2.3-2.4 3.4 0s2.3 2.4 3.4 0 2.3-2.4 3.4 0M2.5 11.5c1.1-1.6 2.3-1.6 3.4 0s2.3 1.6 3.4 0 2.3-1.6 3.4 0"/></svg>',
  deepwork:
    '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2.25"/></svg>',
};

function accept(view: EditorView, kind?: Kind) {
  const hit = view.state.field(menu);
  if (!hit || view.composing) return false;
  const line = view.state.doc.lineAt(hit.from);
  const chosenKind = kind ?? hit.kinds[hit.index];
  const item: Module = {
    kind: chosenKind,
    id: crypto.randomUUID(),
    categoryId: hit.categoryId,
    goalId: hit.goalId,
    at: line.from,
    ...(registry[chosenKind].acceptsMinutes && hit.argMinutes ? { argMinutes: hit.argMinutes } : {}),
  };
  const changes = view.state.changes({ from: hit.from, to: line.to });
  view.dispatch({
    changes,
    effects: replace.of([...view.state.field(modules).map((m) => ({ ...m, at: changes.mapPos(m.at, -1) })), item]),
    annotations: isolateHistory.of("full"),
    userEvent: "input.complete",
    scrollIntoView: true,
  });
  requestEditorFocus(() => view, "slash-insert", { immediate: true });
  return true;
}

/**
 * Supplies CodeMirror's built-in tooltip manager with the live visual-viewport
 * safe rectangle (accounting for mobile keyboard and footer clearance) so menus
 * flip above/below and stay within bounds automatically without layout fighting.
 */
const safeTooltipConfig = tooltips({
  position: "fixed",
  tooltipSpace() {
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    const top = (vv?.offsetTop ?? 0) + 10;
    const left = (vv?.offsetLeft ?? 0) + 10;
    const width = vv?.width ?? (typeof window !== "undefined" ? window.innerWidth : 1024);
    const height = vv?.height ?? (typeof window !== "undefined" ? window.innerHeight : 768);
    const footerClearance = 60;
    return {
      top,
      left,
      right: left + Math.max(200, width - 20),
      bottom: Math.max(top + 120, (vv?.offsetTop ?? 0) + height - footerClearance),
    };
  },
});

function createSlashTooltip(hit: NonNullable<Menu>): Tooltip {
  return {
    pos: hit.from,
    clip: false,
    create(view): TooltipView {
      const dom = document.createElement("div");
      dom.className = "sp-commands";
      dom.setAttribute("role", "listbox");
      dom.setAttribute("aria-label", "Insert view");
      const header = document.createElement("div");
      header.className = "sp-commands-header";
      header.setAttribute("aria-hidden", "true");
      const titleSpan = document.createElement("span");
      titleSpan.textContent = "Insert block";
      const hintKbd = document.createElement("kbd");
      hintKbd.textContent = "↑↓ · ↵";
      header.append(titleSpan, hintKbd);
      dom.append(header);
      const data = getDefaultStore().get(goalsAtom);
      const scope = data.goals.find((g) => g.id === hit.goalId) ?? data.categories.find((c) => c.id === hit.categoryId);

      hit.kinds.forEach((k, i) => {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(hit.index === i));

        const main = document.createElement("span");
        main.className = "sp-cmd-main";
        const icon = document.createElement("span");
        icon.className = "sp-cmd-icon";
        icon.innerHTML = CMD_ICONS[k];
        const label = document.createElement("span");
        label.textContent = registry[k].name;
        main.append(icon, label);

        const detail = document.createElement("small");
        detail.textContent =
          k === "pomodoro"
            ? (scope?.name ?? "Focus timer")
            : k === "gym"
              ? "Weight & calories"
              : k === "rain"
                ? "Ambient rain"
                : k === "ambience"
                  ? "Ambient sounds"
                  : k === "deepwork"
                    ? hit.argMinutes
                      ? `${hit.argMinutes} min preset`
                      : (scope?.name ?? "Focus preset")
                    : (scope?.name ?? (k === "calendar" ? "Today" : k === "progress" ? "Choose goal" : "Overview"));

        button.append(main, detail);
        button.onmousedown = (e) => e.preventDefault();
        button.onclick = () => accept(view, k);
        dom.append(button);
      });

      const onViewportChange = () => view.requestMeasure();
      let revealSelection = true;
      const revealActiveOption = () => {
        if (!revealSelection) return;
        const active = dom.querySelector<HTMLElement>('[aria-selected="true"]');
        if (!active || !dom.clientHeight) return;
        revealSelection = false;
        const mr = dom.getBoundingClientRect();
        const ar = active.getBoundingClientRect();
        const pad = 5;
        if (ar.top < mr.top + pad) dom.scrollTop += ar.top - (mr.top + pad);
        else if (ar.bottom > mr.bottom - pad) dom.scrollTop += ar.bottom - (mr.bottom - pad);
      };

      return {
        dom,
        resize: true,
        mount() {
          window.visualViewport?.addEventListener("resize", onViewportChange);
          window.visualViewport?.addEventListener("scroll", onViewportChange);
          window.addEventListener("orientationchange", onViewportChange);
        },
        destroy() {
          window.visualViewport?.removeEventListener("resize", onViewportChange);
          window.visualViewport?.removeEventListener("scroll", onViewportChange);
          window.removeEventListener("orientationchange", onViewportChange);
        },
        positioned(space) {
          revealActiveOption();
          const rect = dom.getBoundingClientRect();
          const minTop = space.top;
          const maxTop = Math.max(minTop, space.bottom - rect.height);
          if (rect.top < minTop || rect.bottom > space.bottom) {
            const clampedTop = Math.min(maxTop, Math.max(minTop, rect.top));
            dom.style.top = `${Math.round(clampedTop)}px`;
          }
          const minLeft = space.left;
          const maxLeft = Math.max(minLeft, space.right - rect.width);
          if (rect.left < minLeft || rect.right > space.right) {
            const clampedLeft = Math.min(maxLeft, Math.max(minLeft, rect.left));
            dom.style.left = `${Math.round(clampedLeft)}px`;
          }
        },
        update(update) {
          const next = update.state.field(menu);
          if (!next) return;
          const buttons = dom.querySelectorAll<HTMLButtonElement>('button[role="option"]');
          revealSelection = true;
          buttons.forEach((btn, i) => {
            btn.setAttribute("aria-selected", String(next.index === i));
          });
          revealActiveOption();
        },
      };
    },
  };
}

const tooltip = StateField.define<Tooltip | null>({
  create: () => null,
  update(prev, tr) {
    const hit = tr.state.field(menu);
    if (!hit) return null;
    const prevHit = tr.startState.field(menu);
    if (
      prev &&
      prevHit &&
      prevHit.from === hit.from &&
      prevHit.argMinutes === hit.argMinutes &&
      prevHit.categoryId === hit.categoryId &&
      prevHit.goalId === hit.goalId &&
      prevHit.kinds.length === hit.kinds.length &&
      prevHit.kinds.every((k, i) => k === hit.kinds[i])
    ) {
      return prev;
    }
    return createSlashTooltip(hit);
  },
  provide: (field) => showTooltip.from(field),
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
        const el = item && view.dom.querySelector<HTMLElement>(`[data-module="${item.id}"]`);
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
    el.setAttribute("aria-label", `${registry[this.item.kind].name} module`);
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
      requestEditorFocus(() => view, "slash-insert", { immediate: true });
    };
    el.onkeydown = (e) => {
      if (e.target !== el) return;
      if (e.key === "Backspace" || e.key === "Delete" || e.key === "\\") update(null);
      else if (e.key === "Escape") requestEditorFocus(() => view, "explicit-write", { immediate: true });
      else if ((e.ctrlKey || e.metaKey) && e.key === "z") {
        undo(view);
        requestEditorFocus(() => view, "explicit-write", { immediate: true });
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
  return state.field(modules).filter((m) => m.pinned && !registry[m.kind].ephemeral);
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
    safeTooltipConfig,
    menu,
    tooltip,
    bindings,
    EditorView.domEventHandlers({
      blur: (event, view) => {
        const nextTarget = event.relatedTarget as HTMLElement | null;
        if (nextTarget?.closest(".sp-commands")) return;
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
