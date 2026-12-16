import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateResetPreflight,
  getStoredWorkspaceGeneration,
  isAccountResetFeatureEnabled,
  isCleanupLocked,
  isGenerationMismatchError,
  purgeAccountLocalStateForReset,
  readPendingReset,
  recoverPendingResetOutcome,
  RESET_CONFIRMATION_PHRASE,
  setAccountResetFeatureOverrideForTests,
  setStoredWorkspaceGeneration,
  writePendingReset,
  type ResetChallenge,
  type ResetExecuteResult,
  type ResetServerCounts,
  type ResetStatusResult,
  type WorkspaceResetBackend,
} from "./reset";

function installMemoryStorage(): void {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
}

type SyntheticAccountState = {
  userId: string;
  email: string;
  generation: number;
  documents: Map<string, { id: string; content: string; trashed?: boolean }>;
  goals: Map<string, { id: string; name: string }>;
  entries: Map<string, { id: string; goalId: string; amount: number }>;
  blocks: Map<string, { id: string; title: string }>;
  snapshots: Map<string, { id: string; content: string }>;
  completions: Map<string, { id: string }>;
  challenges: Map<
    string,
    {
      challengeId: string;
      operationId: string;
      expectedGeneration: number;
      countsSignature: string;
      expiresAtMs: number;
      used: boolean;
    }
  >;
  completedOps: Map<string, ResetExecuteResult>;
};

/**
 * In-memory faithful mirror of Proposed Migration 007's server-side invariants:
 * - owner-scoped auth derivation
 * - fresh auth requirement (<= 300s)
 * - single-use short-lived challenge bound to owner, operationId, generation & counts
 * - atomic delete + generation increment
 * - generation enforcement rejecting stale devices AND legacy clients omitting generation when gen > 1
 */
class SyntheticResetServer {
  readonly accounts = new Map<string, SyntheticAccountState>();
  nowMs = new Date("2026-12-16T12:00:00Z").getTime();
  failNextTransaction = false;

  createAccount(userId: string, email: string): SyntheticAccountState {
    const state: SyntheticAccountState = {
      userId,
      email,
      generation: 1,
      documents: new Map(),
      goals: new Map(),
      entries: new Map(),
      blocks: new Map(),
      snapshots: new Map(),
      completions: new Map(),
      challenges: new Map(),
      completedOps: new Map(),
    };
    this.accounts.set(userId, state);
    return state;
  }

  private getCounts(acc: SyntheticAccountState): ResetServerCounts {
    let activePages = 0;
    let trashedPages = 0;
    for (const d of acc.documents.values()) {
      if (d.trashed) trashedPages++;
      else activePages++;
    }
    return {
      workspaceGeneration: acc.generation,
      activePages,
      trashedPages,
      categories: acc.goals.size > 0 ? 1 : 0,
      goals: acc.goals.size,
      goalEntries: acc.entries.size,
      calendarBlocks: acc.blocks.size,
      snapshots: acc.snapshots.size,
      completions: acc.completions.size,
    };
  }

  /**
   * Simulates `sync_push_batch(device_id, ops, p_expected_generation)`.
   * Legacy clients pass `expectedGeneration = undefined`.
   */
  pushDocument(args: {
    callerUserId: string;
    docId: string;
    content: string;
    expectedGeneration?: number;
  }): { ok: true; generation: number } {
    const acc = this.accounts.get(args.callerUserId);
    if (!acc) throw new Error("Authentication required");
    if (args.expectedGeneration === undefined) {
      if (acc.generation > 1) {
        throw new Error(`generation_mismatch: client upgrade required after workspace reset (server=${acc.generation})`);
      }
    } else if (args.expectedGeneration !== acc.generation) {
      throw new Error(
        `generation_mismatch: stale workspace generation (client=${args.expectedGeneration}, server=${acc.generation})`,
      );
    }
    acc.documents.set(args.docId, { id: args.docId, content: args.content });
    return { ok: true, generation: acc.generation };
  }

  backendFor(callerUserId: string, getAuthIatSec: () => number): WorkspaceResetBackend {
    return {
      prepareReset: async (operationId: string): Promise<ResetChallenge> => {
        const acc = this.accounts.get(callerUserId);
        if (!acc) throw new Error("Authentication required");
        const counts = this.getCounts(acc);
        const challengeId = `chal-${Math.random().toString(36).slice(2)}-${Date.now()}`;
        const expiresAtMs = this.nowMs + 5 * 60_000;
        const authAgeSec = Math.floor(this.nowMs / 1000) - getAuthIatSec();
        // Invalidate previous unused challenges
        for (const [k, ch] of acc.challenges) {
          if (!ch.used) acc.challenges.delete(k);
        }
        acc.challenges.set(challengeId, {
          challengeId,
          operationId,
          expectedGeneration: acc.generation,
          countsSignature: JSON.stringify(counts),
          expiresAtMs,
          used: false,
        });
        return {
          challengeId,
          operationId,
          workspaceGeneration: acc.generation,
          counts,
          expiresAt: new Date(expiresAtMs).toISOString(),
          authFresh: authAgeSec >= 0 && authAgeSec <= 300,
        };
      },

      executeReset: async ({ challengeId, operationId, confirmationPhrase }): Promise<ResetExecuteResult> => {
        const acc = this.accounts.get(callerUserId);
        if (!acc) throw new Error("Authentication required");
        if (confirmationPhrase !== RESET_CONFIRMATION_PHRASE) {
          throw new Error("Confirmation phrase mismatch");
        }
        const existing = acc.completedOps.get(operationId);
        if (existing) return existing;

        const authAgeSec = Math.floor(this.nowMs / 1000) - getAuthIatSec();
        if (authAgeSec < 0 || authAgeSec > 300) {
          throw new Error("Fresh authentication required before resetting account data");
        }

        const ch = acc.challenges.get(challengeId);
        if (!ch || ch.operationId !== operationId) {
          throw new Error("Invalid or mismatched reset confirmation token");
        }
        if (ch.used || ch.expiresAtMs <= this.nowMs) {
          throw new Error("Reset confirmation token expired or already used");
        }

        const liveCounts = this.getCounts(acc);
        if (acc.generation !== ch.expectedGeneration) {
          throw new Error("Workspace generation changed since review");
        }
        if (JSON.stringify(liveCounts) !== ch.countsSignature) {
          throw new Error("Workspace data changed since review; refresh and review again");
        }

        if (this.failNextTransaction) {
          this.failNextTransaction = false;
          throw new Error("Simulated transaction failure (rolled back)");
        }

        // Atomic owner-scoped delete + generation increment
        const fromGeneration = acc.generation;
        const toGeneration = fromGeneration + 1;
        acc.documents.clear();
        acc.goals.clear();
        acc.entries.clear();
        acc.blocks.clear();
        acc.snapshots.clear();
        acc.completions.clear();
        acc.generation = toGeneration;
        ch.used = true;

        const result: ResetExecuteResult = {
          status: "completed",
          operationId,
          fromGeneration,
          workspaceGeneration: toGeneration,
          completedAt: new Date(this.nowMs).toISOString(),
        };
        acc.completedOps.set(operationId, result);
        return result;
      },

      getResetStatus: async (operationId: string): Promise<ResetStatusResult> => {
        const acc = this.accounts.get(callerUserId);
        if (!acc) throw new Error("Authentication required");
        const existing = acc.completedOps.get(operationId);
        if (existing) return existing;
        return {
          status: "not_found",
          operationId,
          workspaceGeneration: acc.generation,
        };
      },
    };
  }
}

describe("Phase 9B — Reset account data (isolated disposable accounts A, B, and Guest)", () => {
  beforeEach(() => {
    installMemoryStorage();
    setAccountResetFeatureOverrideForTests(null);
  });

  it("stays strictly disabled in production by default unless explicitly enabled", () => {
    expect(isAccountResetFeatureEnabled()).toBe(false);
    setAccountResetFeatureOverrideForTests(true);
    expect(isAccountResetFeatureEnabled()).toBe(true);
    setAccountResetFeatureOverrideForTests(null);
    expect(isAccountResetFeatureEnabled()).toBe(false);
  });

  it("blocks preflight when offline, unsupported backend, unsaved work, pending sync, quota error, or wrong scope", () => {
    const base = {
      online: true,
      saveStatus: "saved" as const,
      pendingSyncCount: 0,
      unresolvedRecoveryErrors: 0,
      signedInUserId: "acct-A",
      currentScope: "user-acct-A",
      backendSupported: true,
    };

    expect(evaluateResetPreflight(base).ok).toBe(true);
    expect(evaluateResetPreflight({ ...base, online: false }).ok).toBe(false);
    expect(evaluateResetPreflight({ ...base, backendSupported: false }).ok).toBe(false);
    expect(evaluateResetPreflight({ ...base, saveStatus: "saving" }).ok).toBe(false);
    expect(evaluateResetPreflight({ ...base, pendingSyncCount: 2 }).ok).toBe(false);
    expect(evaluateResetPreflight({ ...base, unresolvedRecoveryErrors: 1 }).ok).toBe(false);
    expect(evaluateResetPreflight({ ...base, currentScope: "guest" }).ok).toBe(false);
    expect(evaluateResetPreflight({ ...base, currentScope: "user-acct-B" }).ok).toBe(false);
  });

  it("rejects wrong phrase, expired auth, forged owner, stale counts, and rolls back failed transactions cleanly", async () => {
    const server = new SyntheticResetServer();
    const accA = server.createAccount("acct-A", "a@example.test");
    server.createAccount("acct-B", "b@example.test");
    accA.documents.set("doc-1", { id: "doc-1", content: "Secret A" });

    let authIatSec = Math.floor(server.nowMs / 1000);
    const backendA = server.backendFor("acct-A", () => authIatSec);
    const backendB = server.backendFor("acct-B", () => authIatSec);

    const chal = await backendA.prepareReset("op-invalid-checks");
    expect(chal.counts.activePages).toBe(1);
    expect(chal.authFresh).toBe(true);

    // 1. Incorrect phrase rejected
    await expect(
      backendA.executeReset({
        challengeId: chal.challengeId,
        operationId: chal.operationId,
        confirmationPhrase: "reset my data",
      }),
    ).rejects.toThrow(/Confirmation phrase mismatch/i);

    // 2. Forged owner (Account B tries to use Account A's challenge)
    await expect(
      backendB.executeReset({
        challengeId: chal.challengeId,
        operationId: chal.operationId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    ).rejects.toThrow(/Invalid or mismatched/i);

    // 3. Stale/expired authentication rejected (> 300s old)
    authIatSec = Math.floor(server.nowMs / 1000) - 600;
    await expect(
      backendA.executeReset({
        challengeId: chal.challengeId,
        operationId: chal.operationId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    ).rejects.toThrow(/Fresh authentication required/i);

    // Refresh auth, but mutate data after review -> stale counts rejected
    authIatSec = Math.floor(server.nowMs / 1000);
    accA.documents.set("doc-2", { id: "doc-2", content: "Simultaneous write" });
    await expect(
      backendA.executeReset({
        challengeId: chal.challengeId,
        operationId: chal.operationId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    ).rejects.toThrow(/changed since review/i);

    // Re-prepare with fresh counts, then simulate interrupted DB transaction -> workspace intact!
    const chal2 = await backendA.prepareReset("op-rollback");
    server.failNextTransaction = true;
    await expect(
      backendA.executeReset({
        challengeId: chal2.challengeId,
        operationId: chal2.operationId,
        confirmationPhrase: RESET_CONFIRMATION_PHRASE,
      }),
    ).rejects.toThrow(/rolled back/i);
    expect(accA.documents.size).toBe(2);
    expect(accA.generation).toBe(1);
  });

  it("DECISIVE TEST: rejects offline Device B, legacy client, and stale tab after Account A reset while preserving new note, Account B, Guest, and auth", async () => {
    const server = new SyntheticResetServer();
    const accA = server.createAccount("acct-A", "a@example.test");
    const accB = server.createAccount("acct-B", "b@example.test");

    accA.documents.set("old-note-A", { id: "old-note-A", content: "Old Account A note" });
    accA.goals.set("goal-A", { id: "goal-A", name: "Old Study" });
    accA.entries.set("entry-A", { id: "entry-A", goalId: "goal-A", amount: 25 });
    accB.documents.set("note-B", { id: "note-B", content: "Account B private note" });

    // Local device storage has Guest, Account A, Account B, and Supabase auth token
    localStorage.setItem("sp:supabase-auth", '{"access_token":"keep-me"}');
    localStorage.setItem("ephe:documents", '[{"id":"guest-1","content":"Guest private note"}]');
    localStorage.setItem("sp:user-acct-A:ephe:documents", '[{"id":"old-note-A","content":"Old Account A note"}]');
    localStorage.setItem("sp:user-acct-A:sp:focus:session", '{"id":"running-timer"}');
    localStorage.setItem("sp:user-acct-A:sp:category-colors", '{"cat-1":"Iris"}');
    localStorage.setItem("sp:user-acct-B:ephe:documents", '[{"id":"note-B","content":"Account B private note"}]');

    // Device B went offline at generation 1 with queued writes for Account A
    const deviceBGeneration = 1;
    const authIatSec = Math.floor(server.nowMs / 1000);
    const backendA = server.backendFor("acct-A", () => authIatSec);

    // 1. Device A resets Account A
    const chal = await backendA.prepareReset("op-decisive-reset");
    const res1 = await backendA.executeReset({
      challengeId: chal.challengeId,
      operationId: chal.operationId,
      confirmationPhrase: RESET_CONFIRMATION_PHRASE,
    });
    expect(res1.status).toBe("completed");
    expect(res1.fromGeneration).toBe(1);
    expect(res1.workspaceGeneration).toBe(2);

    // Double-click / replay with same operationId is strictly idempotent (does NOT advance generation to 3)
    const replay = await backendA.executeReset({
      challengeId: chal.challengeId,
      operationId: chal.operationId,
      confirmationPhrase: RESET_CONFIRMATION_PHRASE,
    });
    expect(replay.workspaceGeneration).toBe(2);
    expect(accA.generation).toBe(2);

    // Local scoped cleanup on Device A
    const stopRuntime = vi.fn();
    const deletedDbs: string[] = [];
    const cleanup = await purgeAccountLocalStateForReset("acct-A", {
      newGeneration: res1.workspaceGeneration,
      stopRuntime,
      broadcastReset: false,
      deleteDb: async (name) => {
        deletedDbs.push(name);
        return { deleted: true, blocked: false };
      },
    });
    expect(cleanup.ok).toBe(true);
    expect(stopRuntime).toHaveBeenCalledTimes(1);
    expect(deletedDbs).toEqual([
      "super-productivity-user-acct-A",
      "super-productivity-calendar-user-acct-A",
      "super-productivity-sync-user-acct-A",
    ]);
    expect(getStoredWorkspaceGeneration("acct-A")).toBe(2);

    // Verify Account A old data is completely gone, while auth, Guest, and Account B are 100% untouched!
    expect(localStorage.getItem("sp:user-acct-A:ephe:documents")).toBeNull();
    expect(localStorage.getItem("sp:user-acct-A:sp:focus:session")).toBeNull();
    expect(localStorage.getItem("sp:user-acct-A:sp:category-colors")).toBeNull();
    expect(localStorage.getItem("sp:supabase-auth")).toBe('{"access_token":"keep-me"}');
    expect(localStorage.getItem("ephe:documents")).toBe('[{"id":"guest-1","content":"Guest private note"}]');
    expect(localStorage.getItem("sp:user-acct-B:ephe:documents")).toBe(
      '[{"id":"note-B","content":"Account B private note"}]',
    );
    expect(accB.documents.get("note-B")?.content).toBe("Account B private note");

    // 2. Device A creates ONE new note at generation 2
    server.pushDocument({
      callerUserId: "acct-A",
      docId: "new-note-after-reset",
      content: "Fresh start after reset",
      expectedGeneration: 2,
    });

    // 3. Offline Device B reconnects with old generation 1 -> MUST BE REJECTED!
    let deviceBError: unknown;
    try {
      server.pushDocument({
        callerUserId: "acct-A",
        docId: "old-note-A",
        content: "Zombie edit from offline Device B",
        expectedGeneration: deviceBGeneration,
      });
    } catch (err) {
      deviceBError = err;
    }
    expect(isGenerationMismatchError(deviceBError)).toBe(true);

    // 4. Previous production (legacy) client omitting expectedGeneration -> MUST ALSO BE REJECTED!
    let legacyError: unknown;
    try {
      server.pushDocument({
        callerUserId: "acct-A",
        docId: "old-note-A",
        content: "Zombie edit from old production client",
        expectedGeneration: undefined,
      });
    } catch (err) {
      legacyError = err;
    }
    expect(isGenerationMismatchError(legacyError)).toBe(true);

    // 5. Only the new note exists on Account A; zero old records resurrected
    expect(Array.from(accA.documents.keys())).toEqual(["new-note-after-reset"]);
    expect(accA.documents.get("new-note-after-reset")?.content).toBe("Fresh start after reset");
    expect(accA.goals.size).toBe(0);
    expect(accA.entries.size).toBe(0);
  });

  it("recovers safely from lost network response after commit and retries blocked local IndexedDB cleanup without repeating server delete", async () => {
    const server = new SyntheticResetServer();
    const accA = server.createAccount("acct-A", "a@example.test");
    accA.documents.set("d1", { id: "d1", content: "Old" });
    setStoredWorkspaceGeneration("acct-A", 1);

    const authIatSec = Math.floor(server.nowMs / 1000);
    const backendA = server.backendFor("acct-A", () => authIatSec);
    const chal = await backendA.prepareReset("op-lost-response");

    // Client wrote durable pending marker before submit, server committed, then network dropped before response reached browser
    writePendingReset(
      {
        userId: "acct-A",
        email: "a@example.test",
        operationId: chal.operationId,
        fromGeneration: 1,
        submittedAt: server.nowMs,
      },
      "acct-A",
    );
    await backendA.executeReset({
      challengeId: chal.challengeId,
      operationId: chal.operationId,
      confirmationPhrase: RESET_CONFIRMATION_PHRASE,
    });
    expect(accA.generation).toBe(2);

    // First recovery attempt encounters a blocked IndexedDB handle (e.g. open sibling tab)
    const blockedRecovery = await recoverPendingResetOutcome({
      userId: "acct-A",
      backend: backendA,
      stopRuntime: () => undefined,
      deleteDb: async (name) =>
        name.includes("sync") ? { deleted: false, blocked: true } : { deleted: true, blocked: false },
    });
    expect(blockedRecovery.outcome).toBe("completed_cleanup_blocked");
    expect(blockedRecovery.blockedDatabases).toEqual(["super-productivity-sync-user-acct-A"]);
    expect(isCleanupLocked("acct-A")).toBe(true);
    expect(readPendingReset("acct-A")?.cleanupIncomplete).toBe(true);

    // Second recovery attempt succeeds after sibling tab closes -> does NOT re-execute server reset!
    const cleanRecovery = await recoverPendingResetOutcome({
      userId: "acct-A",
      backend: backendA,
      stopRuntime: () => undefined,
      deleteDb: async () => ({ deleted: true, blocked: false }),
    });
    expect(cleanRecovery.outcome).toBe("completed_and_cleaned");
    expect(cleanRecovery.workspaceGeneration).toBe(2);
    expect(isCleanupLocked("acct-A")).toBe(false);
    expect(readPendingReset("acct-A")).toBeNull();
    expect(accA.generation).toBe(2);
  });
});
