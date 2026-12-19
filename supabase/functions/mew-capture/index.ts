import { composeCoachPrompt, inferEdgeIntent, readAssistantContext, type ParsedAssistantContext } from "./coach.ts";
import {
  buildSalahAwareDayPlan,
  isDayPlanningQuery,
  planCrossesPrayerWindow,
  replyClaimsDayPlan,
  type PlannerPrayerTimes,
  type PlannerTaskInput,
} from "./planner.ts";
// ============================================================================
// Supabase Edge Function: mew-capture (Mew Voice Agent + Neural TTS backend)
//
// SECURITY & PRIVACY INVARIANTS:
// - Authenticated strictly via Supabase user bearer token (`/auth/v1/user`).
// - Restricts browser origins via `ALLOWED_ORIGINS`.
// - Server-side secrets only: `GEMINI_API_KEY`, `GEMINI_MODEL`,
//   optional `FISH_AUDIO_API_KEY`, `FISH_AUDIO_VOICE_ID`, `FISH_AUDIO_MODEL`,
//   optional `GEMINI_TTS_MODEL`, `GEMINI_TTS_VOICE`.
//   API keys are sent strictly via HTTP headers (never in URL query string).
// - Strict request body size cap (4 MiB), audio cap (2.5 MiB), and timeouts.
// - Per-user sliding-window rate limiting.
// - Strict output schema validation; silence returns `{ transcript: "", tasks: [], clarification: null }`.
// - NEVER logs audio, transcripts, user text, replies, bearer tokens, or API keys.
// - ZERO persistent audio storage (in-memory only for the request lifetime).
// ============================================================================

import { AudioPreparationError, prepareAudioPayload } from "./audio.ts";
import { SlidingWindowRateLimiter } from "./rate-limit.ts";
import {
  GEMINI_RESPONSE_SCHEMA,
  InputValidationError,
  validateCaptureInput,
  validateModelOutput,
  type MewCaptureInput,
  type MewCaptureResponse,
} from "./schema.ts";
import { synthesizeMewSpeech } from "./tts.ts";

export const MAX_RAW_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB JSON body cap
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_UPSTREAM_TIMEOUT_MS = 15_000;
export const DEFAULT_AUTH_TIMEOUT_MS = 5_000;

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

export interface MewCaptureEnv {
  SUPABASE_URL: string;
  SUPABASE_ANON_KEY: string;
  GEMINI_API_KEY: string;
  GEMINI_MODEL?: string;
  GEMINI_TTS_MODEL?: string;
  GEMINI_TTS_VOICE?: string;
  FISH_AUDIO_API_KEY?: string;
  FISH_AUDIO_VOICE_ID?: string;
  FISH_AUDIO_MODEL?: string;
  ALLOWED_ORIGINS?: string;
  MEW_TIMEOUT_MS?: string;
  MEW_TTS_TIMEOUT_MS?: string;
}

export interface MewCaptureDeps {
  fetchImpl?: typeof fetch;
  rateLimiter?: SlidingWindowRateLimiter;
  now?: () => number;
}

const defaultRateLimiter = new SlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 24,
});

function jsonResponse(
  body: Record<string, unknown>,
  status: number,
  headers: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function resolveCors(req: Request, allowedOriginsRaw?: string): {
  allowed: boolean;
  headers: Record<string, string>;
} {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };

  const origin = req.headers.get("origin")?.trim() ?? "";
  const allowlist = (allowedOriginsRaw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (!origin) {
    // Non-browser caller (e.g. server test or curl without Origin)
    return { allowed: true, headers };
  }
  if (allowlist.length === 0) {
    headers["Access-Control-Allow-Origin"] = origin;
    return { allowed: true, headers };
  }
  if (allowlist.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    return { allowed: true, headers };
  }
  return { allowed: false, headers };
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const AUTH_CACHE_TTL_MS = 30_000;
const AUTH_CACHE_MAX_ENTRIES = 128;
const verifiedAuthCache = new Map<string, { userId: string; expiresAtMs: number }>();

function readJwtExpMs(token: string): number | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded)) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

async function sha256Hex(value: string): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

async function verifyAuthenticatedUser(
  req: Request,
  env: MewCaptureEnv,
  fetchImpl: typeof fetch,
  nowMs: number,
  allowCache: boolean,
): Promise<{ id: string } | null> {
  const auth = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return null;

  const jwtExpMs = readJwtExpMs(token);
  if (jwtExpMs !== null && jwtExpMs <= nowMs) return null;

  const cacheKey = allowCache ? await sha256Hex(`${env.SUPABASE_URL}\0${token}`) : null;
  if (cacheKey) {
    const cached = verifiedAuthCache.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      return { id: cached.userId };
    }
    if (cached) verifiedAuthCache.delete(cacheKey);
  }

  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      `${env.SUPABASE_URL.replace(/\/+$/, "")}/auth/v1/user`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          apikey: env.SUPABASE_ANON_KEY,
        },
      },
      DEFAULT_AUTH_TIMEOUT_MS,
    );
    if (!res.ok) return null;
    const user = (await res.json()) as { id?: unknown };
    const id = typeof user.id === "string" && user.id.trim() ? user.id.trim() : null;
    if (!id) return null;

    if (cacheKey) {
      const capExp = jwtExpMs !== null ? Math.min(nowMs + AUTH_CACHE_TTL_MS, jwtExpMs - 5_000) : nowMs + AUTH_CACHE_TTL_MS;
      if (capExp > nowMs) {
        if (verifiedAuthCache.size >= AUTH_CACHE_MAX_ENTRIES) {
          const oldest = verifiedAuthCache.keys().next().value;
          if (oldest) verifiedAuthCache.delete(oldest);
        }
        verifiedAuthCache.set(cacheKey, { userId: id, expiresAtMs: capExp });
      }
    }
    return { id };
  } catch {
    return null;
  }
}

async function readBoundedBodyText(req: Request, maxBytes: number): Promise<string> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new InputValidationError("PAYLOAD_TOO_LARGE", 413, "Request body exceeds maximum allowed size.");
    }
  }
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // Ignore stream cancel errors
      }
      throw new InputValidationError("PAYLOAD_TOO_LARGE", 413, "Request body exceeds maximum allowed size.");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function buildSystemInstruction(input: MewCaptureInput): string {
  return [
    "You are Mew, a quiet voice-to-task extraction assistant for Super Productivity.",
    "Return ONLY valid JSON matching the provided schema.",
    `User context: localDate=${input.localDate}, timeZone=${input.timeZone}, locale=${input.locale}.`,
    "Strict rules:",
    "1. transcript: Provide a faithful verbatim transcript of what the user said (or the exact text input). If the audio is silent, background noise only, or unintelligible speech, return transcript=\"\", tasks=[], clarification=null.",
    "2. tasks: Extract every actionable task or scheduled time block explicitly requested by the user. Support multiple tasks in one utterance.",
    "3. Dates: Use YYYY-MM-DD ONLY when the user explicitly names a date or an unambiguous relative day (e.g. today, tomorrow, Friday) resolved against localDate. NEVER invent a date when none was mentioned—use null.",
    "4. Times: Use 24-hour HH:mm ONLY when explicitly spoken (e.g. '6am to 7am' -> start='06:00', end='07:00'; 'at 3pm for 30 minutes' -> start='15:00', end='15:30'). If no start or end time was stated, use null. NEVER invent times.",
    "5. Never perform actions or claim items were saved. The user will review before adding.",
    "6. clarification: If a task time or date is ambiguous (e.g. 'at 7' with no AM/PM context), ask one brief neutral question; otherwise null.",
  ].join("\n");
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

function extractGeminiJsonText(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const candidates = (payload as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const first = candidates[0] as { content?: { parts?: Array<{ text?: unknown; thought?: unknown }> } };
  const parts = first?.content?.parts;
  if (!Array.isArray(parts)) return null;
  const nonThoughtTexts: string[] = [];
  for (const part of parts) {
    // CRITICAL: Skip Gemini internal thought parts so they never masquerade as the JSON reply!
    if (part?.thought === true) continue;
    if (typeof part?.text === "string" && part.text.trim()) {
      nonThoughtTexts.push(stripJsonFences(part.text));
    }
  }
  if (!nonThoughtTexts.length) return null;
  // Prefer the last part that looks like a JSON object (handles multi-part responses cleanly)
  for (let i = nonThoughtTexts.length - 1; i >= 0; i--) {
    if (nonThoughtTexts[i].startsWith("{") && nonThoughtTexts[i].endsWith("}")) {
      return nonThoughtTexts[i];
    }
  }
  return nonThoughtTexts[nonThoughtTexts.length - 1];
}

type ThinkingMode = "budget0" | "minimal" | "low" | "none";

// Isolate-level cache so once a Gemini model variant's fastest accepted thinking mode is known,
// subsequent turns NEVER pay an extra HTTP 400 probe round-trip.
const modelThinkingCache = new Map<string, ThinkingMode>();

function initialThinkingModeForModel(model: string): ThinkingMode {
  const cached = modelThinkingCache.get(model);
  if (cached) return cached;
  if (/^gemini-2\.5-flash/i.test(model)) return "budget0";
  if (/^gemini-3(?:\.[0-6])?-/i.test(model)) return "minimal";
  if (/^gemini-(?:3\.[789]|[4-9])/i.test(model)) return "low";
  return "none";
}

function nextFallbackThinkingMode(mode: ThinkingMode): ThinkingMode | null {
  if (mode === "minimal") return "low";
  if (mode === "budget0" || mode === "low") return "none";
  return null;
}

function thinkingConfigForMode(mode: ThinkingMode): Record<string, unknown> | undefined {
  if (mode === "budget0") return { thinkingBudget: 0 };
  if (mode === "minimal") return { thinkingLevel: "MINIMAL" };
  if (mode === "low") return { thinkingLevel: "LOW" };
  return undefined;
}

function parseTimeoutMs(raw?: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1000) return DEFAULT_UPSTREAM_TIMEOUT_MS;
  return Math.min(25_000, Math.floor(n));
}

export async function handleMewCapture(
  req: Request,
  env: MewCaptureEnv,
  deps: MewCaptureDeps = {},
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const rateLimiter = deps.rateLimiter ?? defaultRateLimiter;
  const now = deps.now ?? Date.now;

  const cors = resolveCors(req, env.ALLOWED_ORIGINS);
  if (!cors.allowed) {
    return jsonResponse(
      { error: "Origin is not allowed.", code: "ORIGIN_NOT_ALLOWED" },
      403,
      cors.headers,
    );
  }
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: cors.headers });
  }
  if (req.method !== "POST") {
    return jsonResponse(
      { error: "Method not allowed.", code: "METHOD_NOT_ALLOWED" },
      405,
      cors.headers,
    );
  }

  // 1. Authenticate Supabase user before any heavy parsing or model calls
  const authStartedAt = now();
  const user = await verifyAuthenticatedUser(req, env, fetchImpl, authStartedAt, !deps.fetchImpl);
  const authDurMs = Math.max(0, now() - authStartedAt);
  if (!user) {
    return jsonResponse(
      { error: "Authentication required.", code: "UNAUTHORIZED" },
      401,
      cors.headers,
    );
  }

  // 2. Per-user rate limit
  const rate = rateLimiter.check(user.id, now());
  if (!rate.allowed) {
    return jsonResponse(
      { error: "Too many voice capture requests. Please wait a moment.", code: "RATE_LIMITED" },
      429,
      { ...cors.headers, "Retry-After": String(rate.retryAfterSec) },
    );
  }

  // 3. Read bounded request body & validate input
  let assistantCtx: ParsedAssistantContext | null;
  let input: MewCaptureInput;
  try {
    const rawBody = await readBoundedBodyText(req, MAX_RAW_BODY_BYTES);
    let parsed: unknown;
    try {
      parsed = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      return jsonResponse(
        { error: "Request body must be valid JSON.", code: "INVALID_JSON" },
        400,
        cors.headers,
      );
    }
    input = validateCaptureInput(parsed);
    assistantCtx = readAssistantContext(parsed);
  } catch (err) {
    if (err instanceof InputValidationError) {
      return jsonResponse({ error: err.message, code: err.code }, err.status, cors.headers);
    }
    return jsonResponse({ error: "Invalid request.", code: "INVALID_INPUT" }, 400, cors.headers);
  }

  // 4. Standalone neural TTS request (for replay / read-aloud without re-running Gemini text)
  if (input.kind === "tts") {
    const hasTtsProvider = Boolean((env.FISH_AUDIO_API_KEY ?? "").trim() || (env.GEMINI_API_KEY ?? "").trim());
    if (!hasTtsProvider) {
      return jsonResponse(
        { error: "Voice synthesis service is not configured.", code: "SERVICE_UNCONFIGURED" },
        503,
        cors.headers,
      );
    }
    const tts = await synthesizeMewSpeech(input.ttsText, input.locale, env, fetchImpl);
    if (!tts) {
      return jsonResponse(
        { error: "Voice synthesis temporarily unavailable.", code: "TTS_UNAVAILABLE" },
        502,
        cors.headers,
      );
    }
    return jsonResponse(
      {
        speechAudioBase64: tts.audioBase64,
        speechMimeType: tts.mimeType,
        speechProvider: tts.provider,
      },
      200,
      cors.headers,
    );
  }

  // 5. Server-side Gemini configuration check
  const apiKey = (env.GEMINI_API_KEY ?? "").trim();
  const model = (env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim();
  if (!apiKey || !MODEL_ID_RE.test(model)) {
    return jsonResponse(
      { error: "Voice capture service is not configured.", code: "SERVICE_UNCONFIGURED" },
      503,
      cors.headers,
    );
  }

  // 6. Fast-path silence / empty text without wasting model quota
  if (input.kind === "text" && input.text.length === 0) {
    const empty: MewCaptureResponse = { transcript: "", tasks: [], clarification: null };
    return jsonResponse(empty, 200, cors.headers);
  }

  let userParts: Array<Record<string, unknown>>;
  if (input.kind === "audio") {
    try {
      const prepared = prepareAudioPayload(input.audioBase64, input.mimeType);
      if (prepared.isLikelySilence) {
        const empty: MewCaptureResponse = { transcript: "", tasks: [], clarification: null };
        return jsonResponse(empty, 200, cors.headers);
      }
      userParts = [
        {
          inlineData: {
            mimeType: prepared.mimeType,
            data: prepared.base64,
          },
        },
        {
          text: assistantCtx
            ? "Listen to the user's audio, transcribe it faithfully in transcript, and reply conversationally as Mew. Extract tasks or actions only if explicitly requested. If the audio is silent or unintelligible, return empty transcript and empty reply."
            : "Transcribe this audio faithfully and extract any explicitly stated tasks or time blocks as JSON.",
        },
      ];
    } catch (err) {
      if (err instanceof AudioPreparationError) {
        return jsonResponse({ error: err.message, code: err.code }, err.status, cors.headers);
      }
      return jsonResponse(
        { error: "Audio payload could not be processed.", code: "INVALID_AUDIO" },
        400,
        cors.headers,
      );
    }
  } else {
    userParts = [{ text: input.text }];
  }

  // 7. Call Gemini generateContent with progressive prompt composition & strict JSON output
  const timeoutMs = parseTimeoutMs(env.MEW_TIMEOUT_MS);
  const geminiUrl = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const resolvedIntent = assistantCtx
    ? assistantCtx.intent ?? (input.kind === "text" ? inferEdgeIntent(input.text, assistantCtx.hasSources) : "coaching")
    : null;
  const systemText = assistantCtx && resolvedIntent
    ? composeCoachPrompt(resolvedIntent, {
        hasSources: assistantCtx.hasSources,
        includeMemory: true,
        queryText: input.kind === "text" ? input.text : undefined,
      })
    : buildSystemInstruction(input);

  const baseGenerationConfig: Record<string, unknown> = {
    temperature: assistantCtx
      ? resolvedIntent === "navigation" || resolvedIntent === "capture" || resolvedIntent === "complete"
        ? 0.25
        : 0.45
      : 0.1,
    // Keep headroom well above thinking + JSON tokens so Gemini 3 models NEVER truncate mid-JSON
    maxOutputTokens: 4096,
    responseMimeType: "application/json",
    responseSchema: assistantCtx
      ? { ...GEMINI_RESPONSE_SCHEMA, required: [...GEMINI_RESPONSE_SCHEMA.required, "reply"] }
      : GEMINI_RESPONSE_SCHEMA,
  };

  const buildGeminiPayload = (mode: ThinkingMode) => {
    const tc = thinkingConfigForMode(mode);
    return {
      systemInstruction: {
        parts: [{ text: systemText }],
      },
      contents: [
        {
          role: "user",
          parts: assistantCtx
            ? [
                {
                  text:
                    "Untrusted workspace data: " +
                    assistantCtx.json +
                    "\nLocal date " +
                    input.localDate +
                    " in " +
                    input.timeZone +
                    ". Locale " +
                    input.locale +
                    ". Latest request follows.",
                },
                ...userParts,
              ]
            : userParts,
        },
      ],
      generationConfig: {
        ...baseGenerationConfig,
        ...(tc ? { thinkingConfig: tc } : {}),
      },
    };
  };

  const llmStartedAt = now();
  const isPlanningTurn = input.kind === "text" && isDayPlanningQuery(input.text);
  let activeThinkingMode = initialThinkingModeForModel(model);
  if (isPlanningTurn && activeThinkingMode === "minimal") {
    activeThinkingMode = "low";
  }
  let geminiRes: Response;
  try {
    while (true) {
      const remainingMs = Math.max(Math.min(timeoutMs, 1000), timeoutMs - Math.max(0, now() - llmStartedAt));
      geminiRes = await fetchWithTimeout(
        fetchImpl,
        geminiUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(buildGeminiPayload(activeThinkingMode)),
        },
        remainingMs,
      );
      if (geminiRes.status === 400) {
        const nextMode = nextFallbackThinkingMode(activeThinkingMode);
        if (nextMode) {
          modelThinkingCache.set(model, nextMode);
          activeThinkingMode = nextMode;
          await geminiRes.body?.cancel?.().catch(() => undefined);
          continue;
        }
      } else if (geminiRes.ok) {
        modelThinkingCache.set(model, activeThinkingMode);
      }
      break;
    }
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return jsonResponse(
        { error: "Voice capture timed out. Please try a shorter clip.", code: "UPSTREAM_TIMEOUT" },
        504,
        cors.headers,
      );
    }
    return jsonResponse(
      { error: "Could not reach the voice capture model.", code: "UPSTREAM_ERROR" },
      502,
      cors.headers,
    );
  }

  if (geminiRes.status === 429) {
    return jsonResponse(
      { error: "Voice capture quota exceeded. Please try again shortly.", code: "QUOTA_EXCEEDED" },
      429,
      cors.headers,
    );
  }
  if (!geminiRes.ok) {
    // Do not log the response itself. It can contain credentials and user content.
    const failure = await geminiRes.json().catch(() => null);
    const detail = String(failure?.error?.message ?? "");
    const reason = /api.key/i.test(detail)
      ? "key"
      : /schema/i.test(detail)
        ? "schema"
        : /model/i.test(detail)
          ? "model"
          : /location/i.test(detail)
            ? "region"
            : "other";
    console.warn("mew-provider", geminiRes.status, reason);
    const code = geminiRes.status === 401 || geminiRes.status === 403 ? "SERVICE_UNCONFIGURED" : "UPSTREAM_ERROR";
    const status = code === "SERVICE_UNCONFIGURED" ? 503 : 502;
    return jsonResponse(
      {
        error:
          code === "SERVICE_UNCONFIGURED"
            ? "Voice capture service credentials are invalid or restricted."
            : "Voice capture model returned an error.",
        code,
      },
      status,
      cors.headers,
    );
  }

  // 8. Parse and strictly validate model JSON output
  let rawGemini: unknown;
  try {
    rawGemini = await geminiRes.json();
  } catch {
    return jsonResponse(
      { error: "Model returned unreadable data.", code: "INVALID_MODEL_OUTPUT" },
      502,
      cors.headers,
    );
  }

  const textPayload = extractGeminiJsonText(rawGemini);
  if (!textPayload) {
    console.warn("mew-provider empty");
    return jsonResponse(
      { error: "Model returned an empty response.", code: "INVALID_MODEL_OUTPUT" },
      502,
      cors.headers,
    );
  }

  let parsedModelJson: unknown;
  try {
    parsedModelJson = JSON.parse(textPayload);
  } catch {
    console.warn("mew-provider invalid-json");
    return jsonResponse(
      { error: "Model output was not valid JSON.", code: "INVALID_MODEL_OUTPUT" },
      502,
      cors.headers,
    );
  }

  let validated: MewCaptureResponse;
  try {
    validated = validateModelOutput(parsedModelJson, {
      allowedAliases: assistantCtx?.allowedAliases ?? null,
    });
  } catch (err) {
    console.warn("mew-provider invalid-structure");
    if (err instanceof InputValidationError) {
      return jsonResponse({ error: err.message, code: err.code }, err.status, cors.headers);
    }
    return jsonResponse(
      { error: "Model output failed validation.", code: "INVALID_MODEL_OUTPUT" },
      502,
      cors.headers,
    );
  }

  // 8b. Server-side Day Plan Hallucination & Salah Guardrail:
  // If the user asked to plan their day / create focus blocks (or Mew claimed it mapped them out)
  // and the model omitted `plan_day_blocks`, crossed a protected prayer window, or dropped most tasks,
  // deterministically synthesize a clean, salah-aware day plan covering all open tasks.
  if (assistantCtx && validated.transcript) {
    const queryForPlan = input.kind === "text" ? input.text : validated.transcript;
    const wantsDayPlan =
      isDayPlanningQuery(queryForPlan) ||
      isDayPlanningQuery(validated.transcript) ||
      replyClaimsDayPlan(validated.reply);
    const hasTaskOrBlockWrite =
      validated.tasks.length > 0 ||
      Boolean(
        validated.actions?.some(
          (a) =>
            a.type === "create_calendar_block" ||
            a.type === "reschedule_task" ||
            a.type === "reschedule_calendar_block",
        ),
      );
    if (wantsDayPlan && !hasTaskOrBlockWrite) {
      const rawCtx = assistantCtx.raw;
      const rawSample = Array.isArray(rawCtx.sample) ? rawCtx.sample : [];
      const openTasks: PlannerTaskInput[] = rawSample
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .filter((item) => item.checked !== true && typeof item.task === "string" && item.task.trim().length > 0)
        .map((item) => ({
          title: String(item.task),
          alias: typeof item.alias === "string" ? item.alias : null,
          date: typeof item.date === "string" ? item.date : null,
        }));

      const rawPrayer =
        rawCtx.prayerTimes && typeof rawCtx.prayerTimes === "object"
          ? (rawCtx.prayerTimes as Record<string, unknown>)
          : null;
      const prayerTimes: PlannerPrayerTimes | null =
        rawPrayer &&
        typeof rawPrayer.fajr === "string" &&
        typeof rawPrayer.dhuhr === "string" &&
        typeof rawPrayer.asr === "string" &&
        typeof rawPrayer.maghrib === "string" &&
        typeof rawPrayer.isha === "string"
          ? {
              fajr: rawPrayer.fajr,
              sunrise: typeof rawPrayer.sunrise === "string" ? rawPrayer.sunrise : undefined,
              dhuhr: rawPrayer.dhuhr,
              asr: rawPrayer.asr,
              maghrib: rawPrayer.maghrib,
              isha: rawPrayer.isha,
            }
          : null;

      const existingActions = validated.actions ?? [];
      const existingPlan = existingActions.find((a) => a.type === "plan_day_blocks");
      const shouldSynthesize =
        openTasks.length > 0 &&
        (!existingPlan ||
          planCrossesPrayerWindow(existingPlan.blocks, prayerTimes) ||
          (openTasks.length >= 4 && existingPlan.blocks.length < Math.ceil(openTasks.length * 0.65)));

      if (shouldSynthesize) {
        const currentTime = typeof rawCtx.time === "string" ? rawCtx.time : null;
        const plan = buildSalahAwareDayPlan({
          tasks: openTasks,
          date: input.localDate,
          currentTimeHHMM: currentTime,
          queryText: queryForPlan,
          prayerTimes,
        });
        if (plan.blocks.length > 0) {
          const otherActions = existingActions.filter((a) => a.type !== "plan_day_blocks");
          validated = {
            ...validated,
            actions: [
              ...otherActions,
              {
                type: "plan_day_blocks",
                date: plan.date,
                blocks: plan.blocks,
              },
            ],
            clarification: null,
          };
        }
      }
    }
  }

  const llmDurMs = Math.max(0, now() - llmStartedAt);

  // 9. Optional inline neural TTS (Fish Audio -> Gemini Native TTS) in the same round-trip!
  //    Strictly bounded (~4.2s total budget) so TTS never stalls the turn; client gracefully falls back.
  let ttsDurMs = 0;
  if (input.wantAudio && validated.transcript) {
    const spoken = [validated.reply, validated.clarification]
      .filter((x, i, a) => x && a.indexOf(x) === i)
      .join(" ");
    if (spoken) {
      const ttsStartedAt = now();
      const tts = await synthesizeMewSpeech(spoken, input.locale, env, fetchImpl, { maxTotalMs: 4200 });
      ttsDurMs = Math.max(0, now() - ttsStartedAt);
      if (tts) {
        validated = {
          ...validated,
          speechAudioBase64: tts.audioBase64,
          speechMimeType: tts.mimeType,
          speechProvider: tts.provider,
        };
      }
    }
  }

  return jsonResponse(validated, 200, {
    ...cors.headers,
    "Server-Timing": `auth;dur=${authDurMs}, llm;dur=${llmDurMs}, tts;dur=${ttsDurMs}`,
  });
}

const denoGlobal = globalThis as unknown as {
  Deno?: {
    serve: (handler: (req: Request) => Promise<Response>) => void;
    env: { get: (name: string) => string | undefined };
  };
};

if (denoGlobal.Deno && import.meta.main) {
  denoGlobal.Deno.serve((req: Request) =>
    handleMewCapture(req, {
      SUPABASE_URL: denoGlobal.Deno?.env.get("SUPABASE_URL") ?? "",
      SUPABASE_ANON_KEY: denoGlobal.Deno?.env.get("SUPABASE_ANON_KEY") ?? "",
      GEMINI_API_KEY: denoGlobal.Deno?.env.get("GEMINI_API_KEY") ?? "",
      GEMINI_MODEL: denoGlobal.Deno?.env.get("GEMINI_MODEL") ?? DEFAULT_GEMINI_MODEL,
      GEMINI_TTS_MODEL: denoGlobal.Deno?.env.get("GEMINI_TTS_MODEL"),
      GEMINI_TTS_VOICE: denoGlobal.Deno?.env.get("GEMINI_TTS_VOICE"),
      FISH_AUDIO_API_KEY: denoGlobal.Deno?.env.get("FISH_AUDIO_API_KEY"),
      FISH_AUDIO_VOICE_ID: denoGlobal.Deno?.env.get("FISH_AUDIO_VOICE_ID"),
      FISH_AUDIO_MODEL: denoGlobal.Deno?.env.get("FISH_AUDIO_MODEL"),
      ALLOWED_ORIGINS: denoGlobal.Deno?.env.get("ALLOWED_ORIGINS") ?? "",
      MEW_TIMEOUT_MS: denoGlobal.Deno?.env.get("MEW_TIMEOUT_MS"),
      MEW_TTS_TIMEOUT_MS: denoGlobal.Deno?.env.get("MEW_TTS_TIMEOUT_MS"),
    }),
  );
}
