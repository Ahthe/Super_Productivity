// ============================================================================
// Request & Response Schema Validation for `mew-capture`
//
// Invariants:
// - Dates are strictly calendar-valid `YYYY-MM-DD` or `null`.
// - Times are strictly 24-hour `HH:mm` (`00:00`–`23:59`) or `null`.
// - Empty/silent transcript NEVER emits tasks.
// - Never invents dates or performs actions; output is strictly for user review.
// ============================================================================

export const MAX_TEXT_LENGTH = 2000;
export const MAX_TRANSCRIPT_LENGTH = 4000;
export const MAX_TITLE_LENGTH = 240;
export const MAX_CLARIFICATION_LENGTH = 500;
export const MAX_TASKS = 25;

export type MewCaptureInput =
  | {
      kind: "audio";
      audioBase64: string;
      mimeType: string;
      locale: string;
      timeZone: string;
      localDate: string;
    }
  | {
      kind: "text";
      text: string;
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

  const hasAudio = obj.audioBase64 !== undefined || obj.mimeType !== undefined;
  const hasText = obj.text !== undefined;

  if (hasAudio && hasText) {
    throw new InputValidationError(
      "INVALID_INPUT",
      400,
      "Provide either {audioBase64, mimeType} or {text}, not both.",
    );
  }
  if (!hasAudio && !hasText) {
    throw new InputValidationError(
      "INVALID_INPUT",
      400,
      "Request must include either {audioBase64, mimeType} or {text}.",
    );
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
  };
}

/**
 * Strictly validates and normalizes raw parsed JSON from Gemini so the client
 * always receives a safe, contract-compliant payload.
 */
export function validateModelOutput(raw: unknown): MewCaptureResponse {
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

  // Silence invariant: empty transcript must NEVER produce tasks.
  if (!transcript) {
    return { transcript: "", tasks: [], clarification: null };
  }

  if (!Array.isArray(obj.tasks)) {
    throw new InputValidationError("INVALID_MODEL_OUTPUT", 502, "Model output tasks field must be an array.");
  }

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

    const alias = typeof rec.alias === "string" ? rec.alias.trim().replace(/^#/, "").slice(0, 64) : "";
    tasks.push({ title, date, start, end, ...(alias && !/\s/.test(alias) ? { alias } : {}) });
  }

  const reply = typeof obj.reply === "string" ? obj.reply.trim().slice(0, 1200) : "";
  const memory = typeof obj.memory === "string" ? obj.memory.trim().slice(0, 200) : "";
  return { transcript, tasks, clarification, ...(memory ? {memory} : {}), ...(reply ? { reply } : {}) };
}

export const GEMINI_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    memory: { type: "STRING", nullable: true },
    reply: { type: "STRING" },
    transcript: {
      type: "STRING",
      description:
        "Faithful verbatim transcript of the user's speech or input text. Empty string if silent, background noise only, or unintelligible.",
    },
    tasks: {
      type: "ARRAY",
      description:
        "Extracted tasks or time blocks explicitly mentioned by the user. Empty array for silence or if no actionable tasks were spoken.",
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
    clarification: {
      type: "STRING",
      nullable: true,
      description:
        "Short clarifying question if a spoken date/time or task was ambiguous; null when clear or silent.",
    },
  },
  required: ["transcript", "tasks", "clarification"],
} as const;
