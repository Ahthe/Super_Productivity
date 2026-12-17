export type MemoryBucket = "preferences" | "routines" | "projects" | "general";

export const MEMORY_BUCKETS: readonly MemoryBucket[] = ["preferences", "routines", "projects", "general"] as const;

export const MEMORY_BUCKET_LABELS: Record<MemoryBucket, string> = {
  preferences: "Preferences",
  routines: "Routines",
  projects: "Projects",
  general: "General",
};

const BUCKET_SLOTS: Record<MemoryBucket, readonly number[]> = {
  preferences: [1, 2, 3],
  routines: [4, 5, 6],
  projects: [7, 8, 9],
  general: [10, 11, 12],
};

export type MewMemoryItem = {
  revision: string;
  slot: number;
  note: string;
};

export type ParsedMemory = MewMemoryItem & {
  bucket: MemoryBucket;
  text: string;
};

export type MewMemoryFolders = Partial<Record<MemoryBucket, string[]>>;

const BUCKET_PREFIX_RE = /^\[(preferences|routines|projects|general)\]\s*(.+)$/i;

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

export function isMemoryBucket(value: unknown): value is MemoryBucket {
  return value === "preferences" || value === "routines" || value === "projects" || value === "general";
}

export function normalizeMemoryNote(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, 200);
}

/**
 * Classifies a plain-text memory into one of Mew's 4 virtual memory folders.
 * Deterministic and instant (<0.05ms) so legacy untagged notes inherit folder structure seamlessly.
 */
export function inferMemoryBucket(rawText: string): MemoryBucket {
  const lower = rawText.toLowerCase();
  if (
    /\b(repl(?:y|ies)|brief(?:ing|ings)?|concise|short|tone|voice|bismillah|calm|direct|gentle|style|speak|coach(?:ing)?|address me|call me)\b/.test(
      lower,
    )
  ) {
    return "preferences";
  }
  if (
    /\b(\d{1,2}\s?(?:am|pm)|morning|evening|night|weekday|weekend|daily|every day|every morning|routine|workout|gym|fajr|dhuhr|asr|maghrib|isha|jummah|prayer|sleep|wake|lunch|deep work|pomodoro|walk)\b/.test(
      lower,
    )
  ) {
    return "routines";
  }
  if (
    /\b(project|building|exam|cert(?:ification)?|studying|course|launch|deadline|thesis|app|startup|client|sprint|semester|milestone|goal)\b/.test(
      lower,
    )
  ) {
    return "projects";
  }
  return "general";
}

export function parseMemoryNote(item: MewMemoryItem): ParsedMemory {
  const cleaned = normalizeMemoryNote(item.note);
  const match = BUCKET_PREFIX_RE.exec(cleaned);
  if (match) {
    const bucket = match[1].toLowerCase() as MemoryBucket;
    const text = normalizeMemoryNote(match[2]);
    return { ...item, bucket, text };
  }
  return {
    ...item,
    bucket: inferMemoryBucket(cleaned),
    text: cleaned,
  };
}

/**
 * Formats a memory with its virtual folder tag while strictly respecting the
 * 200-char database CHECK constraint on `sp_mew_memory.note`.
 */
export function formatMemoryNote(bucket: MemoryBucket, rawText: string): string {
  const stripped = normalizeMemoryNote(rawText).replace(BUCKET_PREFIX_RE, "$2").trim();
  if (!stripped) return "";
  const prefix = `[${bucket}] `;
  return `${prefix}${stripped.slice(0, 200 - prefix.length)}`.trim();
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
  | { kind: "update"; existing: MewMemoryItem; bucket: MemoryBucket; formatted: string }
  | { kind: "insert"; slot: number; bucket: MemoryBucket; formatted: string }
  | { kind: "replace"; existing: MewMemoryItem; bucket: MemoryBucket; formatted: string };

/**
 * Bucket-aware memory upsert planner:
 * - Exact duplicate (ignoring bucket tag & casing) -> no-op
 * - High topic overlap strictly within the SAME virtual folder -> updates that slot in-place
 *   (updating a routine in `routines` never clobbers a style rule in `preferences`)
 * - Free slot inside the folder's dedicated 3-slot range first, then any free slot in 1..maxSlots
 * - Full -> recycles the oldest slot in that folder (or global oldest) cleanly.
 */
export function planMemoryUpsert(
  existing: MewMemoryItem[],
  incomingRaw: string,
  requestedBucket?: MemoryBucket | null,
  maxSlots = 12,
): MemorySlotPlan {
  const rawClean = normalizeMemoryNote(incomingRaw);
  if (!rawClean) return { kind: "noop" };

  const parsedIncoming = BUCKET_PREFIX_RE.exec(rawClean);
  const cleanText = parsedIncoming ? normalizeMemoryNote(parsedIncoming[2]) : rawClean;
  if (!cleanText) return { kind: "noop" };

  const bucket: MemoryBucket = isMemoryBucket(requestedBucket)
    ? requestedBucket
    : parsedIncoming
      ? (parsedIncoming[1].toLowerCase() as MemoryBucket)
      : inferMemoryBucket(cleanText);

  const formatted = formatMemoryNote(bucket, cleanText);
  const parsedExisting = existing.map(parseMemoryNote);
  const lowerClean = cleanText.toLowerCase();

  if (parsedExisting.some((m) => m.text.toLowerCase() === lowerClean)) {
    return { kind: "noop" };
  }

  const incomingTokens = contentTokens(cleanText);
  let bestMatch: ParsedMemory | null = null;
  let bestScore = 0;

  if (incomingTokens.size >= 2) {
    for (const item of parsedExisting) {
      if (item.bucket !== bucket) continue;
      const score = overlapScore(incomingTokens, contentTokens(item.text));
      if (score >= 0.55 && score > bestScore) {
        bestScore = score;
        bestMatch = item;
      }
    }
  }

  if (bestMatch) {
    return { kind: "update", existing: bestMatch, bucket, formatted };
  }

  const usedSlots = new Set(existing.map((m) => m.slot));
  const preferredSlot = BUCKET_SLOTS[bucket].find((slot) => slot <= maxSlots && !usedSlots.has(slot));
  if (preferredSlot) {
    return { kind: "insert", slot: preferredSlot, bucket, formatted };
  }

  const anyFreeSlot = Array.from({ length: maxSlots }, (_, i) => i + 1).find((slot) => !usedSlots.has(slot));
  if (anyFreeSlot) {
    return { kind: "insert", slot: anyFreeSlot, bucket, formatted };
  }

  const sameBucketOldest = [...parsedExisting].filter((m) => m.bucket === bucket).sort((a, b) => a.slot - b.slot)[0];
  const fallbackOldest = sameBucketOldest ?? [...existing].sort((a, b) => a.slot - b.slot)[0];
  return fallbackOldest
    ? { kind: "replace", existing: fallbackOldest, bucket, formatted }
    : { kind: "insert", slot: 1, bucket, formatted };
}

/**
 * Groups memories into structured virtual folders, ranking the most relevant
 * items first inside each folder and stripping internal `[bucket]` tags.
 */
export function groupMemoriesByBucket(
  memories: MewMemoryItem[],
  queryText?: string,
  allowedBuckets: readonly MemoryBucket[] = MEMORY_BUCKETS,
): MewMemoryFolders {
  if (!memories.length || !allowedBuckets.length) return {};
  const allowed = new Set(allowedBuckets);
  const qTokens = queryText ? contentTokens(queryText) : new Set<string>();
  const parsed = memories.map(parseMemoryNote).filter((m) => allowed.has(m.bucket));

  const out: MewMemoryFolders = {};
  for (const bucket of allowedBuckets) {
    const items = parsed.filter((m) => m.bucket === bucket);
    if (!items.length) continue;
    items.sort((a, b) => {
      if (qTokens.size) {
        const sa = overlapScore(qTokens, contentTokens(a.text));
        const sb = overlapScore(qTokens, contentTokens(b.text));
        if (sb !== sa) return sb - sa;
      }
      return a.slot - b.slot;
    });
    out[bucket] = items.map((m) => m.text);
  }
  return out;
}

/**
 * Legacy flat-list ranker kept for backward compatibility.
 */
export function rankMemoriesForPrompt(memories: MewMemoryItem[], queryText?: string): string[] {
  if (!memories.length) return [];
  const qTokens = queryText ? contentTokens(queryText) : new Set<string>();
  const parsed = memories.map(parseMemoryNote);
  if (!qTokens.size) return parsed.map((m) => m.text);

  return [...parsed]
    .sort((a, b) => {
      const scoreA = overlapScore(qTokens, contentTokens(a.text));
      const scoreB = overlapScore(qTokens, contentTokens(b.text));
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.slot - b.slot;
    })
    .map((m) => m.text);
}

/**
 * Matches an existing saved memory when the user asks Mew to forget a specific fact.
 * Matches exact substring first, then high token overlap (>= 0.5).
 */
export function findMemoryToForget(memories: MewMemoryItem[], query: string): ParsedMemory | null {
  const cleaned = normalizeMemoryNote(query).toLowerCase();
  if (!cleaned || !memories.length) return null;
  const parsed = memories.map(parseMemoryNote);

  const exact = parsed.find((m) => m.text.toLowerCase().includes(cleaned) || cleaned.includes(m.text.toLowerCase()));
  if (exact) return exact;

  const qTokens = contentTokens(cleaned);
  if (!qTokens.size) return null;
  let best: ParsedMemory | null = null;
  let bestScore = 0;
  for (const item of parsed) {
    const score = overlapScore(qTokens, contentTokens(item.text));
    if (score >= 0.5 && score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}
