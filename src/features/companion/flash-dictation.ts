import { dateKey } from "../pages/navigation";
import { accountIdFromScope, scope } from "../sync/scope";
import { getSupabaseClient } from "../sync/supabase";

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
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export async function transcribe(blob: Blob, signal: AbortSignal) {
  const client = getSupabaseClient();
  const account = accountIdFromScope(scope);
  if (!client || !account || (await client.auth.getSession()).data.session?.user.id !== account)
    throw new Error("Sign in again");
  let audioBase64 = "";
  let mimeType = "audio/wav";
  try {
    audioBase64 = await wavBase64(blob);
  } catch {
    // Fallback to raw browser recording (WebM/Opus, MP4/AAC, OGG/Opus) when AudioContext decode fails
    if (blob.size > 0 && blob.size <= 2.5 * 1024 * 1024 && blob.type) {
      audioBase64 = await blobToBase64(blob);
      mimeType = blob.type;
    } else {
      throw new Error("Audio decode failed");
    }
  }
  if (!audioBase64 || signal.aborted) return "";
  const { data, error } = await client.functions.invoke("mew-capture", {
    signal,
    body: {
      audioBase64,
      mimeType,
      locale: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      localDate: dateKey(new Date()),
    },
  });
  if (error || typeof data?.transcript !== "string") throw new Error("Transcription unavailable");
  // Preview plain text only. Model suggestions cannot write to a page or calendar.
  return data.transcript.replace(/[\r\n]+/g, " ").trim();
}

function micErrorMessage(err: unknown): string {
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
        recorder = new MediaRecorder(stream);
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
        recorder.start();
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
