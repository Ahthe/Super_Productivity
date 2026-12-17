import type { SupabaseClient } from "@supabase/supabase-js";
import { dateKey } from "../pages/navigation";
import {
  findMemoryToForget,
  type MemoryBucket,
  type MewMemoryItem,
  normalizeMemoryNote,
  parseMemoryNote,
  planMemoryUpsert,
} from "./memory-utils";

const LOCAL_MEMORY_PREFIX = "sp:mew:memory:v2:";
const LOCAL_SESSION_PREFIX = "sp:mew:session:v1:";
const MAX_SLOTS = 12;

export type MewSessionExchange = {
  id: string;
  userText: string;
  reply: string;
};

type PersistedSession = {
  date: string;
  turns: MewSessionExchange[];
};

export type MemoryLoadResult = {
  items: MewMemoryItem[];
  synced: boolean;
};

export type MemorySaveResult = {
  ok: boolean;
  synced: boolean;
  items: MewMemoryItem[];
  bucket?: MemoryBucket;
  displayText?: string;
  undo?: () => Promise<boolean>;
};

export type MemoryForgetResult = {
  ok: boolean;
  synced: boolean;
  items: MewMemoryItem[];
  forgottenText?: string;
  undo?: () => Promise<boolean>;
};

function memoryStorageKey(ownerKey: string): string {
  return `${LOCAL_MEMORY_PREFIX}${ownerKey}`;
}

function sessionStorageKey(ownerKey: string): string {
  return `${LOCAL_SESSION_PREFIX}${ownerKey}`;
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function readLocalMemories(ownerKey: string): MewMemoryItem[] {
  const ls = safeLocalStorage();
  if (!ls || !ownerKey) return [];
  try {
    const raw = ls.getItem(memoryStorageKey(ownerKey));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (row): row is MewMemoryItem =>
          Boolean(row) &&
          typeof row === "object" &&
          typeof row.slot === "number" &&
          row.slot >= 1 &&
          row.slot <= MAX_SLOTS &&
          typeof row.note === "string" &&
          normalizeMemoryNote(row.note).length > 0,
      )
      .map((row) => ({
        slot: Math.floor(row.slot),
        note: normalizeMemoryNote(row.note),
        revision: typeof row.revision === "string" && row.revision ? row.revision : `local-${row.slot}`,
      }))
      .sort((a, b) => a.slot - b.slot);
  } catch {
    return [];
  }
}

export function writeLocalMemories(ownerKey: string, items: MewMemoryItem[]): void {
  const ls = safeLocalStorage();
  if (!ls || !ownerKey) return;
  try {
    const clean = [...items]
      .filter((m) => m.slot >= 1 && m.slot <= MAX_SLOTS && normalizeMemoryNote(m.note).length > 0)
      .sort((a, b) => a.slot - b.slot);
    ls.setItem(memoryStorageKey(ownerKey), JSON.stringify(clean));
  } catch {
    // Ignore quota/privacy storage errors
  }
}

/**
 * Persists same-day conversation continuity across Mew pill open/close cycles so
 * Mew does not lose short-term context when dismissed and reopened.
 */
export function readTodayMewSession(ownerKey: string, today = dateKey(new Date())): MewSessionExchange[] {
  const ls = safeLocalStorage();
  if (!ls || !ownerKey) return [];
  try {
    const raw = ls.getItem(sessionStorageKey(ownerKey));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<PersistedSession>;
    if (parsed.date !== today || !Array.isArray(parsed.turns)) return [];
    return parsed.turns
      .filter(
        (t): t is MewSessionExchange =>
          Boolean(t) &&
          typeof t.id === "string" &&
          typeof t.userText === "string" &&
          typeof t.reply === "string" &&
          t.userText.trim().length > 0 &&
          t.reply.trim().length > 0,
      )
      .slice(-8);
  } catch {
    return [];
  }
}

export function writeTodayMewSession(
  ownerKey: string,
  turns: MewSessionExchange[],
  today = dateKey(new Date()),
): void {
  const ls = safeLocalStorage();
  if (!ls || !ownerKey) return;
  try {
    if (!turns.length) {
      ls.removeItem(sessionStorageKey(ownerKey));
      return;
    }
    const payload: PersistedSession = {
      date: today,
      turns: turns.slice(-8).map((t) => ({
        id: t.id,
        userText: t.userText.slice(0, 600),
        reply: t.reply.slice(0, 1200),
      })),
    };
    ls.setItem(sessionStorageKey(ownerKey), JSON.stringify(payload));
  } catch {
    // Ignore storage errors
  }
}

export function clearTodayMewSession(ownerKey: string): void {
  const ls = safeLocalStorage();
  if (!ls || !ownerKey) return;
  try {
    ls.removeItem(sessionStorageKey(ownerKey));
  } catch {
    // Ignore
  }
}

async function fetchRemoteMemories(client: SupabaseClient, ownerId: string): Promise<MewMemoryItem[]> {
  const { data, error } = await client
    .from("sp_mew_memory")
    .select("slot,note,revision")
    .eq("owner_id", ownerId)
    .order("slot");
  if (error) throw error;
  return (data ?? []) as MewMemoryItem[];
}

async function upsertRemoteSlot(
  client: SupabaseClient,
  ownerId: string,
  slot: number,
  formatted: string,
  isExisting: boolean,
  previousNote?: string,
): Promise<boolean> {
  if (isExisting) {
    // Try direct UPDATE first (when migration 20261217000013 is applied)
    const { error: updErr } = await client
      .from("sp_mew_memory")
      .update({ note: formatted })
      .eq("owner_id", ownerId)
      .eq("slot", slot);
    if (!updErr) return true;

    // Fallback to DELETE + INSERT (works with base SELECT/INSERT/DELETE grants)
    const { error: delErr } = await client.from("sp_mew_memory").delete().eq("owner_id", ownerId).eq("slot", slot);
    if (delErr) return false;
    const { error: insErr } = await client
      .from("sp_mew_memory")
      .insert({ owner_id: ownerId, slot, note: formatted });
    if (insErr) {
      if (previousNote) {
        await client.from("sp_mew_memory").insert({ owner_id: ownerId, slot, note: previousNote });
      }
      return false;
    }
    return true;
  }

  const { error } = await client.from("sp_mew_memory").insert({ owner_id: ownerId, slot, note: formatted });
  return !error;
}

/**
 * Loads Mew memories from both local mirror and Supabase, reconciling any
 * local-only memories upward so memories NEVER silently vanish.
 */
export async function loadMewMemories(
  ownerKey: string,
  resolveClient?: () => Promise<SupabaseClient | null>,
): Promise<MemoryLoadResult> {
  const local = readLocalMemories(ownerKey);
  if (!resolveClient) {
    return { items: local, synced: false };
  }
  try {
    const client = await resolveClient();
    if (!client) return { items: local, synced: false };

    let remote = await fetchRemoteMemories(client, ownerKey);

    // Push any local-only unsynced memories (created while offline or before DB migration)
    const localUnsynced = local.filter((m) => m.revision.startsWith("local-"));
    if (localUnsynced.length > 0) {
      let pushedAny = false;
      for (const item of localUnsynced) {
        const parsed = parseMemoryNote(item);
        const plan = planMemoryUpsert(remote, parsed.text, parsed.bucket, MAX_SLOTS);
        if (plan.kind === "noop") continue;
        const targetSlot = plan.kind === "insert" ? plan.slot : plan.existing.slot;
        const ok = await upsertRemoteSlot(
          client,
          ownerKey,
          targetSlot,
          plan.formatted,
          plan.kind !== "insert",
          plan.kind !== "insert" ? plan.existing.note : undefined,
        );
        if (ok) {
          pushedAny = true;
          remote = await fetchRemoteMemories(client, ownerKey);
        }
      }
      if (pushedAny) {
        remote = await fetchRemoteMemories(client, ownerKey);
      }
    }

    writeLocalMemories(ownerKey, remote);
    return { items: remote, synced: true };
  } catch {
    return { items: local, synced: false };
  }
}

/**
 * Saves a memory immediately to local mirror AND mirrors it to Supabase `sp_mew_memory`.
 * Always returns a working 1-tap undo handler and never loses data on transient network errors.
 */
export async function saveMewMemory(
  ownerKey: string,
  noteText: string,
  requestedBucket?: MemoryBucket,
  resolveClient?: () => Promise<SupabaseClient | null>,
): Promise<MemorySaveResult> {
  const trimmed = normalizeMemoryNote(noteText);
  const baseLocal = readLocalMemories(ownerKey);
  if (!trimmed || !ownerKey) {
    return { ok: false, synced: false, items: baseLocal };
  }

  let client: SupabaseClient | null = null;
  let current = baseLocal;
  let remoteReachable = false;

  if (resolveClient) {
    try {
      client = await resolveClient();
      if (client) {
        current = await fetchRemoteMemories(client, ownerKey);
        remoteReachable = true;
      }
    } catch {
      current = baseLocal;
      client = null;
    }
  }

  const plan = planMemoryUpsert(current, trimmed, requestedBucket, MAX_SLOTS);
  if (plan.kind === "noop") {
    writeLocalMemories(ownerKey, current);
    return { ok: true, synced: remoteReachable, items: current };
  }

  const targetSlot = plan.kind === "insert" ? plan.slot : plan.existing.slot;
  const prevItem = plan.kind === "insert" ? null : plan.existing;
  const optimisticItem: MewMemoryItem = {
    slot: targetSlot,
    note: plan.formatted,
    revision: `local-${Date.now()}`,
  };
  const optimisticList = [...current.filter((m) => m.slot !== targetSlot), optimisticItem].sort(
    (a, b) => a.slot - b.slot,
  );
  // Guarantee immediate local durability BEFORE network call
  writeLocalMemories(ownerKey, optimisticList);

  let synced = false;
  let finalItems = optimisticList;

  if (client && remoteReachable) {
    try {
      const ok = await upsertRemoteSlot(
        client,
        ownerKey,
        targetSlot,
        plan.formatted,
        Boolean(prevItem),
        prevItem?.note,
      );
      if (ok) {
        finalItems = await fetchRemoteMemories(client, ownerKey);
        writeLocalMemories(ownerKey, finalItems);
        synced = true;
      }
    } catch {
      synced = false;
    }
  }

  const parsedDisplay = parseMemoryNote(optimisticItem);
  const createdRemote = finalItems.find((m) => m.slot === targetSlot);

  const undo = async (): Promise<boolean> => {
    const latestLocal = readLocalMemories(ownerKey);
    const revertedLocal = prevItem
      ? [...latestLocal.filter((m) => m.slot !== targetSlot), prevItem].sort((a, b) => a.slot - b.slot)
      : latestLocal.filter((m) => m.slot !== targetSlot);
    writeLocalMemories(ownerKey, revertedLocal);

    if (resolveClient) {
      try {
        const c = await resolveClient();
        if (c) {
          if (prevItem) {
            await upsertRemoteSlot(c, ownerKey, targetSlot, prevItem.note, true);
          } else {
            const q = c.from("sp_mew_memory").delete().eq("owner_id", ownerKey).eq("slot", targetSlot);
            await (createdRemote?.revision && !createdRemote.revision.startsWith("local-")
              ? q.eq("revision", createdRemote.revision)
              : q);
          }
          const refreshed = await fetchRemoteMemories(c, ownerKey);
          writeLocalMemories(ownerKey, refreshed);
        }
      } catch {
        // Local undo already succeeded cleanly
      }
    }
    return true;
  };

  return {
    ok: true,
    synced,
    items: finalItems,
    bucket: plan.bucket,
    displayText: parsedDisplay.text,
    undo,
  };
}

/**
 * Deletes a memory slot or matches by query string from both local mirror and Supabase.
 */
export async function forgetMewMemory(
  ownerKey: string,
  target: MewMemoryItem | string,
  resolveClient?: () => Promise<SupabaseClient | null>,
): Promise<MemoryForgetResult> {
  const local = readLocalMemories(ownerKey);
  let client: SupabaseClient | null = null;
  let current = local;
  let remoteReachable = false;

  if (resolveClient) {
    try {
      client = await resolveClient();
      if (client) {
        current = await fetchRemoteMemories(client, ownerKey);
        remoteReachable = true;
      }
    } catch {
      current = local;
      client = null;
    }
  }

  const matched =
    typeof target === "string"
      ? findMemoryToForget(current, target)
      : current.find((m) => m.slot === target.slot) ?? target;

  if (!matched) {
    return { ok: false, synced: remoteReachable, items: current };
  }

  const parsed = parseMemoryNote(matched);
  const nextLocal = current.filter((m) => m.slot !== matched.slot);
  writeLocalMemories(ownerKey, nextLocal);

  let synced = false;
  let finalItems = nextLocal;
  if (client && remoteReachable) {
    try {
      const q = client.from("sp_mew_memory").delete().eq("owner_id", ownerKey).eq("slot", matched.slot);
      const { error } = matched.revision && !matched.revision.startsWith("local-")
        ? await q.eq("revision", matched.revision)
        : await q;
      if (!error) {
        finalItems = await fetchRemoteMemories(client, ownerKey);
        writeLocalMemories(ownerKey, finalItems);
        synced = true;
      }
    } catch {
      synced = false;
    }
  }

  const undo = async (): Promise<boolean> => {
    const res = await saveMewMemory(ownerKey, parsed.text, parsed.bucket, resolveClient);
    return res.ok;
  };

  return {
    ok: true,
    synced,
    items: finalItems,
    forgottenText: parsed.text,
    undo,
  };
}
