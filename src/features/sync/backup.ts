import { hasOverlappingTargets, periodStart } from "../goals/targets";
import { getDefaultStore } from "jotai";
import { documentsAtom, saveStatusAtom, trashedDocumentsAtom, type Document } from "../../utils/atoms/multi-document";
import { openPages } from "../pages/repository";
import { storage } from "../calendar/storage";
import type { Block } from "../calendar/timeline";
import { HISTORICAL_ACTIVITY_KEY, isValidHistoricalRecord } from "../goals/historical-activity";
import { FITNESS_STORAGE_KEY, countFitnessRecords, normalizeFitnessData } from "../fitness/model";
import { validCategoryColor } from "../goals/category-colors";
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
  HISTORICAL_ACTIVITY_KEY,
  FITNESS_STORAGE_KEY,
] as const;

export type Backup = {
  format: "super-productivity";
  version: 1;
  created: string;
  zone: string;
  pages: Document[];
  trashedPages?: Document[];
  blocks: Block[];
  fields: Partial<Record<(typeof keys)[number], string>>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function fields(id: string) {
  const values: Backup["fields"] = {};
  for (const key of keys) {
    const raw = localStorage.getItem(scoped(key, id));
    if (raw !== null) values[key] = raw;
  }
  return values;
}

export async function checksum(data: Backup) {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function buildBackupData(workspaceScope = scope): Promise<Backup> {
  const store = getDefaultStore();
  const db = await storage(workspaceScope);
  try {
    const blocks = await db.getAll("blocks");
    const trashed = store.get(trashedDocumentsAtom);
    return {
      format: "super-productivity",
      version: 1,
      created: new Date().toISOString(),
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      pages: store.get(documentsAtom),
      ...(trashed.length ? { trashedPages: trashed } : {}),
      blocks,
      fields: fields(workspaceScope),
    };
  } finally {
    db.close();
  }
}

export async function download() {
  const data = await buildBackupData(scope);
  const text = JSON.stringify({ data, checksum: await checksum(data) });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  link.download = `super-productivity-${data.created.slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 3000);
}

function unique(rows: unknown): rows is Array<{ id: string } & Record<string, unknown>> {
  return (
    Array.isArray(rows) &&
    rows.every((r) => isPlainObject(r) && typeof r.id === "string" && r.id.length > 0) &&
    new Set(rows.map((r) => (r as { id: string }).id)).size === rows.length
  );
}

export function validateBackup(
  raw: unknown,
): { goals: number; snapshots: number; trashedPages: number; fitnessRecords: number } {
  if (!isPlainObject(raw)) throw Error("Invalid backup");
  if (raw.format !== "super-productivity" || raw.version !== 1) throw Error("Invalid backup");
  if (!Array.isArray(raw.pages) || !Array.isArray(raw.blocks) || !isPlainObject(raw.fields)) {
    throw Error("Invalid backup");
  }
  if (raw.trashedPages !== undefined && !Array.isArray(raw.trashedPages)) {
    throw Error("Invalid backup");
  }
  for (const [k, v] of Object.entries(raw.fields)) {
    if (!keys.includes(k as (typeof keys)[number]) || typeof v !== "string") {
      throw Error("Invalid backup");
    }
  }

  const data = raw as unknown as Backup;
  const goalsRaw: unknown = JSON.parse(data.fields["sp:guest:goals"] ?? '{"categories":[],"goals":[],"entries":[]}');
  if (!isPlainObject(goalsRaw)) throw Error("Invalid backup");
  const goals = goalsRaw as unknown as Goals;
  const history: unknown = JSON.parse(data.fields["ephe:completed-tasks"] ?? "[]");
  const snapshots: unknown = JSON.parse(data.fields["ephe:snapshots"] ?? "[]");
  const single: unknown = JSON.parse(data.fields["ephe:editor-content"] ?? '""');
  const historicalRaw: unknown = JSON.parse(data.fields[HISTORICAL_ACTIVITY_KEY] ?? "[]");
  let fitnessRecords = 0;
  if (data.fields[FITNESS_STORAGE_KEY] !== undefined) {
    const fitnessRaw: unknown = JSON.parse(data.fields[FITNESS_STORAGE_KEY]);
    if (!isPlainObject(fitnessRaw)) throw Error("Invalid backup");
    if (
      (fitnessRaw.workouts !== undefined && !unique(fitnessRaw.workouts)) ||
      (fitnessRaw.calories !== undefined && !unique(fitnessRaw.calories)) ||
      (fitnessRaw.bodyWeights !== undefined && !unique(fitnessRaw.bodyWeights))
    ) {
      throw Error("Invalid backup");
    }
    fitnessRecords = countFitnessRecords(normalizeFitnessData(fitnessRaw));
  }

  const trashedPages = data.trashedPages ?? [];
  const allPages: unknown[] = [...data.pages, ...trashedPages];

  if (
    !data.pages.length ||
    !unique(allPages) ||
    !unique(data.blocks) ||
    !unique(goals.goals) ||
    !unique(goals.categories) ||
    !unique(goals.entries) ||
    !Array.isArray(history) ||
    !Array.isArray(snapshots) ||
    !Array.isArray(historicalRaw) ||
    historicalRaw.some((item) => !isValidHistoricalRecord(item)) ||
    typeof single !== "string"
  ) {
    throw Error("Invalid backup");
  }

  for (const goal of goals.goals) {
    const versions = goal.targetHistory;
    if (versions == null) continue;
    if (!unique(versions) || versions.some(v => {
      if (v.goalId !== goal.id || !Number.isFinite(v.amount) || v.amount <= 0 ||
          (v.period !== "weekly" && v.period !== "monthly")) return true;
      return [v.from, ...(v.to === undefined ? [] : [v.to])].some(date =>
        typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date ||
        periodStart(date, v.period) !== date);
    }) || hasOverlappingTargets(versions)) throw Error("Invalid target history");
  }

  // Enforce unique live date keys across active pages and valid trashedAt semantics
  const liveDates = new Set<string>();
  for (const page of data.pages) {
    if (page.trashedAt !== undefined) throw Error("Invalid backup");
    if (page.dateKey !== undefined) {
      if (typeof page.dateKey !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(page.dateKey) || liveDates.has(page.dateKey)) {
        throw Error("Invalid backup");
      }
      liveDates.add(page.dateKey);
    }
  }
  for (const trashed of trashedPages) {
    if (typeof trashed.trashedAt !== "number" || !Number.isFinite(trashed.trashedAt) || trashed.dateKey !== undefined) {
      throw Error("Invalid backup");
    }
  }

  if (
    [...goals.goals, ...goals.categories].some((g) => typeof g.name !== "string" || typeof g.alias !== "string") ||
    goals.categories.some((c) => c.color !== undefined && validCategoryColor(c.color) === undefined) ||
    goals.entries.some((e) => typeof e.date !== "string" || !Number.isFinite(e.amount)) ||
    (allPages as Document[]).some(
      (p) =>
        typeof p.content !== "string" ||
        (p.tasks !== undefined &&
          (!unique(p.tasks) ||
            p.tasks.some(
              (t) =>
                typeof t.title !== "string" || !Number.isInteger(t.from) || t.from < 0 || t.from > p.content.length,
            ))) ||
        (p.modules !== undefined &&
          (!unique(p.modules) ||
            p.modules.some(
              (m) =>
                typeof m.kind !== "string" ||
                !Object.hasOwn(registry, m.kind) ||
                Boolean(registry[m.kind as keyof typeof registry].ephemeral) ||
                !m.pinned ||
                !Number.isInteger(m.at) ||
                m.at < 0 ||
                m.at > p.content.length,
            ))) ||
        (p.dateKey !== undefined && (typeof p.dateKey !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(p.dateKey))) ||
        (p.trashedDateKey !== undefined &&
          (typeof p.trashedDateKey !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(p.trashedDateKey))),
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
  ) {
    throw Error("Invalid backup");
  }

  return {
    goals: goals.goals.length,
    snapshots: snapshots.length,
    trashedPages: trashedPages.length,
    fitnessRecords,
  };
}

export async function preview(file: File) {
  const parsed: unknown = JSON.parse(await file.text());
  if (!isPlainObject(parsed) || !isPlainObject(parsed.data) || typeof parsed.checksum !== "string") {
    throw Error("Invalid backup");
  }
  const data = parsed.data as unknown as Backup;
  if (data.format !== "super-productivity" || data.version !== 1 || (await checksum(data)) !== parsed.checksum) {
    throw Error("Invalid backup");
  }
  return { data, ...validateBackup(data) };
}

export async function restore(data: Backup) {
  validateBackup(data);
  const id = crypto.randomUUID();
  const db = await openPages(id);
  const cal = await storage(id);
  try {
    const tx = db.transaction(["pages", "settings"], "readwrite");
    const order = data.pages.map((p) => p.id);
    const trashedPages = data.trashedPages ?? [];
    await Promise.all([
      ...trashedPages.map((p) => tx.objectStore("pages").add(p)),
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

    // Verify restored active pages, trashed pages, ordering, calendar blocks, and scoped fields
    const savedActive = await Promise.all(order.map((key) => db.get("pages", key)));
    const savedTrashed = await Promise.all(trashedPages.map((p) => db.get("pages", p.id)));
    const allSaved = await db.getAll("pages");
    const blocks = await cal.getAll("blocks");
    if (
      allSaved.length !== data.pages.length + trashedPages.length ||
      JSON.stringify(savedActive) !== JSON.stringify(data.pages) ||
      JSON.stringify(savedTrashed) !== JSON.stringify(trashedPages) ||
      JSON.stringify(blocks) !== JSON.stringify(data.blocks) ||
      JSON.stringify(fields(id)) !== JSON.stringify(data.fields) ||
      JSON.stringify(await db.get("settings", "order")) !== JSON.stringify(order)
    ) {
      throw Error("Verification failed");
    }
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
