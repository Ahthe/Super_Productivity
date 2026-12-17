import { timeCoach } from "./coaching/time.ts";
import { salah } from "./coaching/salah.ts";
import { COACHING_PROMPT } from "./coaching.ts";
import { CORE_VOICE_PROMPT } from "./core-voice.ts";
import { MEMORY_POLICY_PROMPT } from "./memory-policy.ts";
import { NAVIGATION_PROMPT } from "./navigation.ts";
import { NOTES_SEARCH_PROMPT } from "./notes-search.ts";
import { SCHEDULING_PROMPT } from "./scheduling.ts";

export const ALLOWED_MEW_INTENTS = ["navigation", "capture", "complete", "notes", "coaching"] as const;
export type MewIntent = (typeof ALLOWED_MEW_INTENTS)[number];

const INTENT_SET = new Set<string>(ALLOWED_MEW_INTENTS);

export function isMewIntent(value: unknown): value is MewIntent {
  return typeof value === "string" && INTENT_SET.has(value);
}

/**
 * Zero-latency deterministic intent classifier shared across Edge text turns
 * and fallback paths. Any ambiguous or audio-only request without captions
 * safely resolves to "coaching" (full capability).
 */
export function inferEdgeIntent(text?: string | null, hasSources = false): MewIntent {
  const cleaned = (text ?? "").trim().toLowerCase();
  if (!cleaned) return hasSources ? "notes" : "coaching";

  if (
    hasSources &&
    /\b(note|notes|page|pages|wrote|written|find|search|mention|said about|excerpt|remember writing|look up)\b/.test(
      cleaned,
    )
  ) {
    return "notes";
  }

  // Pure view navigation or app shortcut help
  if (
    /^(?:please\s+|can you\s+|hey mew\s+|mew\s+)?(?:open|show|go to|switch to|take me to|launch|start)\s+(?:my\s+|the\s+)?(?:calendar|dashboard|goals?|gym(?:\s+and\s+calories)?|fitness|calories?(?:\s+tracker)?|unfinished(?:\s+tasks?)?|today(?:'s)?(?:\s+page)?|focus(?:\s+timer)?|pomodoro|deep\s*work)\b/.test(
      cleaned,
    ) ||
    /\b(shortcut|cmd\+k|ctrl\+k|how do i use|where is the system menu)\b/.test(cleaned)
  ) {
    return "navigation";
  }

  // Coaching, daily review, gym/calorie logging & progress, accountability, or memory recall queries
  if (
    /\b(lazy|procrastinat\w*|slack\w*|unmotivated|don'?t feel like|skip(?:ping)?\s+(?:today|tomorrow|days?)|review my day|how did i do|what did i (?:do|finish|complete)|hold me accountable|scold me|pattern|missed|what do you remember|do you remember|plan my day|what should i|how am i doing|briefing|overwhelmed|stressed|tired|anxious|calories?|kcal|ate|eaten|protein|workout|lifted|bench|squat|deadlift|pounds|lbs|body\s*weight|weighed|gym progress|weight progression)\b/.test(
      cleaned,
    )
  ) {
    return "coaching";
  }

  // Task completion
  if (
    /\b(mark|check\s*off|tick\s*off|complete|completed|finished|done with|cross\s*off)\b/.test(cleaned) &&
    !/\b(add|schedule|create|remind me to|put)\b/.test(cleaned)
  ) {
    return "complete";
  }

  // Task / time-block creation or direct memory save/forget
  if (
    /\b(add|schedule|create|put|book|block|remind me|remember\s+(?:that|i|my|to|this)|keep in mind|don'?t forget|save.*memory|forget\s+(?:that|my|about))\b/.test(
      cleaned,
    )
  ) {
    return "capture";
  }

  if (
    /\b(what did i write|in my notes|search my pages|from my notes|my notes about|find in my pages)\b/.test(cleaned)
  ) {
    return "notes";
  }

  return "coaching";
}

export interface ComposePromptOptions {
  hasSources?: boolean;
  includeMemory?: boolean;
}

/**
 * Progressive prompt composer: loads ONLY the domain modules needed for the
 * detected intent, eliminating context rot and reducing TTFT tokens on simple turns.
 */
export function composeCoachPrompt(intent: MewIntent = "coaching", opts: ComposePromptOptions = {}): string {
  const hasSources = opts.hasSources === true;
  const includeMemory = opts.includeMemory !== false;
  const parts: string[] = [CORE_VOICE_PROMPT];

  switch (intent) {
    case "navigation":
      parts.push(NAVIGATION_PROMPT);
      break;
    case "complete":
      parts.push(SCHEDULING_PROMPT);
      if (includeMemory) parts.push(MEMORY_POLICY_PROMPT);
      break;
    case "capture":
      parts.push(SCHEDULING_PROMPT, salah, timeCoach);
      if (includeMemory) parts.push(MEMORY_POLICY_PROMPT);
      break;
    case "notes":
      parts.push(NOTES_SEARCH_PROMPT);
      if (includeMemory) parts.push(MEMORY_POLICY_PROMPT);
      break;
    case "coaching":
    default:
      parts.push(COACHING_PROMPT, timeCoach, SCHEDULING_PROMPT, NAVIGATION_PROMPT);
      if (includeMemory) parts.push(MEMORY_POLICY_PROMPT);
      if (hasSources) parts.push(NOTES_SEARCH_PROMPT);
      break;
  }

  return parts.join("\n\n");
}
