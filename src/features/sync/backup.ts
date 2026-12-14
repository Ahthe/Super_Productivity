import { getDefaultStore } from "jotai";
import { documentsAtom, saveStatusAtom, type Document } from "../../utils/atoms/multi-document";
import { openPages } from "../pages/repository";
import { storage } from "../calendar/storage";
import type { Block } from "../calendar/timeline";
import type { Goals } from "../goals/model";
import { scope, scoped, copies } from "./scope";
import { registry } from "../modules/registry";

const keys = [
  "sp:guest:started",
  "sp:guest:goals",
  "ephe:completed-tasks",
  "ephe:snapshots",
  "ephe:editor-content",
  "sp:active-page",
] as const;
type Backup = {
  format: "super-productivity";
  version: 1;
  created: string;
  zone: string;
  pages: Document[];
  blocks: Block[];
  fields: Partial<Record<(typeof keys)[number], string>>;
};
function fields(id: string) {
  const values: Backup["fields"] = {};
  for (const key of keys) {
    const raw = localStorage.getItem(scoped(key, id));
    if (raw !== null) values[key] = raw;
  }
  return values;
}
async function checksum(data: Backup) {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}
export async function download() {
  const store = getDefaultStore();
  const db = await storage();
  try {
    const blocks = await db.getAll("blocks");
    const data: Backup = {
      format: "super-productivity",
      version: 1,
      created: new Date().toISOString(),
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      pages: store.get(documentsAtom),
      blocks,
      fields: fields(scope),
    };
    const text = JSON.stringify({ data, checksum: await checksum(data) });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    link.download = "super-productivity-" + data.created.slice(0, 10) + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 3000);
  } finally {
    db.close();
  }
}
function unique(rows: { id: string }[]) {
  return (
    Array.isArray(rows) &&
    rows.every((r) => typeof r.id === "string" && r.id.length > 0) &&
    new Set(rows.map((r) => r.id)).size === rows.length
  );
}
function validate(data: Backup) {
  const goals: Goals = JSON.parse(data.fields["sp:guest:goals"] ?? '{"categories":[],"goals":[],"entries":[]}');
  const history = JSON.parse(data.fields["ephe:completed-tasks"] ?? "[]");
  const snapshots = JSON.parse(data.fields["ephe:snapshots"] ?? "[]");
  const single = JSON.parse(data.fields["ephe:editor-content"] ?? '""');
  if (
    !data.pages.length ||
    !unique(data.pages) ||
    !unique(data.blocks) ||
    !unique(goals.goals) ||
    !unique(goals.categories) ||
    !unique(goals.entries) ||
    [...goals.goals, ...goals.categories].some((g) => typeof g.name !== "string" || typeof g.alias !== "string") ||
    goals.entries.some((e) => typeof e.date !== "string" || !Number.isFinite(e.amount)) ||
    !Array.isArray(history) ||
    !Array.isArray(snapshots) ||
    typeof single !== "string" ||
    data.pages.some(
      (p) =>
        typeof p.content !== "string" ||
        (p.tasks &&
          (!unique(p.tasks) ||
            p.tasks.some(
              (t) =>
                typeof t.title !== "string" || !Number.isInteger(t.from) || t.from < 0 || t.from > p.content.length,
            ))) ||
        (p.modules &&
          (!unique(p.modules) ||
            p.modules.some(
              (m) =>
                !Object.hasOwn(registry, m.kind) ||
                !m.pinned ||
                !Number.isInteger(m.at) ||
                m.at < 0 ||
                m.at > p.content.length,
            ))) ||
        (p.dateKey && !/^\d{4}-\d{2}-\d{2}$/.test(p.dateKey)),
    ) ||
    data.blocks.some(
      (b) =>
        typeof b.title !== "string" ||
        typeof b.date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(b.date) ||
        !Number.isInteger(b.start) ||
        !Number.isInteger(b.end) ||
        b.start < 0 ||
        b.start >= 1440 ||
        b.end <= b.start ||
        b.end > b.start + 1440,
    )
  )
    throw Error("Invalid backup");
  return { goals: goals.goals.length, snapshots: snapshots.length };
}
export async function preview(file: File) {
  const parsed = JSON.parse(await file.text());
  const data: Backup = parsed.data;
  if (data?.format !== "super-productivity" || data.version !== 1 || (await checksum(data)) !== parsed.checksum)
    throw Error("Invalid backup");
  return { data, ...validate(data) };
}
export async function restore(data: Backup) {
  const id = crypto.randomUUID();
  const db = await openPages(id);
  const cal = await storage(id);
  try {
    const tx = db.transaction(["pages", "settings"], "readwrite");
    const order = data.pages.map((p) => p.id);
    await Promise.all([
      ...data.pages.map((p) => tx.objectStore("pages").add(p)),
      tx.objectStore("settings").add(order, "order"),
      tx.done,
    ]);
    const ct = cal.transaction("blocks", "readwrite");
    await Promise.all([...data.blocks.map((b) => ct.store.add(b)), ct.done]);
    for (const key of keys) {
      const value = data.fields[key];
      if (value !== undefined) localStorage.setItem(scoped(key, id), value);
    }
    const saved = await Promise.all(order.map((key) => db.get("pages", key)));
    const blocks = await cal.getAll("blocks");
    if (
      JSON.stringify(saved) !== JSON.stringify(data.pages) ||
      JSON.stringify(blocks) !== JSON.stringify(data.blocks) ||
      JSON.stringify(fields(id)) !== JSON.stringify(data.fields) ||
      JSON.stringify(await db.get("settings", "order")) !== JSON.stringify(order)
    )
      throw Error("Verification failed");
    if (getDefaultStore().get(saveStatusAtom) !== "saved") throw Error("Wait for edits to save");
    localStorage.setItem("sp:copies", JSON.stringify([...copies(), { id, created: new Date().toISOString() }]));
    return id;
  } catch (error) {
    for (const key of keys) localStorage.removeItem(scoped(key, id));
    db.close();
    cal.close();
    indexedDB.deleteDatabase(db.name);
    indexedDB.deleteDatabase(cal.name);
    throw error;
  } finally {
    db.close();
    cal.close();
  }
}
