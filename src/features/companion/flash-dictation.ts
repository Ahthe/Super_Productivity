import { dateKey } from "../pages/navigation";
import { accountIdFromScope, scope } from "../sync/scope";
import { getSupabaseClient } from "../sync/supabase";

const PREFERRED_RECORDING_MIMES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/ogg;codecs=opus",
  "audio/ogg",
];

export function pickRecorderMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return undefined;
  }
  for (const mime of PREFERRED_RECORDING_MIMES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // Ignore browser quirks
    }
  }
  return undefined;
}

function detectMimeFromBytes(bytes: Uint8Array, fallbackType: string): string {
  if (fallbackType) return fallbackType;
  if (bytes.length >= 4) {
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "audio/webm";
    const ascii4 = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    if (ascii4 === "OggS") return "audio/ogg";
    if (ascii4 === "RIFF") return "audio/wav";
  }
  if (bytes.length >= 12 && String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]) === "ftyp") {
    return "audio/mp4";
  }
  return "audio/webm";
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

// Short mono PCM clips keep the endpoint independent of browser recording codecs.
export async function wavBase64(blob: Blob) {
  const ctx = new OfflineAudioContext(1, 1, 16000);
  const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  if (!decoded.length || decoded.duration > 32) throw new Error("Invalid duration");
  const samples = decoded.getChannelData(0);
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const tag = (offset: number, label: string) => bytes.set(new TextEncoder().encode(label), offset);
  tag(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  tag(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, bytes.length - 44, true);
  let peak = 0;
  samples.forEach((sample, i) => {
    peak = Math.max(peak, Math.abs(sample));
    view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, sample)) * 32767), true);
  });
  if (peak < 0.001) return "";
  return bytesToBase64(bytes);
}

/**
 * Encodes a recorded browser audio Blob into `{ audioBase64, mimeType }` ready for `mew-capture`.
 * Prefers compact 16kHz mono WAV (with client-side silence check), and cleanly falls back to
 * the raw browser container with magic-byte MIME detection if Web Audio decoding fails.
 */
export async function encodeAudioForMew(blob: Blob): Promise<{ audioBase64: string; mimeType: string } | null> {
  if (!blob.size) return null;
  try {
    const wav = await wavBase64(blob);
    if (!wav) return null;
    return { audioBase64: wav, mimeType: "audio/wav" };
  } catch {
    if (blob.size > 0 && blob.size <= 2.5 * 1024 * 1024) {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const mimeType = detectMimeFromBytes(bytes, blob.type);
      return { audioBase64: bytesToBase64(bytes), mimeType };
    }
    throw new Error("Audio decode failed");
  }
}

export async function transcribe(blob: Blob, signal: AbortSignal) {
  const client = getSupabaseClient();
  const account = accountIdFromScope(scope);
  if (!client || !account || (await client.auth.getSession()).data.session?.user.id !== account)
    throw new Error("Sign in again");
  const encoded = await encodeAudioForMew(blob);
  if (!encoded || signal.aborted) return "";
  const { data, error } = await client.functions.invoke("mew-capture", {
    signal,
    body: {
      audioBase64: encoded.audioBase64,
      mimeType: encoded.mimeType,
      locale: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      localDate: dateKey(new Date()),
    },
  });
  if (error || typeof data?.transcript !== "string") throw new Error("Transcription unavailable");
  // Preview plain text only. Model suggestions cannot write to a page or calendar.
  return data.transcript.replace(/[\r\n]+/g, " ").trim();
}

export function micErrorMessage(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone detected on this device. Check system sound input settings.";
  }
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "Microphone access is blocked. Allow microphone permission in browser site settings.";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "Microphone is busy in another app. Close the other app and try again.";
  }
  return "Check microphone access in your browser and system settings.";
}

export function recordClip(
  callbacks: {
    started: () => void;
    thinking: () => void;
    done: (text: string) => void;
    error: (message: string) => void;
  },
  send = transcribe,
) {
  const controller = new AbortController();
  let recorder: MediaRecorder | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = () =>
    recorder?.stream.getTracks().forEach((t) => {
      t.stop();
    });
  function abort() {
    controller.abort();
    clearTimeout(timer);
    if (recorder?.state === "recording") recorder.stop();
    release();
  }
  function stop() {
    if (recorder?.state !== "recording") return;
    clearTimeout(timer);
    callbacks.thinking();
    // Let MediaRecorder flush its final data chunk before onstop releases the mic tracks.
    recorder.stop();
  }
  function fail(message: string) {
    if (controller.signal.aborted) return;
    abort();
    callbacks.error(message);
  }
  // Use `{ audio: true }` instead of `{ channelCount: 1 }` so stereo-only laptop/headset drivers don't reject capture.
  void navigator.mediaDevices
    .getUserMedia({ audio: true })
    .then((stream) => {
      if (controller.signal.aborted) {
        stream.getTracks().forEach((t) => {
          t.stop();
        });
        return;
      }
      try {
        const mimeType = pickRecorderMimeType();
        recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        const pieces: Blob[] = [];
        recorder.ondataavailable = (e) => {
          if (e.data.size) pieces.push(e.data);
        };
        recorder.onerror = () => fail("Recording failed. Check the microphone.");
        recorder.onstop = async () => {
          release();
          clearTimeout(timer);
          if (controller.signal.aborted) return;
          try {
            const text = await send(new Blob(pieces, { type: recorder?.mimeType }), controller.signal);
            if (!controller.signal.aborted) callbacks.done(text);
          } catch {
            fail("Gemini couldn’t transcribe this clip. Retry or type instead.");
          }
        };
        recorder.start(250);
        callbacks.started();
        timer = setTimeout(stop, 30000);
      } catch {
        stream.getTracks().forEach((t) => {
          t.stop();
        });
        fail("This browser couldn’t record audio.");
      }
    })
    .catch((err) => fail(micErrorMessage(err)));
  return { abort, stop };
}
