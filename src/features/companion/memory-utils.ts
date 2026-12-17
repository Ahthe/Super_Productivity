export type MewMemoryItem = {
  revision: string;
  slot: number;
  note: string;
};

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "i",
  "me",
  "my",
  "we",
  "our",
  "you",
  "your",
  "to",
  "for",
  "of",
  "in",
  "on",
  "at",
  "by",
  "with",
  "is",
  "are",
  "am",
  "be",
  "that",
  "this",
  "it",
  "and",
  "or",
  "but",
  "user",
  "prefers",
  "prefer",
  "likes",
  "like",
  "always",
  "usually",
  "wants",
  "want",
]);

export function normalizeMemoryNote(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, 200);
}

function contentTokens(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9'\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  return new Set(words);
}

function overlapScore(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared++;
  }
  const smaller = Math.min(a.size, b.size);
  return shared / smaller;
}

export type MemorySlotPlan =
  | { kind: "noop" }
  | { kind: "update"; existing: MewMemoryItem }
  | { kind: "insert"; slot: number }
  | { kind: "replace"; existing: MewMemoryItem };

/**
 * Decides how to persist a new memory cleanly:
 * - Exact duplicate -> no-op
 * - Strong topic overlap with an existing memory -> update that slot in-place (prevents contradictions)
 * - Free slot in 1..maxSlots -> insert
 * - Full -> recycle the lowest slot cleanly so memory never silently fails
 */
export function planMemoryUpsert(existing: MewMemoryItem[], incomingRaw: string, maxSlots = 12): MemorySlotPlan {
  const incoming = normalizeMemoryNote(incomingRaw);
  const lower = incoming.toLowerCase();
  if (!incoming) return { kind: "noop" };

  if (existing.some((m) => normalizeMemoryNote(m.note).toLowerCase() === lower)) {
    return { kind: "noop" };
  }

  const incomingTokens = contentTokens(incoming);
  let bestMatch: MewMemoryItem | null = null;
  let bestScore = 0;

  if (incomingTokens.size >= 2) {
    for (const item of existing) {
      const score = overlapScore(incomingTokens, contentTokens(item.note));
      if (score >= 0.6 && score > bestScore) {
        bestScore = score;
        bestMatch = item;
      }
    }
  }

  if (bestMatch) {
    return { kind: "update", existing: bestMatch };
  }

  const freeSlot = Array.from({ length: maxSlots }, (_, i) => i + 1).find(
    (slot) => !existing.some((m) => m.slot === slot),
  );
  if (freeSlot) {
    return { kind: "insert", slot: freeSlot };
  }

  const oldest = [...existing].sort((a, b) => a.slot - b.slot)[0];
  return oldest ? { kind: "replace", existing: oldest } : { kind: "insert", slot: 1 };
}

/**
 * Orders saved memories so the ones most relevant to the current utterance appear first
 * in Mew's prompt context, while still including all saved memories.
 */
export function rankMemoriesForPrompt(memories: MewMemoryItem[], queryText?: string): string[] {
  if (!memories.length) return [];
  const qTokens = queryText ? contentTokens(queryText) : new Set<string>();
  if (!qTokens.size) return memories.map((m) => m.note);

  return [...memories]
    .sort((a, b) => {
      const scoreA = overlapScore(qTokens, contentTokens(a.note));
      const scoreB = overlapScore(qTokens, contentTokens(b.note));
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.slot - b.slot;
    })
    .map((m) => m.note);
}
