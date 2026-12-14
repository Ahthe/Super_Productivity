import { scope } from "../sync/scope";
import { openDB, type DBSchema } from "idb";
import type { Document } from "../../utils/atoms/multi-document";
import { LOCAL_STORAGE_KEYS } from "../../utils/constants";
import { dateKey } from "./navigation";

interface PaperDB extends DBSchema {
  pages: { key: string; value: Document; indexes: { date: string } };
  settings: { key: string; value: string[] };
}

export const openPages = (id = scope) =>
  openDB<PaperDB>("super-productivity-" + id, 1, {
    upgrade(db) {
      db.createObjectStore("pages", { keyPath: "id" }).createIndex("date", "dateKey", { unique: true });
      db.createObjectStore("settings");
    },
  });

let connection: ReturnType<typeof openPages> | undefined;
const database = () => (connection ??= openPages());

function importedPages(): Document[] {
  const legacy = localStorage.getItem(LOCAL_STORAGE_KEYS.DOCUMENTS);
  if (!legacy)
    return [{ id: crypto.randomUUID(), dateKey: dateKey(new Date()), content: "", lastModified: Date.now() }];
  const rows = JSON.parse(legacy);
  if (
    !Array.isArray(rows) ||
    !rows.length ||
    rows.some((d) => !d || typeof d.id !== "string" || typeof d.content !== "string") ||
    new Set(rows.map((d) => d.id)).size !== rows.length
  ) {
    throw new Error("The original Ephe pages could not be verified.");
  }
  return rows;
}

export async function readPages(): Promise<Document[]> {
  const db = await database();
  const tx = db.transaction(["pages", "settings"], "readwrite");
  const pages = tx.objectStore("pages");
  const settings = tx.objectStore("settings");
  const order = await settings.get("order");
  if (!order) {
    const rows = importedPages();
    await Promise.all([
      ...rows.map((row) => pages.add(row)),
      settings.add(
        rows.map((d) => d.id),
        "order",
      ),
      tx.done,
    ]);
    return rows;
  }
  const rows = await Promise.all(order.map((id) => pages.get(id)));
  await tx.done;
  return rows.map((row) => {
    if (!row) throw new Error("Missing page in the saved workspace.");
    return row;
  });
}

// Commit only changed pages. Check the same revision inside the write transaction
// so a delayed tab cannot silently overwrite someone else's edits.
export async function persistPages(before: Document[], after: Document[]) {
  const db = await database();
  const original = new Map(before.map((d) => [d.id, d]));
  const changed = after.filter((d) => d !== original.get(d.id));
  // Undoing carry-forward can also discard the brand new, previously absent daily page.
  const removed = after.length < before.length ? before.filter((d) => !after.some((row) => row.id === d.id)) : [];
  const reordered = after.length !== before.length || after.some((d, i) => before[i].id !== d.id);
  const tx = db.transaction(["pages", "settings"], "readwrite");
  const pages = tx.objectStore("pages");
  const settings = tx.objectStore("settings");
  try {
    const touched = [...changed, ...removed];
    const stored = await Promise.all(touched.map((d) => pages.get(d.id)));
    const stale = stored.some((row, i) => row?.version !== original.get(touched[i].id)?.version);
    if (
      stale ||
      (reordered && JSON.stringify(await settings.get("order")) !== JSON.stringify(before.map((d) => d.id)))
    ) {
      throw new Error("Another tab changed these pages.");
    }
    const ops: Promise<unknown>[] = changed.map((row) => pages.put(row));
    for (const row of removed) ops.push(pages.delete(row.id));
    if (reordered)
      ops.push(
        settings.put(
          after.map((d) => d.id),
          "order",
        ),
      );
    await Promise.all([...ops, tx.done]);
  } catch (error) {
    await tx.done.catch(() => undefined);
    throw error;
  }
}

export async function replaceSyncedPages(next: Document[]) {
  const db = await database();
  const tx = db.transaction(["pages", "settings"], "readwrite");
  const pages = tx.objectStore("pages");
  const settings = tx.objectStore("settings");
  const existingKeys = await pages.getAllKeys();
  const nextIds = new Set(next.map((d) => d.id));
  const ops: Promise<unknown>[] = [];
  for (const key of existingKeys) {
    if (!nextIds.has(key)) ops.push(pages.delete(key));
  }
  for (const row of next) {
    ops.push(pages.put(row));
  }
  ops.push(
    settings.put(
      next.map((d) => d.id),
      "order",
    ),
  );
  await Promise.all([...ops, tx.done]);
}
