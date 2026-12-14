import { scoped } from "../../features/sync/scope";
import { notifyLocalSyncChange, runWithoutSyncEcho } from "../../features/sync/events";
import { atom, getDefaultStore } from "jotai";
import { dateKey } from "../../features/pages/navigation";
import { readPages, persistPages, replaceSyncedPages } from "../../features/pages/repository";
import { LOCAL_STORAGE_KEYS } from "../constants";

export type Document = {
  retainedBlocks?: Record<string, import("../../features/calendar/timeline").Block>;
  scheduleInstants?: Record<string, { startAt?: number; endAt?: number; zone?: string }>;
  scheduleDates?: Record<string, string>;
  modules?: import("../../features/modules/registry").Module[];
  tasks?: import("../../features/goals/tasks").Task[];
  completed?: Record<string, import("../../features/goals/tasks").Done>;
  id: string;
  content: string;
  lastModified: number;
  version?: string;
  dateKey?: string;
  title?: string;
  pinned?: boolean;
};

const pages = atom<Document[]>([]);
const current = atom("");
export const saveStatusAtom = atom<"saving" | "error" | "saved">("saved");
const store = getDefaultStore();
let writes = 0;
let generation = 0;
let channel: BroadcastChannel | undefined;
const activeKey = scoped("sp:active-page");

export async function loadWorkspace() {
  const rows = await readPages();
  if (!localStorage.getItem(scoped("sp:guest:started")))
    localStorage.setItem(scoped("sp:guest:started"), dateKey(new Date()));
  const { reconcile } = await import("../../features/goals/tasks");
  const indexed = rows.map((row) =>
    row.tasks ? row : { ...row, tasks: reconcile(row, row.content), version: crypto.randomUUID() },
  );
  if (indexed.some((row, i) => row !== rows[i])) await persistPages(rows, indexed);
  store.set(pages, indexed);
  const id = localStorage.getItem(activeKey);
  const legacyIndex = Number(localStorage.getItem(LOCAL_STORAGE_KEYS.ACTIVE_DOCUMENT_INDEX));
  store.set(current, (rows.find((d) => d.id === id) ?? rows[legacyIndex] ?? rows[0]).id);
  if (typeof BroadcastChannel !== "undefined") {
    channel = new BroadcastChannel(scoped("sp:guest-pages"));
    channel.onmessage = async () => {
      if (writes || store.get(saveStatusAtom) === "error") return;
      const stamp = generation;
      try {
        const next = await readPages();
        if (stamp === generation) store.set(pages, next);
      } catch {
        store.set(saveStatusAtom, "error");
      }
    };
  }
}

type Update<T> = T | ((prev: T) => T);
export const documentsAtom = atom(
  (get) => get(pages),
  (get, set, update: Update<Document[]>) => {
    const before = get(pages);
    const next = typeof update === "function" ? update(before) : update;
    if (before === next) return;
    const known = new Set(before);
    const after = next.map((doc) => (known.has(doc) ? doc : { ...doc, version: crypto.randomUUID() }));
    set(pages, after);
    generation++;
    if (get(saveStatusAtom) === "error") return;
    set(saveStatusAtom, "saving");
    writes++;
    void persistPages(before, after)
      .then(
        () => {
          channel?.postMessage("saved");
          const beforeMap = new Map(before.map((d) => [d.id, d]));
          const afterIds = new Set(after.map((d) => d.id));
          for (const doc of after) {
            if (beforeMap.get(doc.id) !== doc) {
              notifyLocalSyncChange({
                entityType: "document",
                entityId: doc.id,
                action: "upsert",
                payload: doc as unknown as Record<string, unknown>,
                debounced: true,
              });
            }
          }
          for (const doc of before) {
            if (!afterIds.has(doc.id)) {
              notifyLocalSyncChange({
                entityType: "document",
                entityId: doc.id,
                action: "delete",
                payload: { id: doc.id },
              });
            }
          }
          const reordered = after.length !== before.length || after.some((d, i) => before[i]?.id !== d.id);
          if (reordered) {
            notifyLocalSyncChange({
              entityType: "document_order",
              entityId: "order",
              action: "upsert",
              payload: { orderedIds: after.map((d) => d.id) },
            });
          }
        },
        () => {
          store.set(saveStatusAtom, "error");
        },
      )
      .finally(() => {
        writes--;
        if (!writes && store.get(saveStatusAtom) !== "error") store.set(saveStatusAtom, "saved");
      });
  },
);

export async function applyRemoteDocuments(updater: (current: Document[]) => Document[]): Promise<Document[]> {
  return runWithoutSyncEcho(async () => {
    const before = store.get(pages);
    const next = updater(before);
    const nonEmpty = next.length
      ? next
      : [{ id: crypto.randomUUID(), dateKey: dateKey(new Date()), content: "", lastModified: Date.now() }];
    const stamped = nonEmpty.map((doc) => ({ ...doc, version: doc.version ?? crypto.randomUUID() }));
    await replaceSyncedPages(stamped);
    store.set(pages, stamped);
    const activeId = store.get(current);
    if (!stamped.some((d) => d.id === activeId)) {
      store.set(current, stamped[0].id);
      if (typeof localStorage !== "undefined") localStorage.setItem(activeKey, stamped[0].id);
    }
    generation++;
    channel?.postMessage("saved");
    return stamped;
  });
}

export const activeDocumentIndexAtom = atom(
  (get) =>
    Math.max(
      0,
      get(pages).findIndex((d) => d.id === get(current)),
    ),
  (get, set, update: Update<number>) => {
    const index = typeof update === "function" ? update(get(activeDocumentIndexAtom)) : update;
    const doc = get(pages)[index];
    if (doc) {
      set(current, doc.id);
      localStorage.setItem(activeKey, doc.id);
    }
  },
);
