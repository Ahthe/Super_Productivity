import { atom, getDefaultStore } from "jotai";
import { scope, scoped } from "./scope";

export const RECOVERY_HISTORY_KEY = "sp:recovery-history";
const MAX_RECOVERY_ENTRIES = 60;

export type RecoveryEntryKind = "overlapping_edit" | "deleted_while_edited" | "date_collision";

export type RecoveryEntry = {
  id: string;
  documentId: string;
  title: string;
  content: string;
  savedAt: string;
  kind: RecoveryEntryKind;
  summary: string;
};

function isValidRecoveryEntry(raw: unknown): raw is RecoveryEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    r.id.length > 0 &&
    typeof r.documentId === "string" &&
    typeof r.title === "string" &&
    typeof r.content === "string" &&
    typeof r.savedAt === "string" &&
    (r.kind === "overlapping_edit" || r.kind === "deleted_while_edited" || r.kind === "date_collision")
  );
}

export function readRecoveryHistory(workspaceScope = scope): RecoveryEntry[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(scoped(RECOVERY_HISTORY_KEY, workspaceScope));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidRecoveryEntry);
  } catch {
    return [];
  }
}

export function writeRecoveryHistory(entries: RecoveryEntry[], workspaceScope = scope): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    const trimmed = entries.slice(0, MAX_RECOVERY_ENTRIES);
    localStorage.setItem(scoped(RECOVERY_HISTORY_KEY, workspaceScope), JSON.stringify(trimmed));
    return true;
  } catch {
    return false;
  }
}

const baseRecoveryAtom = atom<RecoveryEntry[]>(readRecoveryHistory());

export const recoveryHistoryAtom = atom((get) => get(baseRecoveryAtom));

/**
 * Durably saves an alternate or deleted-while-edited document version into the
 * account-scoped Recovery History (accessible via System → Activity & history → Recovery).
 * Deduplicates consecutive identical recoveries for the same document.
 */
export function saveRecoveryEntry(
  input: Omit<RecoveryEntry, "id" | "savedAt">,
  workspaceScope = scope,
): RecoveryEntry | null {
  if (!input.content.trim()) return null;
  const existing = readRecoveryHistory(workspaceScope);
  const duplicate = existing.find(
    (e) => e.documentId === input.documentId && e.content === input.content && e.kind === input.kind,
  );
  if (duplicate) return duplicate;

  const entry: RecoveryEntry = {
    ...input,
    id: crypto.randomUUID(),
    savedAt: new Date().toISOString(),
  };
  const next = [entry, ...existing].slice(0, MAX_RECOVERY_ENTRIES);
  if (!writeRecoveryHistory(next, workspaceScope)) {
    throw new Error("Could not save recovery history. Check available device storage.");
  }
  if (workspaceScope === scope) {
    getDefaultStore().set(baseRecoveryAtom, next);
  }
  return entry;
}

export function deleteRecoveryEntry(id: string, workspaceScope = scope): void {
  const next = readRecoveryHistory(workspaceScope).filter((e) => e.id !== id);
  if (!writeRecoveryHistory(next, workspaceScope)) return;
  if (workspaceScope === scope) {
    getDefaultStore().set(baseRecoveryAtom, next);
  }
}

export function clearRecoveryHistory(workspaceScope = scope): void {
  if (!writeRecoveryHistory([], workspaceScope)) return;
  if (workspaceScope === scope) {
    getDefaultStore().set(baseRecoveryAtom, []);
  }
}

export function refreshRecoveryHistoryAtom(workspaceScope = scope): void {
  if (workspaceScope === scope) {
    getDefaultStore().set(baseRecoveryAtom, readRecoveryHistory(workspaceScope));
  }
}
