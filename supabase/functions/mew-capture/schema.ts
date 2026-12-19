// ============================================================================
// Request & Response Schema Validation for `mew-capture`
//
// Invariants:
// - Dates are strictly calendar-valid `YYYY-MM-DD` or `null`.
// - Times are strictly 24-hour `HH:mm` (`00:00`–`23:59`) or `null`.
// - Empty/silent transcript NEVER emits tasks or actions.
// - Agent actions are strictly allowlisted and sanitized.
// ============================================================================

export const MAX_TEXT_LENGTH = 2000;
export const MAX_TTS_TEXT_LENGTH = 1200;
export const MAX_TRANSCRIPT_LENGTH = 4000;
export const MAX_TITLE_LENGTH = 240;
export const MAX_CLARIFICATION_LENGTH = 500;
export const MAX_TASKS = 25;
export const MAX_ACTIONS = 8;

export const ALLOWED_MEMORY_BUCKETS = [
  "preferences",
  "routines",
  "projects",
  "general",
] as const;

export type AllowedMemoryBucket = (typeof ALLOWED_MEMORY_BUCKETS)[number];

export const ALLOWED_VIEW_TARGETS = [
  "calendar",
  "dashboard",
  "goals",
  "fitness",
  "unfinished",
  "today",
  "focus",
  "deepwork",
] as const;

export type AllowedViewTarget = (typeof ALLOWED_VIEW_TARGETS)[number];

export const ALLOWED_AMBIENCE_SOUNDS = [
  "rain",
  "rain_fire",
  "brown",
  "fireplace",
  "forest",
  "off",
] as const;

export type AllowedAmbienceSound = (typeof ALLOWED_AMBIENCE_SOUNDS)[number];

export const ALLOWED_FOCUS_COMMANDS = ["pause", "resume", "finish", "cancel"] as const;
export type AllowedFocusCommand = (typeof ALLOWED_FOCUS_COMMANDS)[number];

export type MewPlannedBlock = {
  title: string;
  start: string;
  end: string;
  taskQuery?: string | null;
};

export type MewAgentAction =
  | { type: "complete_task"; query: string }
  | { type: "open_view"; target: AllowedViewTarget }
  | { type: "create_calendar_block"; title: string; date?: string | null; start: string; end: string }
  | { type: "reschedule_task"; query: string; date?: string | null; start?: string | null; end?: string | null }
  | { type: "rollover_tasks"; category?: string | null; fromDate?: string | null; toDate: string }
  | { type: "reschedule_calendar_block"; query: string; date?: string | null; start: string; end?: string | null }
  | { type: "plan_day_blocks"; date?: string | null; blocks: MewPlannedBlock[] }
  | {
      type: "save_reflection";
      date?: string | null;
      wins?: string[];
      lesson?: string | null;
      tomorrowIntention?: string | null;
      text?: string | null;
    }
  | { type: "log_calories"; calories: number; label?: string; proteinG?: number; date?: string | null }
  | {
      type: "log_workout";
      exercise: string;
      weightLbs: number;
      sets?: number;
      reps?: number;
      date?: string | null;
    }
  | { type: "log_bodyweight"; weightLbs: number; date?: string | null }
  | { type: "start_focus"; minutes: number; label?: string; deepWork?: boolean }
  | { type: "control_focus"; command: AllowedFocusCommand }
  | { type: "set_ambience"; sound: AllowedAmbienceSound }
  | { type: "create_page"; title: string }
  | { type: "log_goal"; goal: string; amount: number; date?: string | null };

export type MewCaptureInput =
  | {
      kind: "audio";
      audioBase64: string;
      mimeType: string;
      locale: string;
      timeZone: string;
      localDate: string;
      wantAudio: boolean;
    }
  | {
      kind: "text";
      text: string;
      locale: string;
      timeZone: string;
      localDate: string;
      wantAudio: boolean;
    }
  | {
      kind: "tts";
      ttsText: string;
      locale: string;
      timeZone: string;
      localDate: string;
    };

export type MewCaptureTask = {
  title: string;
  date: string | null;
  start: string | null;
  end: string | null;
  alias?: string | null;
};

export type MewCaptureResponse = {
  transcript: string;
  tasks: MewCaptureTask[];
  clarification: string | null;
  reply?: string;
  memory?: string;
  memoryBucket?: AllowedMemoryBucket;
  forgetMemory?: string;
  actions?: MewAgentAction[];
  endConversation?: boolean;
  speechAudioBase64?: string;
  speechMimeType?: string;
  speechProvider?: "fish-audio" | "gemini-tts";
};

export class InputValidationError extends Error {
  public readonly code: string;
  public readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "InputValidationError";
    this.code = code;
    this.status = status;
  }
}

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const check = new Date(Date.UTC(y, m - 1, d));
  return (
    check.getUTCFullYear() === y &&
    check.getUTCMonth() === m - 1 &&
    check.getUTCDate() === d
  );
}

export function isValidTimeHHMM(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{2}:\d{2}$/.test(value)) return false;
  const [h, m] = value.split(":").map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

/**
 * Accepts strict 24h `HH:mm` as well as common model slips like `9:00`, `9:30 am`, `2:15 PM`, or `24:00`
 * and normalizes them into strict 24h `HH:mm` so valid scheduled blocks are never silently dropped.
 */
export function normalizeTimeHHMM(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (isValidTimeHHMM(trimmed)) return trimmed;
  if (trimmed === "24:00") return "23:59";
  // Single-digit hour 24h ("9:00", "7:30")
  const bare = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (bare) {
    const h = Number(bare[1]);
    const m = Number(bare[2]);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
    return null;
  }
  // 12-hour clock ("9:00 AM", "2:30pm", "12 pm")
  const ampm = /^@?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(trimmed);
  if (ampm) {
    const h12 = Number(ampm[1]);
    const m = Number(ampm[2] ?? 0);
    if (h12 >= 1 && h12 <= 12 && m >= 0 && m <= 59) {
      const h24 = (h12 % 12) + (ampm[3].toLowerCase() === "pm" ? 12 : 0);
      return `${String(h24).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
  }
  return null;
}

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function normalizeLocale(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "en-US";
  const trimmed = value.trim();
  if (trimmed.length > 35 || !/^[A-Za-z0-9-]+$/.test(trimmed)) {
    throw new InputValidationError("INVALID_INPUT", 400, "Invalid locale format.");
  }
  return trimmed;
}

export function validateCaptureInput(raw: unknown): MewCaptureInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InputValidationError("INVALID_INPUT", 400, "Request body must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;

  if (!isValidIsoDate(obj.localDate)) {
    throw new InputValidationError("INVALID_INPUT", 400, "localDate must be a valid YYYY-MM-DD date.");
  }
  if (!isValidTimeZone(obj.timeZone)) {
    throw new InputValidationError("INVALID_INPUT", 400, "timeZone must be a valid IANA time zone.");
  }
  const locale = normalizeLocale(obj.locale);
  const wantAudio = obj.wantAudio === true;

  const hasAudio = obj.audioBase64 !== undefined || obj.mimeType !== undefined;
  const hasText = obj.text !== undefined;
  const hasTts = obj.ttsText !== undefined;

  const modeCount = Number(hasAudio) + Number(hasText) + Number(hasTts);
  if (modeCount > 1) {
    throw new InputValidationError(
      "INVALID_INPUT",
      400,
      "Provide only one of {audioBase64, mimeType}, {text}, or {ttsText}.",
    );
  }
  if (modeCount === 0) {
    throw new InputValidationError(
      "INVALID_INPUT",
      400,
      "Request must include {audioBase64, mimeType}, {text}, or {ttsText}.",
    );
  }

  if (hasTts) {
    if (typeof obj.ttsText !== "string") {
      throw new InputValidationError("INVALID_INPUT", 400, "ttsText must be a string.");
    }
    const trimmed = obj.ttsText.trim();
    if (!trimmed) {
      throw new InputValidationError("INVALID_INPUT", 400, "ttsText must be a non-empty string.");
    }
    if (trimmed.length > MAX_TTS_TEXT_LENGTH) {
      throw new InputValidationError(
        "PAYLOAD_TOO_LARGE",
        413,
        `ttsText exceeds maximum length of ${MAX_TTS_TEXT_LENGTH} characters.`,
      );
    }
    return {
      kind: "tts",
      ttsText: trimmed,
      locale,
      timeZone: obj.timeZone.trim(),
      localDate: obj.localDate,
    };
  }

  if (hasText) {
    if (typeof obj.text !== "string") {
      throw new InputValidationError("INVALID_INPUT", 400, "text must be a string.");
    }
    const trimmed = obj.text.trim();
    if (trimmed.length > MAX_TEXT_LENGTH) {
      throw new InputValidationError(
        "PAYLOAD_TOO_LARGE",
        413,
        `text exceeds maximum length of ${MAX_TEXT_LENGTH} characters.`,
      );
    }
    return {
      kind: "text",
      text: trimmed,
      locale,
      timeZone: obj.timeZone.trim(),
      localDate: obj.localDate,
      wantAudio,
    };
  }

  if (typeof obj.audioBase64 !== "string" || !obj.audioBase64.trim()) {
    throw new InputValidationError("INVALID_INPUT", 400, "audioBase64 must be a non-empty string.");
  }
  if (typeof obj.mimeType !== "string" || !obj.mimeType.trim()) {
    throw new InputValidationError("INVALID_INPUT", 400, "mimeType must be a non-empty string.");
  }

  return {
    kind: "audio",
    audioBase64: obj.audioBase64,
    mimeType: obj.mimeType.trim(),
    locale,
    timeZone: obj.timeZone.trim(),
    localDate: obj.localDate,
    wantAudio,
  };
}

const VIEW_SET = new Set<string>(ALLOWED_VIEW_TARGETS);
const MEMORY_BUCKET_SET = new Set<string>(ALLOWED_MEMORY_BUCKETS);
const AMBIENCE_SET = new Set<string>(ALLOWED_AMBIENCE_SOUNDS);
const FOCUS_CMD_SET = new Set<string>(ALLOWED_FOCUS_COMMANDS);

export type ValidateOutputOptions = {
  allowedAliases?: string[] | null;
};

function sanitizeActions(rawActions: unknown): MewAgentAction[] {
  if (!Array.isArray(rawActions)) return [];
  const actions: MewAgentAction[] = [];
  for (const item of rawActions) {
    if (actions.length >= MAX_ACTIONS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "complete_task" && typeof rec.query === "string") {
      const query = rec.query.replace(/\s+/g, " ").trim().slice(0, 120);
      if (query) actions.push({ type: "complete_task", query });
    } else if (rec.type === "open_view" && typeof rec.target === "string") {
      const target = rec.target.trim().toLowerCase();
      if (VIEW_SET.has(target)) {
        actions.push({ type: "open_view", target: target as AllowedViewTarget });
      }
    } else if (rec.type === "create_calendar_block" && typeof rec.title === "string") {
      const title = rec.title.replace(/\s+/g, " ").trim().slice(0, 120);
      const start = normalizeTimeHHMM(rec.start);
      const end = normalizeTimeHHMM(rec.end);
      if (title && start && end && start !== end) {
        const date = isValidIsoDate(rec.date) ? rec.date : null;
        actions.push({
          type: "create_calendar_block",
          title,
          start,
          end,
          ...(date ? { date } : {}),
        });
      }
    } else if (rec.type === "reschedule_task" && typeof rec.query === "string") {
      const query = rec.query.replace(/\s+/g, " ").trim().slice(0, 120);
      const date = isValidIsoDate(rec.date) ? rec.date : null;
      const start = normalizeTimeHHMM(rec.start);
      const rawEnd = normalizeTimeHHMM(rec.end);
      const end = start && rawEnd && rawEnd !== start ? rawEnd : null;
      if (query && (date || start)) {
        actions.push({
          type: "reschedule_task",
          query,
          ...(date ? { date } : {}),
          ...(start ? { start } : {}),
          ...(end ? { end } : {}),
        });
      }
    } else if (rec.type === "rollover_tasks") {
      const toDate = isValidIsoDate(rec.toDate) ? rec.toDate : isValidIsoDate(rec.date) ? rec.date : null;
      const fromDate = isValidIsoDate(rec.fromDate) ? rec.fromDate : null;
      const category =
        typeof rec.category === "string" && rec.category.trim()
          ? rec.category.replace(/\s+/g, " ").trim().replace(/^#/, "").slice(0, 48)
          : null;
      if (toDate) {
        actions.push({
          type: "rollover_tasks",
          toDate,
          ...(fromDate ? { fromDate } : {}),
          ...(category ? { category } : {}),
        });
      }
    } else if (rec.type === "reschedule_calendar_block" && typeof rec.query === "string") {
      const query = rec.query.replace(/\s+/g, " ").trim().slice(0, 120);
      const start = normalizeTimeHHMM(rec.start);
      const rawEnd = normalizeTimeHHMM(rec.end);
      const end = start && rawEnd && rawEnd !== start ? rawEnd : null;
      const date = isValidIsoDate(rec.date) ? rec.date : null;
      if (query && start) {
        actions.push({
          type: "reschedule_calendar_block",
          query,
          start,
          ...(end ? { end } : {}),
          ...(date ? { date } : {}),
        });
      }
    } else if (rec.type === "plan_day_blocks" && Array.isArray(rec.blocks)) {
      const date = isValidIsoDate(rec.date) ? rec.date : null;
      const blocks: MewPlannedBlock[] = [];
      for (const rawBlock of rec.blocks) {
        if (blocks.length >= 16) break;
        if (!rawBlock || typeof rawBlock !== "object" || Array.isArray(rawBlock)) continue;
        const b = rawBlock as Record<string, unknown>;
        const title = typeof b.title === "string" ? b.title.replace(/\s+/g, " ").trim().slice(0, 100) : "";
        const start = normalizeTimeHHMM(b.start);
        const end = normalizeTimeHHMM(b.end);
        if (!title || !start || !end || start === end) continue;
        const taskQuery =
          typeof b.taskQuery === "string" && b.taskQuery.trim()
            ? b.taskQuery.replace(/\s+/g, " ").trim().slice(0, 100)
            : null;
        blocks.push({ title, start, end, ...(taskQuery ? { taskQuery } : {}) });
      }
      if (blocks.length > 0) {
        actions.push({
          type: "plan_day_blocks",
          ...(date ? { date } : {}),
          blocks,
        });
      }
    } else if (rec.type === "save_reflection") {
      const date = isValidIsoDate(rec.date) ? rec.date : null;
      const wins = Array.isArray(rec.wins)
        ? rec.wins
            .filter((w): w is string => typeof w === "string")
            .map((w) => w.replace(/\s+/g, " ").trim().slice(0, 120))
            .filter(Boolean)
            .slice(0, 4)
        : [];
      const lesson =
        typeof rec.lesson === "string" && rec.lesson.trim()
          ? rec.lesson.replace(/\s+/g, " ").trim().slice(0, 180)
          : null;
      const tomorrowIntention =
        typeof rec.tomorrowIntention === "string" && rec.tomorrowIntention.trim()
          ? rec.tomorrowIntention.replace(/\s+/g, " ").trim().slice(0, 180)
          : null;
      const text =
        typeof rec.text === "string" && rec.text.trim()
          ? rec.text.trim().slice(0, 400)
          : null;
      if (wins.length > 0 || lesson || tomorrowIntention || text) {
        actions.push({
          type: "save_reflection",
          ...(date ? { date } : {}),
          ...(wins.length ? { wins } : {}),
          ...(lesson ? { lesson } : {}),
          ...(tomorrowIntention ? { tomorrowIntention } : {}),
          ...(text ? { text } : {}),
        });
      }
    } else if (rec.type === "log_calories") {
      const cal = typeof rec.calories === "number" ? Math.round(rec.calories) : Number.NaN;
      if (Number.isFinite(cal) && cal >= 1 && cal <= 15000) {
        const label =
          typeof rec.label === "string" && rec.label.trim()
            ? rec.label.replace(/\s+/g, " ").trim().slice(0, 80)
            : undefined;
        const proteinRaw = typeof rec.proteinG === "number" ? Math.round(rec.proteinG) : Number.NaN;
        const proteinG = Number.isFinite(proteinRaw) && proteinRaw >= 1 && proteinRaw <= 600 ? proteinRaw : undefined;
        const date = isValidIsoDate(rec.date) ? rec.date : null;
        actions.push({
          type: "log_calories",
          calories: cal,
          ...(label ? { label } : {}),
          ...(proteinG ? { proteinG } : {}),
          ...(date ? { date } : {}),
        });
      }
    } else if (rec.type === "log_workout" && typeof rec.exercise === "string") {
      const exercise = rec.exercise.replace(/\s+/g, " ").trim().slice(0, 64);
      const weightLbs = typeof rec.weightLbs === "number" ? Math.round(rec.weightLbs * 10) / 10 : Number.NaN;
      if (exercise && Number.isFinite(weightLbs) && weightLbs >= 0 && weightLbs <= 2000) {
        const setsRaw = typeof rec.sets === "number" ? Math.round(rec.sets) : Number.NaN;
        const repsRaw = typeof rec.reps === "number" ? Math.round(rec.reps) : Number.NaN;
        const sets = Number.isFinite(setsRaw) && setsRaw >= 1 && setsRaw <= 50 ? setsRaw : 3;
        const reps = Number.isFinite(repsRaw) && repsRaw >= 1 && repsRaw <= 500 ? repsRaw : 8;
        const date = isValidIsoDate(rec.date) ? rec.date : null;
        actions.push({
          type: "log_workout",
          exercise,
          weightLbs,
          sets,
          reps,
          ...(date ? { date } : {}),
        });
      }
    } else if (rec.type === "log_bodyweight") {
      const weightLbs = typeof rec.weightLbs === "number" ? Math.round(rec.weightLbs * 10) / 10 : Number.NaN;
      if (Number.isFinite(weightLbs) && weightLbs >= 40 && weightLbs <= 800) {
        const date = isValidIsoDate(rec.date) ? rec.date : null;
        actions.push({
          type: "log_bodyweight",
          weightLbs,
          ...(date ? { date } : {}),
        });
      }
    } else if (rec.type === "start_focus") {
      const rawMin = typeof rec.minutes === "number" ? Math.round(rec.minutes) : 25;
      if (Number.isFinite(rawMin) && rawMin >= 1 && rawMin <= 180) {
        const label =
          typeof rec.label === "string" && rec.label.trim()
            ? rec.label.replace(/\s+/g, " ").trim().slice(0, 80)
            : undefined;
        actions.push({
          type: "start_focus",
          minutes: rawMin,
          ...(label ? { label } : {}),
          ...(rec.deepWork === true ? { deepWork: true } : {}),
        });
      }
    } else if (rec.type === "control_focus" && typeof rec.command === "string") {
      const command = rec.command.trim().toLowerCase();
      if (FOCUS_CMD_SET.has(command)) {
        actions.push({ type: "control_focus", command: command as AllowedFocusCommand });
      }
    } else if (rec.type === "set_ambience" && typeof rec.sound === "string") {
      const normalized = rec.sound.trim().toLowerCase().replace(/[\s&-]+/g, "_");
      const mapped =
        normalized === "fire_rain" || normalized === "fire_and_rain" || normalized === "rain_and_fire"
          ? "rain_fire"
          : normalized === "fire"
            ? "fireplace"
            : normalized === "brown_noise"
              ? "brown"
              : normalized === "stop" || normalized === "mute" || normalized === "none"
                ? "off"
                : normalized;
      if (AMBIENCE_SET.has(mapped)) {
        actions.push({ type: "set_ambience", sound: mapped as AllowedAmbienceSound });
      }
    } else if (rec.type === "create_page" && typeof rec.title === "string") {
      const title = rec.title.replace(/\s+/g, " ").trim().slice(0, 80);
      if (title) {
        actions.push({ type: "create_page", title });
      }
    } else if (rec.type === "log_goal" && typeof rec.goal === "string") {
      const goal = rec.goal.replace(/\s+/g, " ").trim().replace(/^#/, "").slice(0, 64);
      const amount = typeof rec.amount === "number" ? Math.round(rec.amount * 100) / 100 : Number.NaN;
      if (goal && Number.isFinite(amount) && amount > 0 && amount <= 1_000_000) {
        const date = isValidIsoDate(rec.date) ? rec.date : null;
        actions.push({
          type: "log_goal",
          goal,
          amount,
          ...(date ? { date } : {}),
        });
      }
    }
  }
  return actions;
}

/**
 * Strictly validates and normalizes raw parsed JSON from Gemini so the client
 * always receives a safe, contract-compliant payload.
 */
export function validateModelOutput(raw: unknown, opts: ValidateOutputOptions = {}): MewCaptureResponse {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InputValidationError("INVALID_MODEL_OUTPUT", 502, "Model returned an unexpected response shape.");
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.transcript !== "string") {
    throw new InputValidationError("INVALID_MODEL_OUTPUT", 502, "Model output is missing transcript.");
  }
  const transcript = obj.transcript.trim().slice(0, MAX_TRANSCRIPT_LENGTH);

  const clarification =
    typeof obj.clarification === "string" && obj.clarification.trim()
      ? obj.clarification.trim().slice(0, MAX_CLARIFICATION_LENGTH)
      : null;

  // Silence invariant: empty transcript must NEVER produce tasks or actions.
  if (!transcript) {
    return { transcript: "", tasks: [], clarification: null };
  }

  if (!Array.isArray(obj.tasks)) {
    throw new InputValidationError("INVALID_MODEL_OUTPUT", 502, "Model output tasks field must be an array.");
  }

  const aliasMap = opts.allowedAliases
    ? new Map(opts.allowedAliases.map((a) => [a.toLowerCase(), a]))
    : null;

  const tasks: MewCaptureTask[] = [];
  for (const item of obj.tasks) {
    if (tasks.length >= MAX_TASKS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.title !== "string") continue;
    const title = rec.title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_LENGTH);
    if (!title) continue;

    const date = isValidIsoDate(rec.date) ? rec.date : null;
    const start = isValidTimeHHMM(rec.start) ? rec.start : null;
    // An end time without a start time is invalid; discard it cleanly rather than inventing a start.
    const end = start && isValidTimeHHMM(rec.end) && rec.end !== start ? rec.end : null;

    const rawAlias = typeof rec.alias === "string" ? rec.alias.trim().replace(/^#/, "").slice(0, 64) : "";
    let alias = rawAlias && !/\s/.test(rawAlias) ? rawAlias : "";
    // Mechanical guardrail: when workspace aliases were supplied, canonicalize or strip hallucinated tags.
    if (alias && aliasMap) {
      alias = aliasMap.get(alias.toLowerCase()) ?? "";
    }
    tasks.push({ title, date, start, end, ...(alias ? { alias } : {}) });
  }

  const reply = typeof obj.reply === "string" ? obj.reply.trim().slice(0, 1200) : "";
  const memory = typeof obj.memory === "string" ? obj.memory.trim().slice(0, 200) : "";
  const rawBucket = typeof obj.memoryBucket === "string" ? obj.memoryBucket.trim().toLowerCase() : "";
  const memoryBucket = memory && MEMORY_BUCKET_SET.has(rawBucket) ? (rawBucket as AllowedMemoryBucket) : undefined;
  const forgetMemory = typeof obj.forgetMemory === "string" ? obj.forgetMemory.trim().slice(0, 160) : "";
  const actions = sanitizeActions(obj.actions);
  const endConversation = obj.endConversation === true;

  return {
    transcript,
    tasks,
    clarification,
    ...(memory ? { memory } : {}),
    ...(memoryBucket ? { memoryBucket } : {}),
    ...(forgetMemory ? { forgetMemory } : {}),
    ...(reply ? { reply } : {}),
    ...(actions.length ? { actions } : {}),
    ...(endConversation ? { endConversation: true } : {}),
  };
}

export const GEMINI_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    memory: { type: "STRING", nullable: true },
    memoryBucket: {
      type: "STRING",
      nullable: true,
      enum: [...ALLOWED_MEMORY_BUCKETS],
      description: "Virtual folder for memory: preferences, routines, projects, or general.",
    },
    forgetMemory: {
      type: "STRING",
      nullable: true,
      description: "Short phrase matching a saved memory to erase when the user explicitly asks to forget it.",
    },
    reply: { type: "STRING" },
    endConversation: {
      type: "BOOLEAN",
      nullable: true,
      description: "True only when the user clearly says goodbye, thanks/that's all, or asks to stop talking.",
    },
    transcript: {
      type: "STRING",
      description:
        "Faithful verbatim transcript of the user's speech or input text. Empty string if silent, background noise only, or unintelligible.",
    },
    tasks: {
      type: "ARRAY",
      description:
        "Extracted tasks or time blocks explicitly requested by the user to be added immediately. Empty array for silence or if no tasks were requested.",
      items: {
        type: "OBJECT",
        properties: {
          alias: { type: "STRING", nullable: true },
          title: {
            type: "STRING",
            description: "Concise task title without redundant date/time phrasing.",
          },
          date: {
            type: "STRING",
            nullable: true,
            description: "YYYY-MM-DD only when explicitly spoken or unambiguously relative to localDate; otherwise null.",
          },
          start: {
            type: "STRING",
            nullable: true,
            description: "24-hour HH:mm start time only when explicitly spoken; otherwise null.",
          },
          end: {
            type: "STRING",
            nullable: true,
            description: "24-hour HH:mm end time only when explicitly spoken or duration explicitly stated; otherwise null.",
          },
        },
        required: ["title", "date", "start", "end"],
      },
    },
    actions: {
      type: "ARRAY",
      nullable: true,
      description: "Direct non-destructive workspace actions explicitly requested by the user.",
      items: {
        type: "OBJECT",
        properties: {
          type: {
            type: "STRING",
            enum: [
              "complete_task",
              "open_view",
              "create_calendar_block",
              "reschedule_task",
              "rollover_tasks",
              "reschedule_calendar_block",
              "plan_day_blocks",
              "save_reflection",
              "log_calories",
              "log_workout",
              "log_bodyweight",
              "start_focus",
              "control_focus",
              "set_ambience",
              "create_page",
              "log_goal",
            ],
          },
          query: { type: "STRING", nullable: true },
          target: { type: "STRING", nullable: true, enum: [...ALLOWED_VIEW_TARGETS] },
          title: { type: "STRING", nullable: true, description: "Block or page title for create_calendar_block or create_page." },
          start: { type: "STRING", nullable: true, description: "24h HH:mm start time." },
          end: { type: "STRING", nullable: true, description: "24h HH:mm end time." },
          category: { type: "STRING", nullable: true, description: "Optional category/goal filter for rollover_tasks." },
          fromDate: { type: "STRING", nullable: true, description: "Source YYYY-MM-DD date for rollover_tasks." },
          toDate: { type: "STRING", nullable: true, description: "Destination YYYY-MM-DD date for rollover_tasks." },
          blocks: {
            type: "ARRAY",
            nullable: true,
            description: "Proposed non-overlapping daytime blocks (up to 16) for plan_day_blocks.",
            items: {
              type: "OBJECT",
              properties: {
                title: { type: "STRING" },
                start: { type: "STRING" },
                end: { type: "STRING" },
                taskQuery: { type: "STRING", nullable: true },
              },
              required: ["title", "start", "end"],
            },
          },
          wins: {
            type: "ARRAY",
            nullable: true,
            items: { type: "STRING" },
            description: "Confirmed daily wins for save_reflection.",
          },
          lesson: { type: "STRING", nullable: true, description: "Short muhasabah reflection line for save_reflection." },
          tomorrowIntention: { type: "STRING", nullable: true, description: "Tomorrow's primary niyyah/focus for save_reflection." },
          text: { type: "STRING", nullable: true, description: "Optional freeform 2-3 line reflection for save_reflection." },
          calories: { type: "NUMBER", nullable: true, description: "Calories eaten (kcal) for log_calories." },
          proteinG: { type: "NUMBER", nullable: true, description: "Optional grams of protein for log_calories." },
          label: { type: "STRING", nullable: true, description: "Optional short label for log_calories or start_focus." },
          exercise: { type: "STRING", nullable: true, description: "Exercise name for log_workout (e.g. Bench Press)." },
          weightLbs: { type: "NUMBER", nullable: true, description: "Weight in pounds (lbs) for log_workout or log_bodyweight." },
          sets: { type: "NUMBER", nullable: true, description: "Number of sets for log_workout (default 3)." },
          reps: { type: "NUMBER", nullable: true, description: "Reps per set for log_workout (default 8)." },
          minutes: { type: "NUMBER", nullable: true, description: "Focus timer duration in minutes (1-180) for start_focus." },
          deepWork: { type: "BOOLEAN", nullable: true, description: "True when user specifically asks for Deep Work mode." },
          command: { type: "STRING", nullable: true, enum: [...ALLOWED_FOCUS_COMMANDS] },
          sound: { type: "STRING", nullable: true, enum: [...ALLOWED_AMBIENCE_SOUNDS] },
          goal: { type: "STRING", nullable: true, description: "Existing supplied goal alias or name for log_goal." },
          amount: { type: "NUMBER", nullable: true, description: "Positive numeric amount completed for log_goal." },
          date: { type: "STRING", nullable: true, description: "Optional YYYY-MM-DD date if scheduling or logging for a specific day." },
        },
        required: ["type"],
      },
    },
    clarification: {
      type: "STRING",
      nullable: true,
      description:
        "Short clarifying question if a spoken date/time or task was ambiguous; null when clear or silent.",
    },
  },
  required: ["transcript", "tasks", "clarification"],
} as const;
