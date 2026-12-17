# Phase 11A — `mew-capture` Voice Backend Setup & Contract

Authenticated Supabase Edge Function that turns short voice clips (or fallback text) into a faithful transcript and draft tasks/time blocks for **user review** before anything is added to Super Productivity.

> The function and private memory table were deployed on December 16, 2026. Both secret names were present. Test an authenticated request to verify provider access.

---

## 1. Verified Gemini Model & Audio Support (`ai.google.dev`)

- **Recommended stable audio-capable models** (configured via `GEMINI_MODEL` secret so you can switch models without redeploying):
  - `gemini-3.5-flash-lite` (default) — Google's official replacement for deprecated `gemini-2.5-flash`; low-latency multimodal audio understanding and structured JSON output ($0.30 / 1M input including audio, $2.50 / 1M output; free tier available).
  - `gemini-3.8-flash` — heavier flagship Flash option if you ever want higher reasoning capacity.
- **Audio MIME types supported by `mew-capture`** (all verified against Gemini API inline audio docs, <20 MB total request limit; capped at **2.5 MiB decoded audio** here):
  - Browser WebM/Opus (`audio/webm`, `audio/webm;codecs=opus`) → codec parameters stripped, forwarded as `audio/webm`.
  - Browser MP4/AAC (`audio/mp4`, `audio/mp4;codecs=mp4a.40.2`, `audio/m4a`, `audio/x-m4a`) → converted in-memory to raw ADTS `audio/aac` when an `mp4a/esds` track is present, otherwise forwarded as `audio/m4a`.
  - Raw AAC (`audio/aac`, `audio/x-aac`) → forwarded as `audio/aac`.
  - OGG/Opus (`audio/ogg`, `audio/ogg;codecs=opus`) → forwarded as `audio/ogg`.
  - WAV (`audio/wav`, `audio/x-wav`, `audio/wave`) → forwarded as `audio/wav` (silent 16-bit PCM WAV short-circuits locally without calling Gemini).

---

## 2. Gemini API Pricing & Quotas (Read Before Enabling Billing)

- **Audio tokenization:** Gemini bills audio at roughly **32 tokens per second** of audio.
  - Example: a 15-second voice note ≈ **480 audio input tokens** + ~250 prompt tokens + ~120 JSON output tokens.
- **Free tier (Google AI Studio):**
  - Cost: **$0** with per-project RPM/RPD caps visible in Google AI Studio → Rate Limits.
  - **Privacy trade-off:** On the free tier, Google may use submitted prompts/audio to improve its products.
- **Paid tier (Pay-as-you-go — data is NOT used to train Google models):**
  - `gemini-3.5-flash-lite`: **$0.30 / 1M input tokens (text/image/video/audio)**, **$2.50 / 1M output tokens** → ~100 voice captures/month typically costs **under $0.25/month**.
  - `gemini-3.8-flash`: **$0.75 / 1M input** ($1.50 starting Jan 1, 2027), **$3.75 / 1M output** ($7.50 starting Jan 1, 2027).
- **Recommended safety controls before enabling billing:**
  1. Set a **monthly budget alert** ($2–$3) in Google Cloud Billing.
  2. Keep `mew-capture`'s built-in per-user rate limit (**12 requests/minute**) and **2.5 MiB audio cap** active.

---

## 3. Server-Side Secret Setup & Deployment Steps

Never paste `GEMINI_API_KEY` into chat, Git, or Vercel `VITE_*` variables. Configure it strictly as a Supabase Edge Function secret:

1. Create an API key in **Google AI Studio** (`https://aistudio.google.com/apikey`).
2. Set the server-side secrets on your Supabase project (`uemwddcmftfumbhwbuxs`):
   ```bash
   npx supabase secrets set \
     GEMINI_API_KEY="YOUR_GEMINI_API_KEY" \
     GEMINI_MODEL="gemini-3.5-flash-lite" \
     --remote=uemwddcmftfumbhwbuxs
   ```
   *(Verify `ALLOWED_ORIGINS` is already set to `https://super-productivity-sigma.vercel.app`.)*
3. Deploy the Edge Function:
   ```bash
   npx supabase functions deploy mew-capture --no-verify-jwt --remote=uemwddcmftfumbhwbuxs
   ```
   *(`--no-verify-jwt` matches the project's ES256 Supabase JWT gateway pattern; `mew-capture` independently verifies the user's bearer token against `/auth/v1/user` on every request.)*

---

## 4. API Contract & Tested Examples (Offline Mock-Verified)

### Endpoint
`POST https://<project-ref>.supabase.co/functions/v1/mew-capture`

Required headers:
- `Authorization: Bearer <supabase-user-jwt>`
- `Content-Type: application/json`
- `Origin: https://super-productivity-sigma.vercel.app` (for browser requests)

### Request Shapes
Audio capture:
```json
{
  "audioBase64": "<base64-encoded audio <= 2.5 MiB>",
  "mimeType": "audio/webm;codecs=opus",
  "locale": "en-US",
  "timeZone": "America/Detroit",
  "localDate": "2026-12-16"
}
```
Text capture:
```json
{
  "text": "Tomorrow 6am to 7am workout, then team sync 10:30am to 11am, and also buy groceries",
  "locale": "en-US",
  "timeZone": "America/Detroit",
  "localDate": "2026-12-16"
}
```

### Tested Response (Multiple Tasks + Time Ranges + Null Date)
```json
{
  "transcript": "Tomorrow 6am to 7am workout, then team sync 10:30am to 11am, and also buy groceries",
  "tasks": [
    { "title": "Workout", "date": "2026-12-17", "start": "06:00", "end": "07:00" },
    { "title": "Team sync", "date": "2026-12-17", "start": "10:30", "end": "11:00" },
    { "title": "Buy groceries", "date": null, "start": null, "end": null }
  ],
  "clarification": null
}
```

### Tested Response (Silence)
```json
{
  "transcript": "",
  "tasks": [],
  "clarification": null
}
```

### Error Codes
| HTTP | `code` | Meaning |
| :--- | :--- | :--- |
| `400` | `INVALID_JSON` / `INVALID_INPUT` | Malformed JSON, missing/conflicting fields, invalid `localDate` or `timeZone` |
| `400` | `UNSUPPORTED_MEDIA_TYPE` / `INVALID_AUDIO` | Unsupported MIME type or invalid container magic bytes |
| `401` | `UNAUTHORIZED` | Missing, expired, or invalid Supabase user bearer token |
| `403` | `ORIGIN_NOT_ALLOWED` | Request `Origin` not in `ALLOWED_ORIGINS` |
| `405` | `METHOD_NOT_ALLOWED` | Non-POST/OPTIONS request |
| `413` | `PAYLOAD_TOO_LARGE` | Body > 4 MiB, audio > 2.5 MiB, or text > 2,000 chars |
| `429` | `RATE_LIMITED` | Per-user sliding-window limit exceeded (includes `Retry-After`) |
| `429` | `QUOTA_EXCEEDED` | Gemini API returned HTTP 429 quota exhaustion |
| `502` | `UPSTREAM_ERROR` / `INVALID_MODEL_OUTPUT` | Gemini error or invalid JSON output |
| `503` | `SERVICE_UNCONFIGURED` | Missing `GEMINI_API_KEY`, invalid `GEMINI_MODEL`, or rejected API credentials |
| `504` | `UPSTREAM_TIMEOUT` | Gemini request exceeded timeout (`MEW_TIMEOUT_MS`, default 15s) |

---

## 5. Assistant mode

Include an assistant object alongside text for coaching replies. The app sends only the last three short exchanges and saved preferences by default. Task context and local BM25 page retrieval are opt-in per session. Voice uses a separate transcription request before the text request. Each request counts against model and function limits. The client displays suggested tasks, dates and aliases for confirmation. The model has no write access.

The private memory relation is defined in ../../migrations/proposed/20261216000012_mew_memory.sql. Deploy once per project. Twelve explicit preferences are supported. No vector database, permanent chat history or audio archive is used by the app.
