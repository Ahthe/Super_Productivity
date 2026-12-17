import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearTodayMewSession,
  forgetMewMemory,
  loadMewMemories,
  readLocalMemories,
  readTodayMewSession,
  saveMewMemory,
  writeTodayMewSession,
} from "./memory-store";
import { findMemoryToForget, formatMemoryNote, type MewMemoryItem } from "./memory-utils";

function stubMemoryLocalStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  });
  return store;
}

function createFakeSupabaseClient(initial: MewMemoryItem[] = [], opts: { failAll?: boolean; failUpdate?: boolean } = {}) {
  const rows: MewMemoryItem[] = initial.map((r) => ({ ...r }));
  let revCounter = 1;

  const client = {
    from: (_table: string) => ({
      select: (_cols: string) => ({
        eq: (_col: string, _val: string) => ({
          order: async (_orderCol: string) => {
            if (opts.failAll) return { data: null, error: new Error("table missing") };
            return { data: [...rows].sort((a, b) => a.slot - b.slot), error: null };
          },
        }),
      }),
      insert: async (payload: { owner_id: string; slot: number; note: string }) => {
        if (opts.failAll) return { error: new Error("insert failed") };
        if (rows.some((r) => r.slot === payload.slot)) {
          return { error: new Error("duplicate key") };
        }
        rows.push({ slot: payload.slot, note: payload.note, revision: `rev-${revCounter++}` });
        return { error: null };
      },
      update: (payload: { note: string }) => ({
        eq: (_c1: string, _v1: string) => ({
          eq: async (_c2: string, slot: number) => {
            if (opts.failAll || opts.failUpdate) return { error: new Error("permission denied for update") };
            const hit = rows.find((r) => r.slot === slot);
            if (hit) {
              hit.note = payload.note;
              hit.revision = `rev-${revCounter++}`;
            }
            return { error: null };
          },
        }),
      }),
      delete: () => ({
        eq: (_c1: string, _v1: string) => ({
          eq: (_c2: string, slot: number) => {
            const execute = async () => {
              if (opts.failAll) return { error: new Error("delete failed") };
              const idx = rows.findIndex((r) => r.slot === slot);
              if (idx !== -1) rows.splice(idx, 1);
              return { error: null };
            };
            const promise = execute();
            return Object.assign(promise, {
              eq: async (_c3: string, _rev: string) => promise,
            });
          },
        }),
      }),
    }),
  };

  return { client: client as never, rows };
}

describe("Mew resilient local + cloud memory store", () => {
  beforeEach(() => {
    stubMemoryLocalStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("saves and recalls memories locally even when Supabase table fails, then syncs up once reachable", async () => {
    const owner = "user-offline-1";
    const failing = createFakeSupabaseClient([], { failAll: true });

    const saved = await saveMewMemory(owner, "Call me Ali and hold me accountable", "preferences", async () => failing.client);
    expect(saved.ok).toBe(true);
    expect(saved.synced).toBe(false);
    expect(saved.bucket).toBe("preferences");
    expect(saved.items.length).toBe(1);
    expect(readLocalMemories(owner)[0].note).toBe("[preferences] Call me Ali and hold me accountable");

    // Reopening Mew while still offline still loads the memory!
    const reloadedOffline = await loadMewMemories(owner, async () => failing.client);
    expect(reloadedOffline.synced).toBe(false);
    expect(reloadedOffline.items.length).toBe(1);

    // Once Supabase becomes reachable, loadMewMemories reconciles local-only memory upward
    const healthy = createFakeSupabaseClient([]);
    const synced = await loadMewMemories(owner, async () => healthy.client);
    expect(synced.synced).toBe(true);
    expect(synced.items.length).toBe(1);
    expect(healthy.rows.length).toBe(1);
    expect(healthy.rows[0].note).toBe("[preferences] Call me Ali and hold me accountable");
  });

  it("falls back cleanly from UPDATE to DELETE+INSERT when UPDATE grant is missing and supports 1-tap Undo", async () => {
    const owner = "user-grant-1";
    const remote = createFakeSupabaseClient(
      [{ slot: 4, revision: "rev-0", note: formatMemoryNote("routines", "Gym workouts in the morning at 6 AM") }],
      { failUpdate: true },
    );

    const updated = await saveMewMemory(owner, "Gym workouts in the morning at 7 AM", "routines", async () => remote.client);
    expect(updated.ok).toBe(true);
    expect(updated.synced).toBe(true);
    expect(remote.rows[0].note).toBe("[routines] Gym workouts in the morning at 7 AM");

    // 1-tap Undo restores the previous note both locally and in Supabase
    expect(await updated.undo?.()).toBe(true);
    expect(remote.rows[0].note).toBe("[routines] Gym workouts in the morning at 6 AM");
    expect(readLocalMemories(owner)[0].note).toBe("[routines] Gym workouts in the morning at 6 AM");
  });

  it("forgets memories by semantic query and persists same-day conversation continuity", async () => {
    const owner = "user-forget-1";
    const remote = createFakeSupabaseClient([
      { slot: 1, revision: "r1", note: formatMemoryNote("preferences", "Call me Ali") },
      { slot: 4, revision: "r4", note: formatMemoryNote("routines", "Wake up for Fajr at 5 AM") },
    ]);

    expect(findMemoryToForget(remote.rows, "wake up for fajr")?.slot).toBe(4);
    const res = await forgetMewMemory(owner, "wake up for fajr", async () => remote.client);
    expect(res.ok).toBe(true);
    expect(res.forgottenText).toBe("Wake up for Fajr at 5 AM");
    expect(remote.rows.length).toBe(1);
    expect(remote.rows[0].slot).toBe(1);

    // Same-day session continuity
    writeTodayMewSession(owner, [{ id: "t1", userText: "How did I do?", reply: "You crushed 3 tasks today." }], "2026-12-16");
    expect(readTodayMewSession(owner, "2026-12-16")).toHaveLength(1);
    // Next day resets cleanly
    expect(readTodayMewSession(owner, "2026-12-17")).toHaveLength(0);
    clearTodayMewSession(owner);
    expect(readTodayMewSession(owner, "2026-12-16")).toHaveLength(0);
  });
});
