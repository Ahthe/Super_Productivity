import { accountability } from "./coaching/accountability.ts";
import { daily } from "./coaching/daily.ts";
import { salah } from "./coaching/salah.ts";
import { timeCoach } from "./coaching/time.ts";
import { wellbeing } from "./coaching/wellbeing.ts";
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

  // Coaching, daily review, gym/calorie logging & progress, accountability, muhasabah, or day planning
  if (
    /\b(lazy|procrastinat\w*|slack\w*|unmotivated|don'?t feel like|skip(?:ping)?\s+(?:today|tomorrow|days?)|review my day|how did i do|what did i (?:do|finish|complete)|hold me accountable|scold me|pattern|missed|what do you remember|do you remember|plan\s+(?:out\s+)?my\s+(?:day|afternoon|morning|evening|tomorrow|schedule)|schedule\s+(?:all\s+)?my\s+(?:day|open\s+tasks|tasks|tomorrow)|(?:add|make|create|set\s+up|build)\s+(?:the\s+|my\s+)?(?:focus|focal|time)\s*blocks\b|time[- ]?block\s+(?:my\s+)?(?:day|afternoon|morning|evening|tasks)|muhasabah|evening (?:review|closeout|reflection)|wrap up my day|close out my day|what should i|how am i doing|briefing|overwhelmed|stressed|tired|anxious|calories?|kcal|ate|eaten|protein|workout|lifted|bench|squat|deadlift|pounds|lbs|body\s*weight|weighed|gym progress|weight progression)\b/.test(
      cleaned,
    )
  ) {
    return "coaching";
  }

  // Task completion
  if (
    /\b(mark|check\s*off|tick\s*off|complete|completed|finished|done with|cross\s*off)\b/.test(cleaned) &&
    !/\b(add|schedule|create|remind me to|put|move|reschedule|push|roll\s*over)\b/.test(cleaned)
  ) {
    return "complete";
  }

  // Task / time-block creation, rescheduling, rollover, calendar blocks, focus/ambience/page controls, or direct memory save/forget
  if (
    /\b(add|schedule|reschedule|move|push|shift|roll\s*over|rollover|carry\s+(?:over|forward)|change\s+(?:my\s+)?.{0,30}\bblock|create|put|book|block|remind me|focus block|calendar block|play\s+(?:rain|fire|forest|brown|ambience)|stop\s+(?:rain|fire|ambience|sound)|pause\s+(?:focus|timer)|resume\s+(?:focus|timer)|stop\s+(?:focus|timer)|new page|remember\s+(?:that|i|my|to|this)|keep in mind|don'?t forget|save.*memory|forget\s+(?:that|my|about))\b/.test(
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
  queryText?: string;
}

const PURE_GREETING_RE =
  /^(?:(?:hey|hi|hello|yo|salam|salaam|assalam(?:u)?\s*alaykum|as-?salamu\s*alaykum)\s*(?:mew)?[!,.\s]*)+(?:how\s+(?:are\s+you|is\s+everything|was\s+it|are\s+things|you\s+doing)(?:\s+today)?[?!.\s]*)?$/i;

const FITNESS_ONLY_RE =
  /\b(calories?|kcal|ate|eaten|protein|workout|lifted|bench|squat|deadlift|pounds|lbs|kg|body\s*weight|weighed|gym progress|weight progression)\b/i;

const COACHING_BROAD_RE =
  /\b(lazy|procrastinat\w*|slack\w*|scold|accountable|review my day|plan my day|briefing|schedule|calendar|salah|fajr|dhuhr|asr|maghrib|isha|prayer|career|job|application|journal|muhasabah|overwhelmed|tired|sad|stressed)\b/i;

const FOCUS_START_RE =
  /^(?:please\s+|can you\s+|hey mew[, ]+)?(?:start|set|begin|launch)\s+(?:a\s+)?(?:\d{1,3}\s*(?:min|minute|minutes|hr|hour)\s+)?(?:focus(?:\s+timer)?|pomodoro|deep\s*work|sprint)(?!.*\b(?:from|calendar|am|pm)\b)\b/i;

/**
 * Progressive prompt composer: loads ONLY the domain modules needed for the
 * detected intent & sub-topic, slashing TTFT tokens while keeping full coaching depth.
 */
export function composeCoachPrompt(intent: MewIntent = "coaching", opts: ComposePromptOptions = {}): string {
  const hasSources = opts.hasSources === true;
  const includeMemory = opts.includeMemory !== false;
  const cleanedQuery = (opts.queryText ?? "").trim();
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
      // Query-scoped fast slices (only when text/caption is known; uncaptioned audio & tests get full suite)
      if (cleanedQuery && !hasSources && FOCUS_START_RE.test(cleanedQuery)) {
        parts.push(SCHEDULING_PROMPT, NAVIGATION_PROMPT);
      } else if (cleanedQuery && !hasSources && PURE_GREETING_RE.test(cleanedQuery)) {
        parts.push(accountability, daily);
        if (includeMemory) parts.push(MEMORY_POLICY_PROMPT);
      } else if (cleanedQuery && !hasSources && FITNESS_ONLY_RE.test(cleanedQuery) && !COACHING_BROAD_RE.test(cleanedQuery)) {
        parts.push(wellbeing, SCHEDULING_PROMPT);
        if (includeMemory) parts.push(MEMORY_POLICY_PROMPT);
      } else {
        parts.push(COACHING_PROMPT, timeCoach, SCHEDULING_PROMPT, NAVIGATION_PROMPT);
        if (includeMemory) parts.push(MEMORY_POLICY_PROMPT);
        if (hasSources) parts.push(NOTES_SEARCH_PROMPT);
      }
      break;
  }

  return parts.join("\n\n");
}
