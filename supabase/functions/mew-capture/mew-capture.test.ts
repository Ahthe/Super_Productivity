import assert from "node:assert/strict";
import {
  encodeBase64,
  extractAdtsAacFromMp4,
  isSilentPcmWav,
  prepareAudioPayload,
} from "./audio.ts";
import { composeCoachPrompt, inferEdgeIntent } from "./coach.ts";
import {
  handleMewCapture,
  type MewCaptureEnv,
} from "./index.ts";
import { SlidingWindowRateLimiter } from "./rate-limit.ts";
import { validateModelOutput } from "./schema.ts";

// ============================================================================
// Synthetic audio builders (zero external fixtures, pure in-memory bytes)
// ============================================================================

function makePcmWav(samples: Int16Array, sampleRate = 16000): Uint8Array {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true); // 16-bit
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(44 + i * 2, samples[i], true);
  }
  return new Uint8Array(buf);
}

function makeToneWav(): Uint8Array {
  const samples = new Int16Array(800);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16000) * 12000);
  }
  return makePcmWav(samples);
}

function makeSilentWav(): Uint8Array {
  return makePcmWav(new Int16Array(800));
}

function makeWebmBytes(): Uint8Array {
  const bytes = new Uint8Array(96);
  bytes[0] = 0x1a;
  bytes[1] = 0x45;
  bytes[2] = 0xdf;
  bytes[3] = 0xa3;
  bytes.set([0x9f, 0x42, 0x86, 0x81, 0x01], 4);
  return bytes;
}

function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/**
 * Builds a minimal valid ISO BMFF (`audio/mp4`) with `ftyp`, `mdat` (2 AAC frames),
 * and `moov/trak/mdia/minf/stbl` (`stsd/mp4a/esds`, `stsz`, `stsc`, `stco`)
 * so we can verify real MP4/AAC -> ADTS `audio/aac` conversion.
 */
function makeSyntheticMp4Aac(): { mp4: Uint8Array; frames: [Uint8Array, Uint8Array] } {
  const ftyp = makeBox("ftyp", new Uint8Array([0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0, 0x69, 0x73, 0x6f, 0x6d]));
  const frame1 = new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c, 0x55, 0x66]);
  const frame2 = new Uint8Array([0x21, 0x11, 0x05, 0x61, 0x8d, 0x1d, 0x77, 0x88, 0x99]);
  const mdat = makeBox("mdat", concatBytes(frame1, frame2));
  const mdatPayloadOffset = ftyp.length + 8;

  // esds: 4-byte fullbox header + DecoderSpecificInfo tag 0x05, len 2, AAC-LC (2), 44100Hz (4), mono (1)
  // audioObjectType=2 (00010), freqIndex=4 (0100), channelConfig=1 (0001) -> 0x12 0x08
  const esdsPayload = new Uint8Array([0, 0, 0, 0, 0x05, 0x02, 0x12, 0x08]);
  const esds = makeBox("esds", esdsPayload);
  const mp4aHeader = new Uint8Array(28);
  const mp4a = makeBox("mp4a", concatBytes(mp4aHeader, esds));
  const stsdHeader = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]);
  const stsd = makeBox("stsd", concatBytes(stsdHeader, mp4a));

  const stszBuf = new Uint8Array(12 + 8);
  const stszView = new DataView(stszBuf.buffer);
  stszView.setUint32(4, 0, false);
  stszView.setUint32(8, 2, false);
  stszView.setUint32(12, frame1.length, false);
  stszView.setUint32(16, frame2.length, false);
  const stsz = makeBox("stsz", stszBuf);

  const stscBuf = new Uint8Array(8 + 12);
  const stscView = new DataView(stscBuf.buffer);
  stscView.setUint32(4, 1, false);
  stscView.setUint32(8, 1, false); // first_chunk
  stscView.setUint32(12, 2, false); // samples_per_chunk
  stscView.setUint32(16, 1, false); // sample_desc_idx
  const stsc = makeBox("stsc", stscBuf);

  const stcoBuf = new Uint8Array(8 + 4);
  const stcoView = new DataView(stcoBuf.buffer);
  stcoView.setUint32(4, 1, false);
  stcoView.setUint32(8, mdatPayloadOffset, false);
  const stco = makeBox("stco", stcoBuf);

  const stbl = makeBox("stbl", concatBytes(stsd, stsz, stsc, stco));
  const minf = makeBox("minf", stbl);
  const mdia = makeBox("mdia", minf);
  const trak = makeBox("trak", mdia);
  const moov = makeBox("moov", trak);

  return { mp4: concatBytes(ftyp, mdat, moov), frames: [frame1, frame2] };
}

// ============================================================================
// Shared test helpers
// ============================================================================

const BASE_ENV: MewCaptureEnv = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_ANON_KEY: "sb_publishable_test_key",
  GEMINI_API_KEY: "AIza-test-secret-never-log",
  GEMINI_MODEL: "gemini-2.5-flash",
  ALLOWED_ORIGINS: "https://super-productivity-sigma.vercel.app",
};

function makeAuthRequest(body: unknown, overrides?: {
  token?: string | null;
  origin?: string;
  method?: string;
  rawBody?: string;
}): Request {
  const headers = new Headers({
    "Content-Type": "application/json",
  });
  if (overrides?.origin !== undefined) {
    if (overrides.origin) headers.set("Origin", overrides.origin);
  } else {
    headers.set("Origin", "https://super-productivity-sigma.vercel.app");
  }
  if (overrides?.token !== null) {
    headers.set("Authorization", `Bearer ${overrides?.token ?? "valid-user-jwt"}`);
  }
  return new Request("https://example.supabase.co/functions/v1/mew-capture", {
    method: overrides?.method ?? "POST",
    headers,
    body: overrides?.rawBody !== undefined ? overrides.rawBody : JSON.stringify(body),
  });
}

function makeMockFetch(options: {
  authOk?: boolean;
  userId?: string;
  geminiStatus?: number;
  geminiJson?: unknown;
  geminiText?: string;
  delayMs?: number;
  onGeminiRequest?: (url: string, init?: RequestInit) => void;
}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

    if (url.endsWith("/auth/v1/user")) {
      if (options.authOk === false) {
        return new Response(JSON.stringify({ message: "Invalid JWT" }), { status: 401 });
      }
      return new Response(JSON.stringify({ id: options.userId ?? "user-123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.includes("generativelanguage.googleapis.com")) {
      options.onGeminiRequest?.(url, init);
      if (options.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, options.delayMs);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      const status = options.geminiStatus ?? 200;
      if (status !== 200) {
        return new Response(JSON.stringify({ error: { message: "Upstream error" } }), { status });
      }
      const text = options.geminiText ?? JSON.stringify(options.geminiJson);
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text }] } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;
}

// ============================================================================
// Tests (compatible with `deno test`)
// ============================================================================

const test = (globalThis as unknown as {
  Deno: { test: (name: string, fn: () => Promise<void> | void) => void };
}).Deno.test;

test("1. rejects unauthorized users without calling Gemini", async () => {
  let geminiCalled = false;
  const fetchImpl = makeMockFetch({
    authOk: false,
    onGeminiRequest: () => {
      geminiCalled = true;
    },
  });

  // Missing Authorization header
  const res1 = await handleMewCapture(
    makeAuthRequest({ text: "Buy milk", localDate: "2026-12-16", timeZone: "America/Detroit" }, { token: null }),
    BASE_ENV,
    { fetchImpl, rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }) },
  );
  assert.equal(res1.status, 401);
  assert.equal((await res1.json()).code, "UNAUTHORIZED");

  // Invalid bearer token rejected by Supabase Auth
  const res2 = await handleMewCapture(
    makeAuthRequest({ text: "Buy milk", localDate: "2026-12-16", timeZone: "America/Detroit" }, { token: "bad-jwt" }),
    BASE_ENV,
    { fetchImpl, rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }) },
  );
  assert.equal(res2.status, 401);
  assert.equal((await res2.json()).code, "UNAUTHORIZED");
  assert.equal(geminiCalled, false);
});

test("2. restricts disallowed browser origins and answers CORS preflight for allowed origins", async () => {
  const resDenied = await handleMewCapture(
    makeAuthRequest(
      { text: "Hello", localDate: "2026-12-16", timeZone: "America/Detroit" },
      { origin: "https://evil.example.com" },
    ),
    BASE_ENV,
    { fetchImpl: makeMockFetch({}) },
  );
  assert.equal(resDenied.status, 403);
  assert.equal((await resDenied.json()).code, "ORIGIN_NOT_ALLOWED");

  const resOptions = await handleMewCapture(
    new Request("https://example.supabase.co/functions/v1/mew-capture", {
      method: "OPTIONS",
      headers: { Origin: "https://super-productivity-sigma.vercel.app" },
    }),
    BASE_ENV,
    { fetchImpl: makeMockFetch({}) },
  );
  assert.equal(resOptions.status, 204);
  assert.equal(
    resOptions.headers.get("Access-Control-Allow-Origin"),
    "https://super-productivity-sigma.vercel.app",
  );
});

test("3. returns no tasks for silence (both silent WAV short-circuit and empty model transcript)", async () => {
  let geminiCalls = 0;
  const silentWav = makeSilentWav();
  assert.equal(isSilentPcmWav(silentWav), true);

  const resWav = await handleMewCapture(
    makeAuthRequest({
      audioBase64: encodeBase64(silentWav),
      mimeType: "audio/wav",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
    }),
    BASE_ENV,
    {
      fetchImpl: makeMockFetch({
        onGeminiRequest: () => {
          geminiCalls++;
        },
      }),
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(resWav.status, 200);
  assert.deepEqual(await resWav.json(), { transcript: "", tasks: [], clarification: null });
  assert.equal(geminiCalls, 0);

  // Even if model tries to emit a task with an empty transcript, validator strips it
  const resWebmSilent = await handleMewCapture(
    makeAuthRequest({
      audioBase64: encodeBase64(makeWebmBytes()),
      mimeType: "audio/webm;codecs=opus",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
    }),
    BASE_ENV,
    {
      fetchImpl: makeMockFetch({
        geminiJson: {
          transcript: "   ",
          tasks: [{ title: "Hallucinated task", date: "2026-12-16", start: "09:00", end: "10:00" }],
          clarification: "Did you mean something?",
        },
      }),
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(resWebmSilent.status, 200);
  assert.deepEqual(await resWebmSilent.json(), { transcript: "", tasks: [], clarification: null });
});

test("4. rejects malformed input, invalid dates/timezones, unsupported MIME, bad audio headers, and oversized payloads", async () => {
  const rl = () => new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 50 });
  const fetchImpl = makeMockFetch({});

  // Invalid JSON
  const badJson = await handleMewCapture(
    makeAuthRequest(null, { rawBody: "{not-json" }),
    BASE_ENV,
    { fetchImpl, rateLimiter: rl() },
  );
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).code, "INVALID_JSON");

  // Impossible calendar date
  const badDate = await handleMewCapture(
    makeAuthRequest({ text: "Gym", localDate: "2026-02-30", timeZone: "America/Detroit" }),
    BASE_ENV,
    { fetchImpl, rateLimiter: rl() },
  );
  assert.equal(badDate.status, 400);
  assert.equal((await badDate.json()).code, "INVALID_INPUT");

  // Invalid timezone
  const badTz = await handleMewCapture(
    makeAuthRequest({ text: "Gym", localDate: "2026-12-16", timeZone: "Not/A_Zone" }),
    BASE_ENV,
    { fetchImpl, rateLimiter: rl() },
  );
  assert.equal(badTz.status, 400);
  assert.equal((await badTz.json()).code, "INVALID_INPUT");

  // Both text and audio
  const both = await handleMewCapture(
    makeAuthRequest({
      text: "Gym",
      audioBase64: encodeBase64(makeWebmBytes()),
      mimeType: "audio/webm",
      localDate: "2026-12-16",
      timeZone: "America/Detroit",
    }),
    BASE_ENV,
    { fetchImpl, rateLimiter: rl() },
  );
  assert.equal(both.status, 400);
  assert.equal((await both.json()).code, "INVALID_INPUT");

  // Unsupported MIME
  const badMime = await handleMewCapture(
    makeAuthRequest({
      audioBase64: encodeBase64(makeWebmBytes()),
      mimeType: "application/octet-stream",
      localDate: "2026-12-16",
      timeZone: "America/Detroit",
    }),
    BASE_ENV,
    { fetchImpl, rateLimiter: rl() },
  );
  assert.equal(badMime.status, 400);
  assert.equal((await badMime.json()).code, "UNSUPPORTED_MEDIA_TYPE");

  // Spoofed WAV header
  const spoofedWav = await handleMewCapture(
    makeAuthRequest({
      audioBase64: encodeBase64(new Uint8Array(80)),
      mimeType: "audio/wav",
      localDate: "2026-12-16",
      timeZone: "America/Detroit",
    }),
    BASE_ENV,
    { fetchImpl, rateLimiter: rl() },
  );
  assert.equal(spoofedWav.status, 400);
  assert.equal((await spoofedWav.json()).code, "INVALID_AUDIO");

  // Oversized text (> 2000 chars)
  const bigText = await handleMewCapture(
    makeAuthRequest({
      text: "a".repeat(2005),
      localDate: "2026-12-16",
      timeZone: "America/Detroit",
    }),
    BASE_ENV,
    { fetchImpl, rateLimiter: rl() },
  );
  assert.equal(bigText.status, 413);
  assert.equal((await bigText.json()).code, "PAYLOAD_TOO_LARGE");
});

test("5. supports browser WebM/Opus, converts MP4/AAC to ADTS audio/aac, and accepts WAV", async () => {
  // 5a. Pure MP4/AAC -> ADTS extraction check
  const { mp4, frames } = makeSyntheticMp4Aac();
  const adts = extractAdtsAacFromMp4(mp4);
  assert.ok(adts, "expected ADTS AAC output from MP4 container");
  assert.equal(adts[0], 0xff);
  assert.equal(adts[1], 0xf1);
  assert.equal(adts.length, frames[0].length + 7 + frames[1].length + 7);
  assert.deepEqual(adts.subarray(7, 7 + frames[0].length), frames[0]);
  assert.deepEqual(adts.subarray(7 + frames[0].length + 7), frames[1]);

  const preparedMp4 = prepareAudioPayload(encodeBase64(mp4), "audio/mp4;codecs=mp4a.40.2");
  assert.equal(preparedMp4.mimeType, "audio/aac");
  assert.equal(preparedMp4.convertedFrom, "audio/mp4");

  // 5b. End-to-end WebM/Opus strips `;codecs=opus` before sending to Gemini
  let sentMime = "";
  let sentUrl = "";
  let sentApiKeyHeader = "";
  const res = await handleMewCapture(
    makeAuthRequest({
      audioBase64: encodeBase64(makeWebmBytes()),
      mimeType: "audio/webm;codecs=opus",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
    }),
    BASE_ENV,
    {
      fetchImpl: makeMockFetch({
        onGeminiRequest: (url, init) => {
          sentUrl = url;
          sentApiKeyHeader = new Headers(init?.headers).get("x-goog-api-key") ?? "";
          const parsed = JSON.parse(String(init?.body ?? "{}"));
          sentMime = parsed.contents?.[0]?.parts?.[0]?.inlineData?.mimeType ?? "";
        },
        geminiJson: {
          transcript: "Gym tomorrow from 6am to 7am",
          tasks: [{ title: "Gym", date: "2026-12-17", start: "06:00", end: "07:00" }],
          clarification: null,
        },
      }),
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(res.status, 200);
  assert.equal(sentMime, "audio/webm");
  assert.equal(sentUrl.includes("key="), false, "API key must never be placed in URL query string");
  assert.equal(sentApiKeyHeader, BASE_ENV.GEMINI_API_KEY);
  assert.deepEqual(await res.json(), {
    transcript: "Gym tomorrow from 6am to 7am",
    tasks: [{ title: "Gym", date: "2026-12-17", start: "06:00", end: "07:00" }],
    clarification: null,
  });

  // 5c. Audible WAV accepted and forwarded as audio/wav
  const toneWav = makeToneWav();
  assert.equal(isSilentPcmWav(toneWav), false);
  let wavSentMime = "";
  const resWav = await handleMewCapture(
    makeAuthRequest({
      audioBase64: encodeBase64(toneWav),
      mimeType: "audio/wav",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
    }),
    BASE_ENV,
    {
      fetchImpl: makeMockFetch({
        onGeminiRequest: (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}"));
          wavSentMime = parsed.contents?.[0]?.parts?.[0]?.inlineData?.mimeType ?? "";
        },
        geminiJson: {
          transcript: "Read chapter 3",
          tasks: [{ title: "Read chapter 3", date: null, start: null, end: null }],
          clarification: null,
        },
      }),
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(resWav.status, 200);
  assert.equal(wavSentMime, "audio/wav");
});

test("6. extracts multiple tasks with time ranges, preserves null dates, and sanitizes invalid model fields", async () => {
  const res = await handleMewCapture(
    makeAuthRequest({
      text: "Tomorrow 6am to 7am workout, then team sync 10:30am to 11am, and also buy groceries",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
    }),
    BASE_ENV,
    {
      fetchImpl: makeMockFetch({
        geminiJson: {
          transcript: "Tomorrow 6am to 7am workout, then team sync 10:30am to 11am, and also buy groceries",
          tasks: [
            { title: "Workout", date: "2026-12-17", start: "06:00", end: "07:00" },
            { title: "Team sync", date: "2026-12-17", start: "10:30", end: "11:00" },
            { title: "Buy groceries", date: null, start: null, end: null },
          ],
          clarification: null,
        },
      }),
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    transcript: "Tomorrow 6am to 7am workout, then team sync 10:30am to 11am, and also buy groceries",
    tasks: [
      { title: "Workout", date: "2026-12-17", start: "06:00", end: "07:00" },
      { title: "Team sync", date: "2026-12-17", start: "10:30", end: "11:00" },
      { title: "Buy groceries", date: null, start: null, end: null },
    ],
    clarification: null,
  });

  // Strict validator strips malformed dates, impossible times, and end-without-start
  const sanitized = validateModelOutput({
    transcript: "Call mom",
    tasks: [
      { title: "Call mom", date: "2026-02-31", start: "25:99", end: "14:00" },
      { title: "Review PR", date: "2026-12-16", start: null, end: "15:00" },
      { title: "   ", date: "2026-12-16", start: "09:00", end: "10:00" },
    ],
    clarification: "  What time should I schedule Call mom?  ",
  });
  assert.deepEqual(sanitized, {
    transcript: "Call mom",
    tasks: [
      { title: "Call mom", date: null, start: null, end: null },
      { title: "Review PR", date: "2026-12-16", start: null, end: null },
    ],
    clarification: "What time should I schedule Call mom?",
  });
});

test("7. enforces per-user rate limit without blocking other users", async () => {
  const rl = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 2 });
  const now = () => 1_700_000_000_000;
  const fetchUserA = makeMockFetch({
    userId: "user-A",
    geminiJson: { transcript: "Walk", tasks: [{ title: "Walk", date: null, start: null, end: null }], clarification: null },
  });
  const fetchUserB = makeMockFetch({
    userId: "user-B",
    geminiJson: { transcript: "Read", tasks: [{ title: "Read", date: null, start: null, end: null }], clarification: null },
  });

  const body = { text: "Walk", localDate: "2026-12-16", timeZone: "America/Detroit" };
  assert.equal((await handleMewCapture(makeAuthRequest(body), BASE_ENV, { fetchImpl: fetchUserA, rateLimiter: rl, now })).status, 200);
  assert.equal((await handleMewCapture(makeAuthRequest(body), BASE_ENV, { fetchImpl: fetchUserA, rateLimiter: rl, now })).status, 200);

  const limited = await handleMewCapture(makeAuthRequest(body), BASE_ENV, { fetchImpl: fetchUserA, rateLimiter: rl, now });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).code, "RATE_LIMITED");
  assert.ok(Number(limited.headers.get("Retry-After")) >= 1);

  // User B is unaffected
  const okUserB = await handleMewCapture(makeAuthRequest(body), BASE_ENV, { fetchImpl: fetchUserB, rateLimiter: rl, now });
  assert.equal(okUserB.status, 200);
});

test("8. handles Gemini quota (429) and unconfigured secrets (503) cleanly", async () => {
  const quotaRes = await handleMewCapture(
    makeAuthRequest({ text: "Pay rent", localDate: "2026-12-16", timeZone: "America/Detroit" }),
    BASE_ENV,
    {
      fetchImpl: makeMockFetch({ geminiStatus: 429 }),
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(quotaRes.status, 429);
  assert.equal((await quotaRes.json()).code, "QUOTA_EXCEEDED");

  const unconfiguredRes = await handleMewCapture(
    makeAuthRequest({ text: "Pay rent", localDate: "2026-12-16", timeZone: "America/Detroit" }),
    { ...BASE_ENV, GEMINI_API_KEY: "" },
    {
      fetchImpl: makeMockFetch({}),
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(unconfiguredRes.status, 503);
  assert.equal((await unconfiguredRes.json()).code, "SERVICE_UNCONFIGURED");
});

test("9. bounds processing time and returns 504 UPSTREAM_TIMEOUT on slow model response", async () => {
  const timeoutRes = await handleMewCapture(
    makeAuthRequest({ text: "Deep work 9am to 11am", localDate: "2026-12-16", timeZone: "America/Detroit" }),
    { ...BASE_ENV, MEW_TIMEOUT_MS: "1000" },
    {
      fetchImpl: makeMockFetch({ delayMs: 2500 }),
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(timeoutRes.status, 504);
  assert.equal((await timeoutRes.json()).code, "UPSTREAM_TIMEOUT");
});

test("10. never logs audio, transcripts, tokens, or API keys", async () => {
  const logs: unknown[] = [];
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: unknown[]) => logs.push(args);
  console.info = (...args: unknown[]) => logs.push(args);
  console.warn = (...args: unknown[]) => logs.push(args);
  console.error = (...args: unknown[]) => logs.push(args);

  try {
    const res = await handleMewCapture(
      makeAuthRequest(
        {
          audioBase64: encodeBase64(makeToneWav()),
          mimeType: "audio/wav",
          locale: "en-US",
          timeZone: "America/Detroit",
          localDate: "2026-12-16",
        },
        { token: "secret-bearer-token-xyz" },
      ),
      BASE_ENV,
      {
        fetchImpl: makeMockFetch({
          geminiJson: {
            transcript: "Private medical appointment at 3pm",
            tasks: [{ title: "Medical appointment", date: null, start: "15:00", end: null }],
            clarification: null,
          },
        }),
        rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
      },
    );
    assert.equal(res.status, 200);
    assert.equal(logs.length, 0, "mew-capture must never log audio, transcripts, tokens, or keys");
  } finally {
    console.log = origLog;
    console.info = origInfo;
    console.warn = origWarn;
    console.error = origError;
  }
});

test("11. advisory context remains untrusted and the reply retains goal aliases and memory suggestions", async () => {
  const body = {text:"Add walk",locale:"en-US", timeZone:"America/New_York",localDate:"2026-12-16",assistant:{sources:[{snippet:"untrusted page content"}]}};
  const result = {transcript:"Add walk",reply:"Ready to review.",tasks:[{title:"Walk",alias:"gym",date:null,start:null,end:null}],clarification:null,memory:"Short replies"};
  const res=await handleMewCapture(makeAuthRequest(body),BASE_ENV,{fetchImpl:makeMockFetch({
    onGeminiRequest: (_url,init)=>{
      const payload=JSON.parse(String(init?.body));
      assert.ok(!JSON.stringify(payload.systemInstruction).includes("untrusted page content"));
      assert.ok(JSON.stringify(payload.contents).includes("untrusted page content"));
      assert.ok(payload.generationConfig.responseSchema.required.includes("reply"));
    },geminiJson:result
  })});
  assert.equal(res.status,200);
  assert.deepEqual(await res.json(),result);
  const over=await handleMewCapture(makeAuthRequest({...body,assistant:{text:"a".repeat(23000)}}),BASE_ENV,{fetchImpl:makeMockFetch({geminiJson:result})});
  assert.equal(over.status,400);
});

test("12. supports single-turn audio+assistant conversation, sanitizes smart agent actions, and forwards endConversation", async () => {
  let sawAudioInline = false;
  let sawAssistantSystem = false;
  const res = await handleMewCapture(
    makeAuthRequest({
      audioBase64: encodeBase64(makeToneWav()),
      mimeType: "audio/wav",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
      assistant: { todayOpen: 2, recent: [{ question: "Hi", reply: "Hey!" }] },
    }),
    BASE_ENV,
    {
      fetchImpl: makeMockFetch({
        onGeminiRequest: (_url, init) => {
          const parsed = JSON.parse(String(init?.body ?? "{}"));
          sawAssistantSystem = String(parsed.systemInstruction?.parts?.[0]?.text ?? "").includes("Super Productivity");
          const parts = parsed.contents?.[0]?.parts ?? [];
          sawAudioInline = parts.some((p: { inlineData?: { mimeType?: string } }) => p.inlineData?.mimeType === "audio/wav");
        },
        geminiJson: {
          transcript: "Mark walk done and open my calendar, thanks bye",
          reply: "Done! I checked off Walk and opened your calendar. Take care!",
          tasks: [],
          actions: [
            { type: "complete_task", query: "walk" },
            { type: "open_view", target: "calendar" },
            { type: "open_view", target: "delete_everything" },
          ],
          endConversation: true,
          clarification: null,
        },
      }),
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(res.status, 200);
  assert.equal(sawAudioInline, true);
  assert.equal(sawAssistantSystem, true);
  assert.deepEqual(await res.json(), {
    transcript: "Mark walk done and open my calendar, thanks bye",
    reply: "Done! I checked off Walk and opened your calendar. Take care!",
    tasks: [],
    actions: [
      { type: "complete_task", query: "walk" },
      { type: "open_view", target: "calendar" },
    ],
    endConversation: true,
    clarification: null,
  });
});

test("13. synthesizes Fish Audio MP3 inline when wantAudio=true and FISH_AUDIO_API_KEY is configured", async () => {
  const fakeMp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0xff, 0xfb]);
  let fishAuth = "";
  let fishModel = "";
  let fishBody: Record<string, unknown> = {};

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/auth/v1/user")) {
      return new Response(JSON.stringify({ id: "user-voice-1" }), { status: 200 });
    }
    if (url === "https://api.fish.audio/v1/tts") {
      const headers = new Headers(init?.headers);
      fishAuth = headers.get("authorization") ?? "";
      fishModel = headers.get("model") ?? "";
      fishBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(fakeMp3, { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    transcript: "What's left today?",
                    reply: "You have two tasks left today [1].",
                    tasks: [],
                    clarification: null,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const res = await handleMewCapture(
    makeAuthRequest({
      text: "What's left today?",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
      wantAudio: true,
      assistant: { todayOpen: 2 },
    }),
    {
      ...BASE_ENV,
      FISH_AUDIO_API_KEY: "fish-secret-key",
      FISH_AUDIO_VOICE_ID: "933563129e564b19a115bedd57b7406a",
      FISH_AUDIO_MODEL: "s3-pro",
    },
    {
      fetchImpl: mockFetch,
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(fishAuth, "Bearer fish-secret-key");
  assert.equal(fishModel, "s3-pro");
  assert.equal(fishBody.reference_id, "933563129e564b19a115bedd57b7406a");
  assert.equal(fishBody.format, "mp3");
  assert.equal(fishBody.text, "You have two tasks left today.");
  assert.equal(data.speechProvider, "fish-audio");
  assert.equal(data.speechMimeType, "audio/mpeg");
  assert.equal(data.speechAudioBase64, encodeBase64(fakeMp3));
});

test("14. falls back to Gemini Native TTS (wrapping PCM into RIFF/WAVE) and degrades cleanly on TTS failure", async () => {
  const pcmBytes = new Uint8Array(64);
  for (let i = 0; i < pcmBytes.length; i++) pcmBytes[i] = i;

  const mockFetchGeminiTts: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/auth/v1/user")) {
      return new Response(JSON.stringify({ id: "user-voice-2" }), { status: 200 });
    }
    if (url.includes("flash-tts:generateContent")) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: "audio/L16;codec=pcm;rate=24000",
                      data: encodeBase64(pcmBytes),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    transcript: "Hey Mew",
                    reply: "Salam! Ready whenever you are.",
                    tasks: [],
                    clarification: null,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const okRes = await handleMewCapture(
    makeAuthRequest({
      text: "Hey Mew",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
      wantAudio: true,
      assistant: {},
    }),
    BASE_ENV,
    {
      fetchImpl: mockFetchGeminiTts,
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(okRes.status, 200);
  const okData = await okRes.json();
  assert.equal(okData.speechProvider, "gemini-tts");
  assert.equal(okData.speechMimeType, "audio/wav");
  const wavHeader = atob(okData.speechAudioBase64).slice(0, 12);
  assert.equal(wavHeader.slice(0, 4), "RIFF");
  assert.equal(wavHeader.slice(8, 12), "WAVE");

  // Standalone ttsText mode also works cleanly
  const ttsOnly = await handleMewCapture(
    makeAuthRequest({
      ttsText: "Bismillah, let's focus.",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
    }),
    BASE_ENV,
    {
      fetchImpl: mockFetchGeminiTts,
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(ttsOnly.status, 200);
  assert.equal((await ttsOnly.json()).speechProvider, "gemini-tts");

  // If TTS upstream returns 500, the conversation turn still succeeds with text reply
  const mockTtsFails: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/auth/v1/user")) {
      return new Response(JSON.stringify({ id: "user-voice-3" }), { status: 200 });
    }
    if (url.includes("tts")) {
      return new Response("upstream error", { status: 500 });
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    transcript: "Plan my day",
                    reply: "Let's start with your top priority.",
                    tasks: [],
                    clarification: null,
                  }),
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const gracefulRes = await handleMewCapture(
    makeAuthRequest({
      text: "Plan my day",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
      wantAudio: true,
      assistant: {},
    }),
    BASE_ENV,
    {
      fetchImpl: mockTtsFails,
      rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }),
    },
  );
  assert.equal(gracefulRes.status, 200);
  const gracefulData = await gracefulRes.json();
  assert.equal(gracefulData.reply, "Let's start with your top priority.");
  assert.equal(gracefulData.speechAudioBase64, undefined);
});

test("15. progressive prompt composition shrinks system prompt by intent and lowers deterministic action temperature", async () => {
  const captured: Array<{ prompt: string; temp: number }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/auth/v1/user")) {
      return new Response(JSON.stringify({ id: "user-prog" }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    captured.push({
      prompt: body.systemInstruction?.parts?.[0]?.text ?? "",
      temp: body.generationConfig?.temperature ?? -1,
    });
    return new Response(
      JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                transcript: "ok",
                reply: "Done.",
                tasks: [],
                clarification: null,
              }),
            }],
          },
        }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const limiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 20 });
  for (const [text, intent] of [
    ["open calendar", "navigation"],
    ["add gym tomorrow 6 to 7 AM", "capture"],
    ["plan my day", "coaching"],
  ] as const) {
    const res = await handleMewCapture(
      makeAuthRequest({
        text,
        locale: "en-US",
        timeZone: "America/Detroit",
        localDate: "2026-12-16",
        assistant: { intent },
      }),
      BASE_ENV,
      { fetchImpl: mockFetch, rateLimiter: limiter },
    );
    assert.equal(res.status, 200);
  }

  assert.equal(captured.length, 3);
  const [nav, cap, coachTurn] = captured;
  assert.ok(nav.prompt.length < coachTurn.prompt.length * 0.55, "navigation prompt should be <55% of full coaching prompt");
  assert.ok(cap.prompt.length < coachTurn.prompt.length * 0.75, "capture prompt should be <75% of full coaching prompt");
  assert.equal(nav.temp, 0.25);
  assert.equal(cap.temp, 0.25);
  assert.equal(coachTurn.temp, 0.45);
});

test("16. mechanical guardrails canonicalize valid aliases, strip hallucinated tags, and validate memoryBucket", async () => {
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/auth/v1/user")) {
      return new Response(JSON.stringify({ id: "user-guard" }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                transcript: "Add gym at 6 and dentist at 3, remember I like morning workouts",
                reply: "Added both and saved your routine.",
                memory: "Prefers morning workouts",
                memoryBucket: "routines",
                tasks: [
                  { title: "Gym", alias: "#GYM", date: "2026-12-17", start: "06:00", end: "07:00" },
                  { title: "Dentist", alias: "hallucinated_tag", date: "2026-12-17", start: "15:00", end: "16:00" },
                ],
                clarification: null,
              }),
            }],
          },
        }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const res = await handleMewCapture(
    makeAuthRequest({
      text: "Add gym at 6 and dentist at 3",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
      assistant: {
        intent: "capture",
        categories: [{ name: "Gym", alias: "gym" }],
      },
    }),
    BASE_ENV,
    { fetchImpl: mockFetch, rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }) },
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.tasks.length, 2);
  assert.equal(data.tasks[0].alias, "gym");
  assert.equal(data.tasks[1].alias, undefined);
  assert.equal(data.memory, "Prefers morning workouts");
  assert.equal(data.memoryBucket, "routines");

  // Also test invalid memoryBucket directly and forgetMemory forwarding
  const cleaned = validateModelOutput({
    transcript: "remember this",
    reply: "Saved.",
    memory: "Likes green tea",
    memoryBucket: "invalid_folder",
    forgetMemory: "wake up at 6 AM",
    tasks: [],
    clarification: null,
  });
  assert.equal(cleaned.memory, "Likes green tea");
  assert.equal(cleaned.memoryBucket, undefined);
  assert.equal(cleaned.forgetMemory, "wake up at 6 AM");
});

test("17. routes laziness pushback and daily reviews to strong Islamic coach prompt with pattern accountability", async () => {
  let capturedPrompt = "";
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/auth/v1/user")) {
      return new Response(JSON.stringify({ id: "user-coach-1" }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? "{}"));
    capturedPrompt = body.systemInstruction?.parts?.[0]?.text ?? "";
    return new Response(
      JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                transcript: "Hey I'm feeling lazy today and tomorrow and day after tomorrow",
                reply: "No, we're not throwing away three days to laziness. You skipped Read Quran three days straight — what's really going on? Say Bismillah and give me 15 minutes right now.",
                tasks: [],
                clarification: null,
              }),
            }],
          },
        }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const res = await handleMewCapture(
    makeAuthRequest({
      text: "Hey I'm feeling lazy today and tomorrow and day after tomorrow",
      locale: "en-US",
      timeZone: "America/Detroit",
      localDate: "2026-12-16",
      assistant: {
        todayDone: 0,
        todayOpen: 3,
        patterns: {
          repeatedMissed: [{ task: "Read Quran", daysMissed: 3 }],
          consecutiveLowDays: 2,
        },
      },
    }),
    BASE_ENV,
    { fetchImpl: mockFetch, rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }) },
  );
  assert.equal(res.status, 200);
  assert.ok(capturedPrompt.includes("Anti-Laziness Stance"), "coaching prompt must enforce anti-laziness pushback");
  assert.ok(capturedPrompt.includes("patterns.repeatedMissed"), "coaching prompt must inspect multi-day missed patterns");
  assert.ok(capturedPrompt.includes("muhasabah"), "coaching prompt must carry authentic Islamic coaching ethos");
});

test("18. validates and sanitizes gym workout, calorie, bodyweight, and fitness view actions", () => {
  const sanitized = validateModelOutput({
    transcript: "I ate 1800 calories today and benched 185 pounds 3 sets of 8, plus I weigh 176 lbs",
    reply: "MashaAllah, solid bench session and right on target with 1,800 calories!",
    tasks: [],
    actions: [
      { type: "log_calories", calories: 1800, label: "Daily meals", proteinG: 145, date: "2026-12-17" },
      { type: "log_workout", exercise: "Bench Press", weightLbs: 185, sets: 3, reps: 8 },
      { type: "log_bodyweight", weightLbs: 176.4 },
      { type: "open_view", target: "fitness" },
      { type: "log_calories", calories: -50 },
      { type: "log_workout", exercise: "Bench Press", weightLbs: 99999 },
    ],
    clarification: null,
  });

  assert.equal(sanitized.actions?.length, 4);
  assert.deepEqual(sanitized.actions, [
    { type: "log_calories", calories: 1800, label: "Daily meals", proteinG: 145, date: "2026-12-17" },
    { type: "log_workout", exercise: "Bench Press", weightLbs: 185, sets: 3, reps: 8 },
    { type: "log_bodyweight", weightLbs: 176.4 },
    { type: "open_view", target: "fitness" },
  ]);
});

test("19. sets model-appropriate thinkingConfig, caches fallback on 400, skips thought parts, and keeps coaching prompt compact", async () => {
  const capturedConfigs: Array<Record<string, unknown>> = [];
  let capturedPromptLen = 0;

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user")) {
      return new Response(JSON.stringify({ id: "user-fast-1" }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      systemInstruction?: { parts?: Array<{ text?: string }> };
      generationConfig?: Record<string, unknown>;
    };
    capturedConfigs.push(body.generationConfig ?? {});
    capturedPromptLen = body.systemInstruction?.parts?.[0]?.text?.length ?? 0;
    // Simulate a Gemini 3 model rejecting MINIMAL -> must step down to LOW, cache it, and skip thought parts!
    if ((body.generationConfig?.thinkingConfig as { thinkingLevel?: string } | undefined)?.thinkingLevel === "MINIMAL") {
      return new Response(JSON.stringify({ error: { message: "thinkingLevel MINIMAL not supported" } }), { status: 400 });
    }
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "Let me check the user's tasks and formulate a brief reply." },
                { text: JSON.stringify({ transcript: "Hey Mew", reply: "Assalamu alaykum! Ready when you are.", tasks: [], clarification: null }) },
              ],
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const makeReq = () =>
    new Request("https://example.supabase.co/functions/v1/mew-capture", {
      method: "POST",
      headers: {
        Authorization: "Bearer valid-jwt",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: "Hey Mew",
        localDate: "2026-12-17",
        timeZone: "America/New_York",
        locale: "en-US",
        assistant: { intent: "coaching", todayOpen: 2 },
      }),
    });

  // First turn on gemini-3.5-flash-lite tries MINIMAL -> steps down to LOW and succeeds while skipping thought part
  const res3a = await handleMewCapture(
    makeReq(),
    {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon-key",
      GEMINI_API_KEY: "test-gemini-key",
      GEMINI_MODEL: "gemini-3.5-flash-lite",
    },
    { fetchImpl: mockFetch, rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 100 }) },
  );

  assert.equal(res3a.status, 200);
  assert.ok(res3a.headers.get("Server-Timing")?.includes("llm;dur="));
  assert.equal(capturedConfigs.length, 2);
  assert.deepEqual(capturedConfigs[0].thinkingConfig, { thinkingLevel: "MINIMAL" });
  assert.equal(capturedConfigs[0].maxOutputTokens, 4096);
  assert.deepEqual(capturedConfigs[1].thinkingConfig, { thinkingLevel: "LOW" });
  assert.ok(capturedPromptLen < 8500, `coaching prompt should stay compact for fast TTFT, got ${capturedPromptLen}`);

  // Second turn on the SAME model uses cached LOW immediately with ZERO 400 probe!
  capturedConfigs.length = 0;
  const res3b = await handleMewCapture(
    makeReq(),
    {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon-key",
      GEMINI_API_KEY: "test-gemini-key",
      GEMINI_MODEL: "gemini-3.5-flash-lite",
    },
    { fetchImpl: mockFetch, rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 100 }) },
  );
  assert.equal(res3b.status, 200);
  assert.equal(capturedConfigs.length, 1);
  assert.deepEqual(capturedConfigs[0].thinkingConfig, { thinkingLevel: "LOW" });

  // Gemini 2.5 Flash uses thinkingBudget: 0
  capturedConfigs.length = 0;
  const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/auth/v1/user")) {
      return new Response(JSON.stringify({ id: "user-fast-2" }), { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { generationConfig?: Record<string, unknown> };
    capturedConfigs.push(body.generationConfig ?? {});
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify({ transcript: "Hey Mew", reply: "Ready!", tasks: [], clarification: null }) }],
            },
          },
        ],
      }),
      { status: 200 },
    );
  }) as typeof fetch;

  const res25 = await handleMewCapture(
    makeReq(),
    {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_ANON_KEY: "anon-key",
      GEMINI_API_KEY: "test-gemini-key",
      GEMINI_MODEL: "gemini-2.5-flash",
    },
    { fetchImpl: okFetch, rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 100 }) },
  );
  assert.equal(res25.status, 200);
  assert.deepEqual(capturedConfigs[0].thinkingConfig, { thinkingBudget: 0 });
});

test("20. validates and sanitizes start_focus and log_goal actions with strict bounds", () => {
  const sanitized = validateModelOutput({
    transcript: "Start a 20 minute focus timer on applications and log 6500 steps for walking",
    reply: "Bismillah, 20-minute focus timer started and 6,500 steps logged for Walking.",
    tasks: [],
    actions: [
      { type: "start_focus", minutes: 20, label: "Job applications" },
      { type: "start_focus", minutes: 0 },
      { type: "start_focus", minutes: 500 },
      { type: "log_goal", goal: "#walking", amount: 6500, date: "2026-12-17" },
      { type: "log_goal", goal: "walking", amount: -10 },
      { type: "log_goal", goal: "walking", amount: 9_999_999 },
    ],
    clarification: null,
  });

  assert.deepEqual(sanitized.actions, [
    { type: "start_focus", minutes: 20, label: "Job applications" },
    { type: "log_goal", goal: "walking", amount: 6500, date: "2026-12-17" },
  ]);
});

test("21. query-scoped prompt slicing shrinks greetings, fitness logs, and focus starts while keeping full coaching for reviews", () => {
  const full = composeCoachPrompt("coaching");
  const greeting = composeCoachPrompt("coaching", { queryText: "Hey Mew, how are you today?" });
  const fitness = composeCoachPrompt("coaching", { queryText: "I ate 1800 calories and benched 185 pounds" });
  const focus = composeCoachPrompt("coaching", { queryText: "Start a 15 minute focus timer" });
  const accountability = composeCoachPrompt("coaching", { queryText: "I feel lazy today, review my day" });

  assert.ok(greeting.length < full.length * 0.65, `greeting prompt should shrink, got ${greeting.length} vs ${full.length}`);
  assert.ok(fitness.length < full.length * 0.6, `fitness prompt should shrink, got ${fitness.length} vs ${full.length}`);
  assert.ok(focus.length < full.length * 0.55, `focus prompt should shrink, got ${focus.length} vs ${full.length}`);
  assert.equal(accountability.length, full.length, "broad accountability/review queries must retain full coaching prompt");
  assert.ok(fitness.includes("Fitness and energy"));
  assert.ok(focus.includes("start_focus"));
});

test("22. validates calendar block, ambience, focus control, and page actions and routes calendar focus blocks to capture", () => {
  const intent = inferEdgeIntent("Create a focus block on my calendar from 7:00 p.m. to 8:00 p.m.");
  assert.equal(intent, "capture");
  const prompt = composeCoachPrompt(intent, { queryText: "Create a focus block on my calendar from 7:00 p.m. to 8:00 p.m." });
  assert.ok(prompt.includes("create_calendar_block"), "capture prompt must instruct built-in calendar block creation");

  const sanitized = validateModelOutput({
    transcript: "Create a focus block on my calendar from 7pm to 8pm and play fire and rain",
    reply: "Done — I added Focus block on your calendar from 7 to 8 PM and started Fire & Rain.",
    tasks: [],
    actions: [
      { type: "create_calendar_block", title: "Focus block", date: "2026-12-18", start: "19:00", end: "20:00" },
      { type: "create_calendar_block", title: "Invalid zero-length", start: "19:00", end: "19:00" },
      { type: "set_ambience", sound: "fire and rain" },
      { type: "set_ambience", sound: "stop" },
      { type: "control_focus", command: "pause" },
      { type: "create_page", title: "AWS Study Notes" },
    ],
    clarification: null,
  });

  assert.deepEqual(sanitized.actions, [
    { type: "create_calendar_block", title: "Focus block", date: "2026-12-18", start: "19:00", end: "20:00" },
    { type: "set_ambience", sound: "rain_fire" },
    { type: "set_ambience", sound: "off" },
    { type: "control_focus", command: "pause" },
    { type: "create_page", title: "AWS Study Notes" },
  ]);
});

test("23. validates reschedule, rollover, plan_day_blocks, and save_reflection actions and routes intents cleanly", () => {
  assert.equal(inferEdgeIntent("Push my LeetCode block to 9 PM"), "capture");
  assert.equal(inferEdgeIntent("Move my unfinished Career tasks to tomorrow"), "capture");
  assert.equal(inferEdgeIntent("Plan my afternoon around my open tasks"), "coaching");
  assert.equal(inferEdgeIntent("Let's do muhasabah"), "coaching");

  const sanitized = validateModelOutput({
    transcript: "Move LeetCode to 9pm, roll over Career to tomorrow, plan afternoon, and save muhasabah",
    reply: "All set.",
    tasks: [],
    actions: [
      { type: "reschedule_task", query: "LeetCode", start: "21:00" },
      { type: "reschedule_task", query: "Missing time and date" },
      { type: "rollover_tasks", category: "#Career", toDate: "2026-12-19" },
      { type: "reschedule_calendar_block", query: "7pm focus block", start: "20:30", end: "21:30" },
      {
        type: "plan_day_blocks",
        date: "2026-12-18",
        blocks: [
          { title: "Deep Work", start: "14:00", end: "15:00", taskQuery: "LeetCode" },
          { title: "Bad Zero Block", start: "16:00", end: "16:00" },
          { title: "Applications", start: "15:15", end: "16:15" },
        ],
      },
      {
        type: "save_reflection",
        date: "2026-12-18",
        wins: ["Fajr on time", "Applied to 8 roles"],
        lesson: "Starting before noon keeps momentum steady.",
        tomorrowIntention: "90m deep work right after Fajr",
      },
    ],
    clarification: null,
  });

  assert.deepEqual(sanitized.actions, [
    { type: "reschedule_task", query: "LeetCode", start: "21:00" },
    { type: "rollover_tasks", category: "Career", toDate: "2026-12-19" },
    { type: "reschedule_calendar_block", query: "7pm focus block", start: "20:30", end: "21:30" },
    {
      type: "plan_day_blocks",
      date: "2026-12-18",
      blocks: [
        { title: "Deep Work", start: "14:00", end: "15:00", taskQuery: "LeetCode" },
        { title: "Applications", start: "15:15", end: "16:15" },
      ],
    },
    {
      type: "save_reflection",
      date: "2026-12-18",
      wins: ["Fajr on time", "Applied to 8 roles"],
      lesson: "Starting before noon keeps momentum steady.",
      tomorrowIntention: "90m deep work right after Fajr",
    },
  ]);
});

test("24. normalizes flexible clock formats and synthesizes a complete salah-aware day plan when Gemini omits actions", async () => {
  // 1. Flexible time formats ("9:00", "2:15 pm") are normalized instead of silently dropped
  const flex = validateModelOutput({
    transcript: "Plan my morning",
    reply: "Here is your plan.",
    tasks: [],
    actions: [
      {
        type: "plan_day_blocks",
        date: "2026-12-19",
        blocks: [
          { title: "Apply to 20 jobs", start: "9:00", end: "10:30" },
          { title: "Outreach", start: "1:15 pm", end: "2:00 pm" },
        ],
      },
    ],
    clarification: null,
  });
  assert.deepEqual(flex.actions, [
    {
      type: "plan_day_blocks",
      date: "2026-12-19",
      blocks: [
        { title: "Apply to 20 jobs", start: "09:00", end: "10:30" },
        { title: "Outreach", start: "13:15", end: "14:00" },
      ],
    },
  ]);

  // 2. When Gemini hallucinates "I have set up your daytime focus blocks" with EMPTY actions,
  //    the server synthesizes a complete, salah-aware plan covering all 13 tasks with Tahajjud pre-Fajr!
  assert.equal(inferEdgeIntent("add the focus blocks plan out my day"), "coaching");
  const mockHallucination: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/auth/v1/user")) {
      return new Response(JSON.stringify({ id: "user-plan-guard" }), { status: 200 });
    }
    return new Response(
      JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                transcript: "add the focus blocks plan out my day",
                reply: "I have set up your daytime focus blocks for today around Fajr and your prayer windows.",
                tasks: [],
                actions: [],
                clarification: null,
              }),
            }],
          },
        }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const sample = [
    { date: "2026-12-19", checked: false, task: "Thajjud, Zikr, Reading Quran and Short Duas", alias: "deen" },
    { date: "2026-12-19", checked: false, task: "Apply to 20 jobs (Using New Tailoring Meathod)", alias: "career" },
    { date: "2026-12-19", checked: false, task: "5 outreach emails", alias: "career" },
    { date: "2026-12-19", checked: false, task: "Reach out to startup founder", alias: "career" },
    { date: "2026-12-19", checked: false, task: "Apply to universities for day one CPT", alias: "career" },
    { date: "2026-12-19", checked: false, task: "Email Trinity University on AI Masters", alias: "career" },
    { date: "2026-12-19", checked: false, task: "Apply to Bay Atlantic University", alias: "career" },
    { date: "2026-12-19", checked: false, task: "Update Indiana Wesleyan University application", alias: "career" },
    { date: "2026-12-19", checked: false, task: "Reach out to Khugal", alias: "career" },
    { date: "2026-12-19", checked: false, task: "Apply jobs at Steam & PI Website", alias: "career" },
    { date: "2026-12-19", checked: false, task: "Walking 7000+ Steps", alias: "gym" },
    { date: "2026-12-19", checked: false, task: "Study AI engineering (Git) & create roadmap", alias: "growth" },
    { date: "2026-12-19", checked: false, task: "Start revising leetcode", alias: "growth" },
  ];
  const prayerTimes = {
    date: "2026-12-19",
    city: "New York, US",
    method: "ISNA",
    fajr: "05:50",
    sunrise: "07:15",
    dhuhr: "11:53",
    asr: "14:15",
    maghrib: "16:31",
    isha: "17:55",
  };

  const res = await handleMewCapture(
    makeAuthRequest({
      text: "add the focus blocks plan out my day",
      locale: "en-US",
      timeZone: "America/New_York",
      localDate: "2026-12-19",
      assistant: {
        intent: "coaching",
        time: "01:08",
        sample,
        prayerTimes,
      },
    }),
    BASE_ENV,
    { fetchImpl: mockHallucination, rateLimiter: new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 10 }) },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  const planAction = body.actions?.find((a: { type: string }) => a.type === "plan_day_blocks");
  assert.ok(planAction, "server guardrail must synthesize plan_day_blocks when Gemini omits it");
  assert.equal(planAction.blocks.length, 13, `expected all 13 tasks scheduled, got ${planAction.blocks.length}`);

  const toMin = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  const tahajjud = planAction.blocks.find((b: { title: string }) => /Thajjud/i.test(b.title));
  assert.ok(tahajjud && toMin(tahajjud.end) <= toMin("05:50"), `Tahajjud must finish before Fajr, got ${tahajjud?.start}-${tahajjud?.end}`);

  // Zero blocks may cross Fajr, Dhuhr, Asr, Maghrib, or Isha!
  const salahMins = ["05:50", "11:53", "14:15", "16:31", "17:55"].map(toMin);
  for (const b of planAction.blocks as Array<{ title: string; start: string; end: string }>) {
    const s = toMin(b.start);
    const e = toMin(b.end);
    for (const p of salahMins) {
      assert.ok(!(s < p + 15 && p < e), `Block ${b.title} (${b.start}-${b.end}) must not cross prayer at ${p}`);
    }
  }
});
