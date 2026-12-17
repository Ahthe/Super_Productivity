// ============================================================================
// Neural Text-to-Speech synthesizer for `mew-capture`
//
// Provider priority:
//   1. Fish Audio (`FISH_AUDIO_API_KEY`) -> MP3 (`audio/mpeg`), low-latency neural voice
//   2. Gemini Native TTS (`GEMINI_API_KEY`) -> 24kHz 16-bit mono PCM wrapped as `audio/wav`
//
// PRIVACY & SECURITY INVARIANTS:
// - Never logs spoken text, audio bytes, or API keys.
// - API keys are passed strictly via HTTP headers, never query strings.
// - Bounded text length and strict timeout so TTS never stalls a conversation turn.
// - Purely in-memory; zero disk or database audio persistence.
// ============================================================================

import { encodeBase64 } from "./audio.ts";

export const DEFAULT_FISH_AUDIO_MODEL = "s3-pro";
export const DEFAULT_GEMINI_TTS_MODEL = "gemini-3.8-flash-tts";
export const FALLBACK_GEMINI_TTS_MODEL = "gemini-2.5-flash-preview-tts";
export const DEFAULT_GEMINI_TTS_VOICE = "Kore";
export const DEFAULT_TTS_TIMEOUT_MS = 6_000;
export const MAX_TTS_TEXT_LENGTH = 900;
export const MAX_TTS_AUDIO_BYTES = 2 * 1024 * 1024; // 2 MiB audio reply safety cap

const FISH_TTS_URL = "https://api.fish.audio/v1/tts";
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const VOICE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{1,47}$/;
const REFERENCE_ID_RE = /^[A-Za-z0-9_-]{8,96}$/;

export interface TtsEnv {
  GEMINI_API_KEY?: string;
  GEMINI_TTS_MODEL?: string;
  GEMINI_TTS_VOICE?: string;
  FISH_AUDIO_API_KEY?: string;
  FISH_AUDIO_VOICE_ID?: string;
  FISH_AUDIO_MODEL?: string;
  MEW_TTS_TIMEOUT_MS?: string;
}

export type TtsProvider = "fish-audio" | "gemini-tts";

export type TtsResult = {
  audioBase64: string;
  mimeType: string;
  provider: TtsProvider;
};

/**
 * Cleans assistant reply text for natural spoken delivery: removes inline citation
 * markers like `[1]`, collapses markdown/whitespace, and bounds total length.
 */
export function sanitizeSpokenText(raw: string): string {
  return raw
    .replace(/\s*\[\d+\]/g, "")
    .replace(/[*_`~#]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TTS_TEXT_LENGTH);
}

/**
 * Wraps raw signed 16-bit little-endian PCM bytes in a standard 44-byte RIFF/WAVE header.
 */
export function wrapPcmAsWav(pcmBytes: Uint8Array, sampleRate = 24000, channels = 1): Uint8Array {
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  const out = new Uint8Array(44 + pcmBytes.length);
  const view = new DataView(out.buffer);
  const writeAscii = (offset: number, label: string) => {
    for (let i = 0; i < label.length; i++) out[offset + i] = label.charCodeAt(i);
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + pcmBytes.length, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(36, "data");
  view.setUint32(40, pcmBytes.length, true);
  out.set(pcmBytes, 44);
  return out;
}

function decodeBase64(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64.replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function parseSampleRate(mimeType: string): number {
  const match = /rate=(\d+)/i.exec(mimeType);
  if (!match) return 24000;
  const n = Number(match[1]);
  return Number.isFinite(n) && n >= 8000 && n <= 48000 ? n : 24000;
}

function parseTtsTimeoutMs(raw?: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1000) return DEFAULT_TTS_TIMEOUT_MS;
  return Math.min(12_000, Math.floor(n));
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

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) return null;
  return buf;
}

async function synthesizeWithFishAudio(
  text: string,
  env: TtsEnv,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<TtsResult | null> {
  const apiKey = (env.FISH_AUDIO_API_KEY ?? "").trim();
  if (!apiKey) return null;

  const rawModel = (env.FISH_AUDIO_MODEL ?? DEFAULT_FISH_AUDIO_MODEL).trim();
  const model = MODEL_ID_RE.test(rawModel) ? rawModel : DEFAULT_FISH_AUDIO_MODEL;
  const rawVoiceId = (env.FISH_AUDIO_VOICE_ID ?? "").trim();
  const referenceId = REFERENCE_ID_RE.test(rawVoiceId) ? rawVoiceId : undefined;

  const payload: Record<string, unknown> = {
    text,
    format: "mp3",
    latency: "balanced",
    mp3_bitrate: 64,
    ...(referenceId ? { reference_id: referenceId } : {}),
  };

  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      FISH_TTS_URL,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          model,
        },
        body: JSON.stringify(payload),
      },
      timeoutMs,
    );
    if (!res.ok) return null;
    const bytes = await readBoundedBytes(res, MAX_TTS_AUDIO_BYTES);
    if (!bytes) return null;
    return {
      audioBase64: encodeBase64(bytes),
      mimeType: "audio/mpeg",
      provider: "fish-audio",
    };
  } catch {
    return null;
  }
}

async function callGeminiTtsModel(
  model: string,
  text: string,
  locale: string,
  voiceName: string,
  apiKey: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ ok: true; result: TtsResult } | { ok: false; retryableModel: boolean }> {
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const payload = {
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `Speak warmly, calmly, and naturally at a comfortable conversational pace: ${text}`,
          },
        ],
      },
    ],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName,
          },
        },
        ...(locale ? { languageCode: locale } : {}),
      },
    },
  };

  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(payload),
      },
      timeoutMs,
    );

    if (!res.ok) {
      return { ok: false, retryableModel: res.status === 404 || res.status === 400 };
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { mimeType?: string; data?: string };
          }>;
        };
      }>;
    };

    const parts = data?.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      const inline = part?.inlineData;
      if (!inline || typeof inline.data !== "string" || !inline.data.trim()) continue;
      const mime = (inline.mimeType ?? "audio/L16;codec=pcm;rate=24000").toLowerCase();
      const rawBytes = decodeBase64(inline.data);
      if (!rawBytes || rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_TTS_AUDIO_BYTES) continue;

      if (mime.includes("pcm") || mime.includes("l16")) {
        const sampleRate = parseSampleRate(mime);
        const wav = wrapPcmAsWav(rawBytes, sampleRate, 1);
        if (wav.byteLength > MAX_TTS_AUDIO_BYTES) continue;
        return {
          ok: true,
          result: {
            audioBase64: encodeBase64(wav),
            mimeType: "audio/wav",
            provider: "gemini-tts",
          },
        };
      }

      if (mime.startsWith("audio/")) {
        return {
          ok: true,
          result: {
            audioBase64: encodeBase64(rawBytes),
            mimeType: mime.split(";")[0] ?? "audio/wav",
            provider: "gemini-tts",
          },
        };
      }
    }
    return { ok: false, retryableModel: false };
  } catch {
    return { ok: false, retryableModel: false };
  }
}

// Isolate-level cache of Gemini TTS model IDs that returned 404/400 so we never waste
// a second round-trip probing an unavailable preview model.
const unavailableGeminiTtsModels = new Set<string>();

async function synthesizeWithGeminiTts(
  text: string,
  locale: string,
  env: TtsEnv,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<TtsResult | null> {
  const apiKey = (env.GEMINI_API_KEY ?? "").trim();
  if (!apiKey || timeoutMs < 1000) return null;

  const rawModel = (env.GEMINI_TTS_MODEL ?? DEFAULT_GEMINI_TTS_MODEL).trim();
  const requestedModel = MODEL_ID_RE.test(rawModel) ? rawModel : DEFAULT_GEMINI_TTS_MODEL;
  const primaryModel = unavailableGeminiTtsModels.has(requestedModel) ? FALLBACK_GEMINI_TTS_MODEL : requestedModel;
  const rawVoice = (env.GEMINI_TTS_VOICE ?? DEFAULT_GEMINI_TTS_VOICE).trim();
  const voiceName = VOICE_NAME_RE.test(rawVoice) ? rawVoice : DEFAULT_GEMINI_TTS_VOICE;

  const startedAt = Date.now();
  const first = await callGeminiTtsModel(primaryModel, text, locale, voiceName, apiKey, fetchImpl, timeoutMs);
  if (first.ok) return first.result;

  if (first.retryableModel && primaryModel !== FALLBACK_GEMINI_TTS_MODEL) {
    unavailableGeminiTtsModels.add(primaryModel);
    const remainingMs = timeoutMs - Math.max(0, Date.now() - startedAt);
    if (remainingMs >= 1000) {
      const second = await callGeminiTtsModel(
        FALLBACK_GEMINI_TTS_MODEL,
        text,
        locale,
        voiceName,
        apiKey,
        fetchImpl,
        remainingMs,
      );
      if (second.ok) return second.result;
    }
  }

  return null;
}

/**
 * Synthesizes natural neural speech for Mew's reply.
 * Tries Fish Audio first (when configured), then Gemini Native TTS (reusing `GEMINI_API_KEY`).
 * Enforces a bounded total wall-clock budget so slow/unavailable TTS never stalls a conversation turn.
 */
export async function synthesizeMewSpeech(
  rawText: string,
  locale: string,
  env: TtsEnv,
  fetchImpl: typeof fetch = fetch,
  opts?: { maxTotalMs?: number },
): Promise<TtsResult | null> {
  const text = sanitizeSpokenText(rawText);
  if (!text) return null;

  const configuredTimeout = parseTtsTimeoutMs(env.MEW_TTS_TIMEOUT_MS);
  const totalBudgetMs = opts?.maxTotalMs ? Math.min(configuredTimeout, opts.maxTotalMs) : configuredTimeout;
  const startedAt = Date.now();

  if ((env.FISH_AUDIO_API_KEY ?? "").trim()) {
    const fishTimeout = Math.min(totalBudgetMs, 3500);
    const fish = await synthesizeWithFishAudio(text, env, fetchImpl, fishTimeout);
    if (fish) return fish;
  }

  const remainingMs = totalBudgetMs - Math.max(0, Date.now() - startedAt);
  if (remainingMs < 1200) return null;

  return await synthesizeWithGeminiTts(text, locale, env, fetchImpl, remainingMs);
}
