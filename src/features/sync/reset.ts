import { stopFocusRuntimeForSignOut } from "../focus/timer-engine";
import { accountIdFromScope, isAccountScope, scope, userScope } from "./scope";
import { getSupabaseClient } from "./supabase";

export const RESET_CONFIRMATION_PHRASE = "RESET MY DATA";
const GENERATION_KEY_PREFIX = "sp:workspace-generation:";
const PENDING_RESET_KEY_PREFIX = "sp:reset-pending:";
const CLEANUP_LOCK_KEY_PREFIX = "sp:reset-cleanup-lock:";
const QUARANTINE_KEY_PREFIX = "sp:reset-quarantine:";

export type QuarantinedGenerationEdits = {
  userId: string;
  fromGeneration: number;
  toGeneration: number;
  capturedAt: string;
  operations: Array<{
    operationId: string;
    entityType: string;
    entityId: string;
    action: "upsert" | "delete";
    workspaceGeneration?: number;
    payload: Record<string, unknown>;
  }>;
};

export type ResetServerCounts = {
  workspaceGeneration: number;
  activePages: number;
  trashedPages: number;
  categories: number;
  goals: number;
  goalEntries: number;
  calendarBlocks: number;
  snapshots: number;
  completions: number;
};

export type ResetChallenge = {
  challengeId: string;
  operationId: string;
  workspaceGeneration: number;
  counts: ResetServerCounts;
  revisionHash?: string;
  expiresAt: string;
  reauthRequired: boolean;
};

export type ResetExecuteResult = {
  status: "completed";
  operationId: string;
  fromGeneration: number;
  workspaceGeneration: number;
  completedAt: string;
};

export type ResetStatusResult =
  | ResetExecuteResult
  | {
      status: "not_found";
      operationId: string;
      workspaceGeneration: number;
    };

export type PendingResetRecord = {
  userId: string;
  email: string;
  operationId: string;
  fromGeneration: number;
  submittedAt: number;
  committedGeneration?: number;
  cleanupIncomplete?: boolean;
};

export type ResetPreflightInput = {
  online: boolean;
  saveStatus: "saving" | "error" | "saved";
  pendingSyncCount: number;
  unresolvedRecoveryErrors: number;
  signedInUserId: string | null;
  currentScope: string;
  backendSupported: boolean;
};

export type ResetPreflightResult = {
  ok: boolean;
  blockers: string[];
};

export interface WorkspaceResetBackend {
  prepareReset(operationId: string): Promise<ResetChallenge>;
  verifyReauth(args: {
    challengeId: string;
    password?: string;
    otp?: string;
  }): Promise<{ verified: boolean; verifiedAt: string }>;
  executeReset(args: {
    challengeId: string;
    operationId: string;
    confirmationPhrase: string;
  }): Promise<ResetExecuteResult>;
  getResetStatus(operationId: string): Promise<ResetStatusResult>;
}

let testFeatureOverride: boolean | null = null;

/**
 * Production gate: Account reset stays strictly unavailable in production until
 * server protections and older-client tests pass and the owner separately enables it.
 */
export function isAccountResetFeatureEnabled(): boolean {
  if (testFeatureOverride !== null) return testFeatureOverride;
  return import.meta.env.VITE_ENABLE_ACCOUNT_RESET === "true";
}

export function setAccountResetFeatureOverrideForTests(enabled: boolean | null): void {
  testFeatureOverride = enabled;
}

export function getStoredWorkspaceGeneration(userId: string): number {
  if (typeof localStorage === "undefined") return 1;
  try {
    const raw = localStorage.getItem(`${GENERATION_KEY_PREFIX}${userId}`);
    if (!raw) return 1;
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
  } catch {
    return 1;
  }
}

export function setStoredWorkspaceGeneration(userId: string, generation: number): void {
  if (typeof localStorage === "undefined") return;
  if (!Number.isInteger(generation) || generation < 1) return;
  try {
    localStorage.setItem(`${GENERATION_KEY_PREFIX}${userId}`, String(generation));
  } catch {
    // Ignore storage quota errors
  }
}

export function readPendingReset(userId: string): PendingResetRecord | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(`${PENDING_RESET_KEY_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingResetRecord>;
    if (!parsed.operationId || !parsed.userId) return null;
    return parsed as PendingResetRecord;
  } catch {
    return null;
  }
}

export function writePendingReset(record: PendingResetRecord | null, userId: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    const key = `${PENDING_RESET_KEY_PREFIX}${userId}`;
    if (record) localStorage.setItem(key, JSON.stringify(record));
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage quota errors
  }
}

export function isCleanupLocked(userId: string): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    return localStorage.getItem(`${CLEANUP_LOCK_KEY_PREFIX}${userId}`) === "1";
  } catch {
    return false;
  }
}

export function setCleanupLocked(userId: string, locked: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    const key = `${CLEANUP_LOCK_KEY_PREFIX}${userId}`;
    if (locked) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage quota errors
  }
}

export function readQuarantinedGenerationEdits(userId: string): QuarantinedGenerationEdits[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(`${QUARANTINE_KEY_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QuarantinedGenerationEdits[]) : [];
  } catch {
    return [];
  }
}

export function saveQuarantinedGenerationEdits(entry: QuarantinedGenerationEdits): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    const existing = readQuarantinedGenerationEdits(entry.userId);
    const next = [entry, ...existing].slice(0, 10);
    localStorage.setItem(`${QUARANTINE_KEY_PREFIX}${entry.userId}`, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

export function clearQuarantinedGenerationEdits(userId: string): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(`${QUARANTINE_KEY_PREFIX}${userId}`);
  } catch {
    // Ignore storage errors
  }
}

export function evaluateResetPreflight(input: ResetPreflightInput): ResetPreflightResult {
  const blockers: string[] = [];
  if (!input.online) {
    blockers.push("You are offline. Reconnect before resetting your account.");
  }
  if (!input.backendSupported) {
    blockers.push("This sync server does not support workspace-generation reset protection yet.");
  }
  if (!input.signedInUserId || !isAccountScope(input.currentScope) || accountIdFromScope(input.currentScope) !== input.signedInUserId) {
    blockers.push("Open your signed-in account workspace to reset account data.");
  }
  if (input.saveStatus !== "saved") {
    blockers.push("Wait for local edits to finish saving before resetting.");
  }
  if (input.pendingSyncCount > 0) {
    blockers.push(`${input.pendingSyncCount} unsynced change${input.pendingSyncCount === 1 ? "" : "s"} still pending. Wait for sync to finish first.`);
  }
  if (input.unresolvedRecoveryErrors > 0) {
    blockers.push("Resolve local storage or recovery errors before resetting.");
  }
  return { ok: blockers.length === 0, blockers };
}

export function isGenerationMismatchError(error: unknown): boolean {
  const msg =
    typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  return /generation_mismatch/i.test(msg);
}

export function createSupabaseResetBackend(): WorkspaceResetBackend | null {
  const client = getSupabaseClient();
  if (!client) return null;
  return {
    async prepareReset(operationId: string): Promise<ResetChallenge> {
      const { data, error } = await client.rpc("sp_prepare_workspace_reset", {
        p_operation_id: operationId,
      });
      if (error || !data) {
        throw new Error(error?.message ?? "Reset preparation failed");
      }
      return data as ResetChallenge;
    },
    async verifyReauth(args): Promise<{ verified: boolean; verifiedAt: string }> {
      const { data, error } = await client.functions.invoke("workspace-reset-reauth", {
        body: {
          challengeId: args.challengeId,
          ...(args.password ? { password: args.password } : {}),
          ...(args.otp ? { otp: args.otp } : {}),
        },
      });
      if (error || !data || !(data as { verified?: boolean }).verified) {
        throw new Error(error?.message ?? "Identity verification failed. Try again.");
      }
      return data as { verified: boolean; verifiedAt: string };
    },
    async executeReset(args): Promise<ResetExecuteResult> {
      const { data, error } = await client.rpc("sp_execute_workspace_reset", {
        p_challenge_id: args.challengeId,
        p_operation_id: args.operationId,
        p_confirmation_phrase: args.confirmationPhrase,
      });
      if (error || !data) {
        throw new Error(error?.message ?? "Account reset failed");
      }
      return data as ResetExecuteResult;
    },
    async getResetStatus(operationId: string): Promise<ResetStatusResult> {
      const { data, error } = await client.rpc("sp_get_workspace_reset_status", {
        p_operation_id: operationId,
      });
      if (error || !data) {
        throw new Error(error?.message ?? "Could not check reset status");
      }
      return data as ResetStatusResult;
    },
  };
}

export type ScopedCleanupResult = {
  ok: boolean;
  blockedDatabases: string[];
};

function deleteDatabaseWithBlockCheck(
  name: string,
  timeoutMs = 2500,
): Promise<{ deleted: boolean; blocked: boolean }> {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve({ deleted: true, blocked: false });
      return;
    }
    let settled = false;
    const finish = (res: { deleted: boolean; blocked: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    const timer = setTimeout(() => finish({ deleted: false, blocked: true }), timeoutMs);
    try {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => finish({ deleted: true, blocked: false });
      req.onerror = () => finish({ deleted: false, blocked: false });
      req.onblocked = () => finish({ deleted: false, blocked: true });
    } catch {
      finish({ deleted: false, blocked: false });
    }
  });
}

/**
 * Precisely deletes ONLY account-scoped local state for `userId` while preserving:
 * - Supabase auth session / tokens (`sp:supabase-auth*`)
 * - Guest workspace (`ephe:*`, `sp:guest:*`, `sp:category-colors`, etc.)
 * - Other accounts (`sp:user-<other>:*`)
 * - Workspace pointer (`sp:workspace`) & account metadata (`sp:accounts`)
 */
export async function purgeAccountLocalStateForReset(
  userId: string,
  options?: {
    newGeneration: number;
    deleteDb?: (name: string) => Promise<{ deleted: boolean; blocked: boolean }>;
    stopRuntime?: () => void;
    broadcastReset?: boolean;
  },
): Promise<ScopedCleanupResult> {
  const id = userScope(userId);
  const prefix = `sp:${id}:`;

  // 1. Stop running focus timers & ambient sounds immediately
  if (options?.stopRuntime) {
    options.stopRuntime();
  } else if (scope === id) {
    stopFocusRuntimeForSignOut();
  }

  // 2. Notify sibling tabs for the same account to halt writers and reload cleanly
  if (options?.broadcastReset !== false && typeof BroadcastChannel !== "undefined") {
    try {
      const ch = new BroadcastChannel("sp:account-reset");
      ch.postMessage({ type: "account-reset", userId, generation: options?.newGeneration ?? 2 });
      ch.close();
    } catch {
      // Ignore BroadcastChannel errors
    }
  }

  // 3. Delete strictly owner-scoped localStorage keys (NEVER localStorage.clear(), NEVER auth/guest/other accounts)
  if (typeof localStorage !== "undefined") {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
  }

  // 4. Delete ONLY account-scoped IndexedDB databases and detect blocked handles
  const dbNames = [
    `super-productivity-${id}`,
    `super-productivity-calendar-${id}`,
    `super-productivity-sync-${id}`,
  ];
  const deleter = options?.deleteDb ?? deleteDatabaseWithBlockCheck;
  const results = await Promise.all(dbNames.map(async (name) => ({ name, ...(await deleter(name)) })));
  const blockedDatabases = results.filter((r) => !r.deleted || r.blocked).map((r) => r.name);

  if (options?.newGeneration) {
    setStoredWorkspaceGeneration(userId, options.newGeneration);
  }

  if (blockedDatabases.length > 0) {
    // Keep workspace locked for safe recovery retry without repeating server deletion
    setCleanupLocked(userId, true);
    return { ok: false, blockedDatabases };
  }

  setCleanupLocked(userId, false);
  writePendingReset(null, userId);
  return { ok: true, blockedDatabases: [] };
}

/**
 * Resolves a pending reset operation after an interrupted response or network drop.
 * Queries server status with the exact same operationId instead of issuing a second reset.
 */
export async function recoverPendingResetOutcome(options: {
  userId: string;
  backend: WorkspaceResetBackend;
  deleteDb?: (name: string) => Promise<{ deleted: boolean; blocked: boolean }>;
  stopRuntime?: () => void;
}): Promise<{
  outcome: "none" | "completed_and_cleaned" | "completed_cleanup_blocked" | "not_committed";
  workspaceGeneration?: number;
  blockedDatabases?: string[];
}> {
  const pending = readPendingReset(options.userId);
  if (!pending) return { outcome: "none" };

  // If server already committed previously and only local cleanup was blocked, retry local cleanup only
  if (pending.committedGeneration && pending.cleanupIncomplete) {
    const cleanup = await purgeAccountLocalStateForReset(options.userId, {
      newGeneration: pending.committedGeneration,
      deleteDb: options.deleteDb,
      stopRuntime: options.stopRuntime,
    });
    return cleanup.ok
      ? { outcome: "completed_and_cleaned", workspaceGeneration: pending.committedGeneration }
      : {
          outcome: "completed_cleanup_blocked",
          workspaceGeneration: pending.committedGeneration,
          blockedDatabases: cleanup.blockedDatabases,
        };
  }

  const status = await options.backend.getResetStatus(pending.operationId);
  if (status.status === "completed") {
    writePendingReset(
      { ...pending, committedGeneration: status.workspaceGeneration, cleanupIncomplete: true },
      options.userId,
    );
    const cleanup = await purgeAccountLocalStateForReset(options.userId, {
      newGeneration: status.workspaceGeneration,
      deleteDb: options.deleteDb,
      stopRuntime: options.stopRuntime,
    });
    return cleanup.ok
      ? { outcome: "completed_and_cleaned", workspaceGeneration: status.workspaceGeneration }
      : {
          outcome: "completed_cleanup_blocked",
          workspaceGeneration: status.workspaceGeneration,
          blockedDatabases: cleanup.blockedDatabases,
        };
  }

  // Server confirmed operation did not commit -> clear pending marker and keep workspace intact
  writePendingReset(null, options.userId);
  return { outcome: "not_committed", workspaceGeneration: status.workspaceGeneration };
}
