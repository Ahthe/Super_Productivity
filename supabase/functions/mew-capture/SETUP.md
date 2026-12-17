# `mew-capture` — Mew Conversational Voice Agent & Neural TTS Backend

Authenticated Supabase Edge Function powering Mew's single-turn voice conversation, smart task/workspace actions, and natural neural speech synthesis (**Fish Audio** with **Gemini Native TTS** fallback).

---

## 1. Models & Neural Voice Providers

### Understanding & Conversation (Gemini)
- `GEMINI_MODEL` (default: `gemini-3.5-flash-lite`) — low-latency multimodal audio + text understanding with structured JSON output (`transcript`, `reply`, `tasks`, `actions`, `memory`, `endConversation`, `clarification`).
- Single-turn **audio + assistant context + inline TTS**: one Edge Function invocation transcribes the user's voice, generates Mew's conversational response and structured actions, and synthesizes natural speech audio in parallel/inline with zero extra client round-trips.

### Natural Voice Synthesis (TTS)
1. **Fish Audio (Priority 1 — when `FISH_AUDIO_API_KEY` is set):**
   - Calls `POST https://api.fish.audio/v1/tts` with `Authorization: Bearer <FISH_AUDIO_API_KEY>` and `model: <FISH_AUDIO_MODEL>` (default `s3-pro`).
   - Returns low-latency 128kbps MP3 (`audio/mpeg`) with `latency: "balanced"`.
   - Optional `FISH_AUDIO_VOICE_ID` selects any 32-char voice model ID from your Fish Audio Voice Library.
2. **Gemini Native Neural TTS (Priority 2 — works automatically using existing `GEMINI_API_KEY`):**
   - Calls `gemini-3.8-flash-tts` (with automatic fallback to `gemini-2.5-flash-preview-tts`) using `responseModalities: ["AUDIO"]` and `prebuiltVoiceConfig` (default voice: `Kore`, configurable via `GEMINI_TTS_VOICE`).
   - Wraps raw 24kHz 16-bit mono PCM in a standard RIFF/WAVE header (`audio/wav`) in-memory for universal browser playback.
3. **Client Natural Fallback (Priority 3):**
   - If cloud TTS times out or is unavailable, the reply still returns `200 OK` and the client seamlessly falls back to the highest-quality local system voice.

---

## 2. Server-Side Secrets & Deployment

Never put provider API keys in client `.env` files, Git, or Vercel `VITE_*` variables. Set them strictly as Supabase Edge Function secrets:

```bash
# Required (already configured for Gemini):
npx supabase secrets set \
  GEMINI_API_KEY="YOUR_GEMINI_API_KEY" \
  GEMINI_MODEL="gemini-3.5-flash-lite" \
  --remote=uemwddcmftfumbhwbuxs

# Optional — enable Fish Audio natural neural voice (takes priority over Gemini TTS):
npx supabase secrets set \
  FISH_AUDIO_API_KEY="YOUR_FISH_AUDIO_API_KEY" \
  FISH_AUDIO_MODEL="s3-pro" \
  FISH_AUDIO_VOICE_ID="YOUR_PREFERRED_VOICE_ID" \
  --remote=uemwddcmftfumbhwbuxs

# Optional — customize Gemini Native TTS fallback voice/model:
npx supabase secrets set \
  GEMINI_TTS_MODEL="gemini-3.8-flash-tts" \
  GEMINI_TTS_VOICE="Kore" \
  --remote=uemwddcmftfumbhwbuxs

# Deploy updated Edge Function:
npx supabase functions deploy mew-capture --no-verify-jwt --remote=uemwddcmftfumbhwbuxs
```

*(`--no-verify-jwt` matches the project's ES256 JWT gateway pattern; `mew-capture` independently verifies the user's bearer token against `/auth/v1/user` on every request.)*

---

## 3. API Contract

### Endpoint
`POST https://<project-ref>.supabase.co/functions/v1/mew-capture`

### Request Modes
1. **Voice conversation (single round-trip audio + reply + optional inline TTS):**
   ```json
   {
     "audioBase64": "<base64 audio <= 2.5 MiB>",
     "mimeType": "audio/wav",
     "locale": "en-US",
     "timeZone": "America/Detroit",
     "localDate": "2026-12-16",
     "wantAudio": true,
     "assistant": { "todayOpen": 3, "recent": [], "memories": [], "sources": [] }
   }
   ```
2. **Text conversation (with optional inline TTS):**
   ```json
   {
     "text": "Add a walk tomorrow from 6am to 7am for gym",
     "locale": "en-US",
     "timeZone": "America/Detroit",
     "localDate": "2026-12-16",
     "wantAudio": true,
     "assistant": { "todayOpen": 3, "recent": [], "memories": [], "sources": [] }
   }
   ```
3. **Standalone neural TTS replay:**
   ```json
   {
     "ttsText": "Done! I added Walk tomorrow from 6 to 7 AM under Gym.",
     "locale": "en-US",
     "timeZone": "America/Detroit",
     "localDate": "2026-12-16"
   }
   ```

### Security & Privacy Invariants
- Strictly authenticated via `/auth/v1/user` bearer token.
- Per-user sliding-window rate limit (`24 requests/minute`).
- Strict CORS origin allowlist (`ALLOWED_ORIGINS`).
- Bounded payloads (`4 MiB` JSON body, `2.5 MiB` input audio, `2 MiB` TTS output, `22,000` char assistant context).
- Zero persistent audio or chat logs; never logs audio, transcripts, replies, tokens, or API keys.
