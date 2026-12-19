// A tab keeps its original scope for its lifetime. Never redirect a pending write on a switch.
export const guest = "guest";
const ACCOUNT_PREFIX = "user-";
const WORKSPACE_KEY = "sp:workspace";
const COPIES_KEY = "sp:copies";
const ACCOUNTS_KEY = "sp:accounts";

export type AccountWorkspaceMeta = {
  userId: string;
  email?: string;
  mode: "cloud" | "imported" | "local";
  initializedAt: string;
  importFingerprint?: string;
};

export function userScope(userId: string): string {
  return ACCOUNT_PREFIX + userId;
}

export function isAccountScope(id: string): boolean {
  return id.startsWith(ACCOUNT_PREFIX) && id.length > ACCOUNT_PREFIX.length;
}

export function accountIdFromScope(id: string): string | null {
  return isAccountScope(id) ? id.slice(ACCOUNT_PREFIX.length) : null;
}

function current() {
  if (typeof window === "undefined") return guest;
  try {
    return window.localStorage.getItem(WORKSPACE_KEY) || guest;
  } catch {
    return guest;
  }
}

export const scope = current();

export function scoped(key: string, id = scope) {
  return id === guest ? key : "sp:" + id + ":" + key;
}

export function copies(): { id: string; created: string }[] {
  if (typeof localStorage === "undefined") return [];
  try {
    return JSON.parse(localStorage.getItem(COPIES_KEY) ?? "[]");
  } catch {
    return [];
  }
}

export function accountWorkspaces(): Record<string, AccountWorkspaceMeta> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(ACCOUNTS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function getAccountWorkspaceMeta(userId: string): AccountWorkspaceMeta | null {
  return accountWorkspaces()[userId] ?? null;
}

export function saveAccountWorkspaceMeta(meta: AccountWorkspaceMeta): void {
  if (typeof localStorage === "undefined") return;
  const all = accountWorkspaces();
  all[meta.userId] = meta;
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(all));
}

export function removeAccountWorkspaceMeta(userId: string): void {
  if (typeof localStorage === "undefined") return;
  const all = accountWorkspaces();
  delete all[userId];
  localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(all));
}

export function switchWorkspace(id: string) {
  const validCopy = copies().some((c) => c.id === id);
  const validAccount = isAccountScope(id);
  if (id !== guest && !validCopy && !validAccount) throw Error("Unknown local copy");
  localStorage.setItem(WORKSPACE_KEY, id);
  location.reload();
}

export function setWorkspaceWithoutReload(id: string) {
  localStorage.setItem(WORKSPACE_KEY, id);
}

const SCOPED_LOCAL_KEYS = [
  "sp:guest:started",
  "sp:guest:goals",
  "sp:guest:historical-activity",
  "sp:fitness:v1",
  "sp:prayer-prefs:v1",
  "sp:superlog:unit",
  "sp:superlog:protein",
  "sp:superlog:goal",
  "sp:category-colors",
  "sp:recovery-history",
  "sp:focus:session",
  "sp:focus:prefs",
  "sp:focus:claim",
  "sp:focus:ledger",
  "sp:focus:ambience",
  "sp:focus:deepwork",
  "ephe:completed-tasks",
  "ephe:snapshots",
  "ephe:editor-content",
  "sp:active-page",
  "ephe:documents",
  "ephe:active-document-index",
] as const;

function deleteDatabaseAsync(name: string): Promise<void> {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve();
      return;
    }
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Purges all cached private local data for a signed-out account workspace.
 * Never touches guest data or other accounts' workspaces.
 */
export async function purgeAccountWorkspace(userId: string): Promise<void> {
  const id = userScope(userId);
  const prefix = "sp:" + id + ":";
  if (typeof localStorage !== "undefined") {
    for (const key of SCOPED_LOCAL_KEYS) {
      localStorage.removeItem(scoped(key, id));
    }
    // Also purge owner-scoped Mew memory mirror & same-day chat session (cloud memories stay safe in Supabase)
    localStorage.removeItem(`sp:mew:memory:v2:${userId}`);
    localStorage.removeItem(`sp:mew:session:v1:${userId}`);
    const extra: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) extra.push(key);
    }
    for (const key of extra) localStorage.removeItem(key);
  }
  removeAccountWorkspaceMeta(userId);

  await Promise.all([
    deleteDatabaseAsync("super-productivity-" + id),
    deleteDatabaseAsync("super-productivity-calendar-" + id),
    deleteDatabaseAsync("super-productivity-sync-" + id),
  ]);

  // Clear any non-static runtime caches that might hold transient responses.
  if (typeof caches !== "undefined") {
    try {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => /supabase|auth|api|sync/i.test(name))
          .map((name) => caches.delete(name)),
      );
    } catch {
      // Ignore CacheStorage errors in restricted environments.
    }
  }
}
