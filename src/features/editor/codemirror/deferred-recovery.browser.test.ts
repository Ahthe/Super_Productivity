import { EditorView } from "@codemirror/view";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { RECOVERY_HISTORY_KEY, readRecoveryHistory } from "../../sync/recovery-history";
import { scoped } from "../../sync/scope";
import { useMarkdownEditor } from "./use-markdown-editor";

const key = scoped(RECOVERY_HISTORY_KEY);
const original = localStorage.getItem(key);
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
  if (original === null) localStorage.removeItem(key);
  else localStorage.setItem(key, original);
});

function Page({ text, save }: { text: string; save: (text: string) => void }) {
  const { editor } = useMarkdownEditor(text, "editor-recovery-test", save);
  return createElement("div", { ref: editor });
}

function mount(base: string) {
  localStorage.removeItem(key);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  cleanups.push(() => {
    root.unmount();
    host.remove();
  });
  const save = vi.fn();
  const remote = (text: string) => flushSync(() => root.render(createElement(Page, { text, save })));
  remote(base);
  const content = host.querySelector<HTMLElement>(".cm-content");
  const view = content && EditorView.findFromDOM(content);
  if (!view) throw new Error("Editor failed to mount");
  const type = (value: string, event = "input.type") => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.line(1).to, insert: value }, userEvent: event });
  };
  return { view, type, remote, save };
}

const tail = `\n${"a".repeat(6200)}`;

for (const mode of ["timeout", "interrupted", "composition"]) {
  it(`preserves overlapping edits during ${mode}`, async () => {
    const suffix = mode === "composition" ? "" : tail;
    const { view, type, remote } = mount(`Paris${suffix}`);
    if (!suffix) {
      view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      Object.defineProperty(view, "composing", { configurable: true, value: true });
    }
    type("Kyoto");
    remote(`Tokyo${suffix}`);
    expect(view.state.doc.toString()).toBe(`Kyoto${suffix}`);
    if (!suffix) {
      view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      Reflect.deleteProperty(view, "composing");
    }
    if (mode === "interrupted") type("Kyoto!", "input.paste");
    const local = (mode === "interrupted" ? "Kyoto!" : "Kyoto") + suffix;
    await vi.waitFor(() => expect(readRecoveryHistory()).toHaveLength(1));
    const [entry] = readRecoveryHistory();
    expect(entry.documentId).toBe("editor-recovery-test");
    expect(new Set([view.state.doc.toString(), entry.content])).toEqual(new Set([local, `Tokyo${suffix}`]));
  });
}

it("leaves typed text intact when recovery storage fills and retries automatically", async () => {
  const { view, type, remote, save } = mount(`Paris${tail}`);
  const write = Storage.prototype.setItem;
  let blocked = true;
  const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name, value) {
    if (name === key && blocked) throw new DOMException("Full", "QuotaExceededError");
    write.call(this, name, value);
  });
  type("Tokyo");
  remote(`Kyoto${tail}`);
  await vi.waitFor(() => expect(spy.mock.calls.some(([name]) => name === key)).toBe(true));
  expect(readRecoveryHistory()).toHaveLength(0);
  expect(view.state.doc.toString()).toBe(`Tokyo${tail}`);
  expect(save).not.toHaveBeenCalled();
  blocked = false;
  await vi.waitFor(() => expect(readRecoveryHistory()).toHaveLength(1), { timeout: 4500 });
  expect(new Set([view.state.doc.toString(), readRecoveryHistory()[0].content])).toEqual(
    new Set([`Tokyo${tail}`, `Kyoto${tail}`]),
  );
});

it("keeps both original drafts when the merged document is a third version", async () => {
  const { view, type, remote } = mount(`Paris${tail}\nBooked`);
  type("Tokyo");
  remote(`Kyoto${tail}\nCancelled`);
  await vi.waitFor(() => expect(view.state.doc.toString()).toBe(`Tokyo${tail}\nCancelled`));
  expect(new Set(readRecoveryHistory().map((entry) => entry.content))).toEqual(
    new Set([`Tokyo${tail}\nBooked`, `Kyoto${tail}\nCancelled`]),
  );
});

it("merges separate lines without adding unnecessary recovery copies", async () => {
  const { view, type, remote } = mount(`Paris${tail}\nBooked`);
  type("Tokyo");
  remote(`Paris${tail}\nCancelled`);
  await vi.waitFor(() => expect(view.state.doc.toString()).toBe(`Tokyo${tail}\nCancelled`));
  expect(readRecoveryHistory()).toHaveLength(0);
});

it("commits the winning version if the last composition update reached the page after the remote edit", async () => {
  const { view, type, remote, save } = mount("Paris");
  view.contentDOM.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  Object.defineProperty(view, "composing", { configurable: true, value: true });
  type("Kyo");
  remote("Tokyo");
  type("Kyoto");
  remote("Kyoto"); // React receives the final local write while the remote version is deferred.
  view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  Reflect.deleteProperty(view, "composing");
  await vi.waitFor(() => expect(view.state.doc.toString()).toBe("Tokyo"));
  expect(save.mock.calls.at(-1)?.[0]).toBe("Tokyo");
  expect(readRecoveryHistory()[0].content).toBe("Kyoto");
});
