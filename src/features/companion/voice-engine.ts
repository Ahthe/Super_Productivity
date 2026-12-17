// ============================================================================
// Mew Real-Time Voice Engine
//
// Combines:
// 1. Unlocked AudioContext neural TTS playback (Fish Audio MP3 / Gemini WAV)
//    with smooth barge-in fade-out, 60fps speaking amplitude telemetry, and
//    high-quality browser voice fallback.
// 2. Real-time MediaRecorder + Web Audio API adaptive Voice Activity Detection
//    (VAD) so the user can speak naturally without pressing Stop, plus passive
//    zero-error live captions when Web Speech API is supported.
// ============================================================================

import { micErrorMessage, pickRecorderMimeType } from "./flash-dictation";

interface BrowserRecognition {
  interimResults: boolean;
  continuous?: boolean;
  lang: string;
  start(): void;
  stop(): void;
  abort(): void;
  onerror: ((e: { error: string }) => void) | null;
  onresult: ((e: { results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
}

type SpeechWindow = Window & {
  SpeechRecognition?: new () => BrowserRecognition;
  webkitSpeechRecognition?: new () => BrowserRecognition;
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
};

let captionsDisabledForSession = false;

export function resetCaptionsSessionState() {
  captionsDisabledForSession = false;
}

/**
 * Computes root-mean-square amplitude in [0, 1] from unsigned 8-bit time-domain analyser data.
 */
export function computeRmsFromTimeDomain(samples: Uint8Array): number {
  if (!samples.length) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const centered = (samples[i] - 128) / 128;
    sumSq += centered * centered;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Pure adaptive VAD state machine (extracted so it is deterministically unit-testable).
 */
export type VadConfig = {
  calibrationMs?: number;
  onsetHoldMs?: number;
  minSpeechMs?: number;
  silenceAfterSpeechMs?: number;
  noSpeechTimeoutMs?: number;
  maxDurationMs?: number;
};

export type VadAction = "continue" | "commit" | "no_speech";

export class AdaptiveVad {
  private readonly calibrationMs: number;
  private readonly onsetHoldMs: number;
  private readonly minSpeechMs: number;
  private readonly silenceAfterSpeechMs: number;
  private readonly noSpeechTimeoutMs: number;
  private readonly maxDurationMs: number;

  private startedAt: number | null = null;
  private noiseSamples = 0;
  private noiseSum = 0;
  private noiseFloor = 0.008;
  private aboveSince: number | null = null;
  private speechStartedAt: number | null = null;
  private lastVoiceAt: number | null = null;
  private hasSpeech = false;

  constructor(config: VadConfig = {}) {
    this.calibrationMs = config.calibrationMs ?? 240;
    this.onsetHoldMs = config.onsetHoldMs ?? 80;
    this.minSpeechMs = config.minSpeechMs ?? 320;
    this.silenceAfterSpeechMs = config.silenceAfterSpeechMs ?? 1300;
    this.noSpeechTimeoutMs = config.noSpeechTimeoutMs ?? 10000;
    this.maxDurationMs = config.maxDurationMs ?? 30000;
  }

  public get speaking(): boolean {
    return this.hasSpeech;
  }

  public step(rms: number, nowMs: number): VadAction {
    if (this.startedAt === null) this.startedAt = nowMs;
    const elapsed = nowMs - this.startedAt;

    if (elapsed >= this.maxDurationMs) {
      return this.hasSpeech ? "commit" : "no_speech";
    }

    if (elapsed < this.calibrationMs) {
      this.noiseSamples++;
      this.noiseSum += rms;
      this.noiseFloor = Math.min(0.032, Math.max(0.004, this.noiseSum / this.noiseSamples));
      return "continue";
    }

    const onsetThreshold = Math.max(0.018, this.noiseFloor * 2.5);
    const sustainThreshold = Math.max(0.013, this.noiseFloor * 1.85);

    if (!this.hasSpeech) {
      if (rms >= onsetThreshold) {
        if (this.aboveSince === null) this.aboveSince = nowMs;
        if (nowMs - this.aboveSince >= this.onsetHoldMs) {
          this.hasSpeech = true;
          this.speechStartedAt = this.aboveSince;
          this.lastVoiceAt = nowMs;
        }
      } else {
        this.aboveSince = null;
        // Slowly adapt noise floor downward/upward during quiet pre-speech
        this.noiseFloor = Math.min(0.032, Math.max(0.004, this.noiseFloor * 0.96 + rms * 0.04));
        if (elapsed >= this.noSpeechTimeoutMs) return "no_speech";
      }
      return "continue";
    }

    if (rms >= sustainThreshold) {
      this.lastVoiceAt = nowMs;
      return "continue";
    }

    const speechDuration = (this.lastVoiceAt ?? nowMs) - (this.speechStartedAt ?? nowMs);
    const quietDuration = nowMs - (this.lastVoiceAt ?? nowMs);
    if (speechDuration >= this.minSpeechMs && quietDuration >= this.silenceAfterSpeechMs) {
      return "commit";
    }

    return "continue";
  }
}

function getAudioContextCtor(): typeof AudioContext | null {
  const w = window as SpeechWindow;
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/**
 * Selects the warmest, most natural-sounding browser speech voice as fallback
 * when cloud neural TTS (Fish Audio / Gemini TTS) is unavailable or offline.
 */
export function pickBestBrowserVoice(lang = navigator.language || "en-US"): SpeechSynthesisVoice | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;
  const baseLang = lang.toLowerCase().split("-")[0] ?? "en";

  const score = (v: SpeechSynthesisVoice): number => {
    const name = v.name.toLowerCase();
    const vLang = v.lang.toLowerCase();
    let s = 0;
    if (vLang === lang.toLowerCase()) s += 40;
    else if (vLang.startsWith(baseLang)) s += 25;
    else return -100;

    if (name.includes("natural") || name.includes("neural") || name.includes("online")) s += 35;
    if (name.includes("siri") || name.includes("ava") || name.includes("zoe") || name.includes("samantha")) s += 30;
    if (name.includes("aria") || name.includes("jenny") || name.includes("emma") || name.includes("guy")) s += 28;
    if (name.includes("google") && !name.includes("espeak")) s += 20;
    if (name.includes("enhanced") || name.includes("premium")) s += 18;
    if (name.includes("espeak") || name.includes("david") || name.includes("zira")) s -= 15;
    if (v.default) s += 4;
    return s;
  };

  let best: SpeechSynthesisVoice | null = null;
  let bestScore = -Infinity;
  for (const v of voices) {
    const sc = score(v);
    if (sc > bestScore) {
      bestScore = sc;
      best = v;
    }
  }
  return bestScore > 0 ? best : null;
}

export type PlaybackOutcome = "completed" | "interrupted" | "error";

export class MewVoicePlayer {
  private ctx: AudioContext | null = null;
  private currentSource: AudioBufferSourceNode | null = null;
  private currentGain: GainNode | null = null;
  private currentAudioEl: HTMLAudioElement | null = null;
  private currentObjectUrl: string | null = null;
  private rafId = 0;
  private generation = 0;
  private resolveActive: ((outcome: PlaybackOutcome) => void) | null = null;

  /**
   * Call synchronously inside a user click/tap handler to unlock Web Audio on iOS Safari & Chrome.
   */
  public unlock(): void {
    const Ctor = getAudioContextCtor();
    if (!Ctor) return;
    try {
      if (!this.ctx || this.ctx.state === "closed") {
        this.ctx = new Ctor();
      }
      if (this.ctx.state === "suspended") {
        void this.ctx.resume();
      }
      // Play 1-sample silent buffer to satisfy strict iOS Safari audio gesture unlock
      const silent = this.ctx.createBuffer(1, 1, 22050);
      const src = this.ctx.createBufferSource();
      src.buffer = silent;
      src.connect(this.ctx.destination);
      src.start(0);
    } catch {
      // Ignore audio unlock errors in headless/restricted environments
    }
  }

  public stop(): void {
    this.generation++;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }

    const src = this.currentSource;
    const gain = this.currentGain;
    this.currentSource = null;
    this.currentGain = null;

    if (src && gain && this.ctx && this.ctx.state === "running") {
      try {
        const now = this.ctx.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(Math.max(0.001, gain.gain.value), now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.04);
        src.stop(now + 0.045);
      } catch {
        try {
          src.stop();
        } catch {
          // Already stopped
        }
      }
    } else if (src) {
      try {
        src.stop();
      } catch {
        // Already stopped
      }
    }

    if (this.currentAudioEl) {
      try {
        this.currentAudioEl.pause();
        this.currentAudioEl.src = "";
      } catch {
        // Ignore
      }
      this.currentAudioEl = null;
    }
    if (this.currentObjectUrl) {
      URL.revokeObjectURL(this.currentObjectUrl);
      this.currentObjectUrl = null;
    }

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore
      }
    }

    if (this.resolveActive) {
      const done = this.resolveActive;
      this.resolveActive = null;
      done("interrupted");
    }
  }

  public async playBase64Audio(
    audioBase64: string,
    mimeType: string,
    opts: { onLevel?: (level: number) => void } = {},
  ): Promise<PlaybackOutcome> {
    this.stop();
    const token = ++this.generation;
    let arrayBuffer: ArrayBuffer;
    try {
      arrayBuffer = base64ToArrayBuffer(audioBase64);
    } catch {
      return "error";
    }

    // Primary path: Web Audio API (unlocked on user tap, smooth fade-out, real-time analyser level!)
    const Ctor = getAudioContextCtor();
    if (Ctor) {
      try {
        if (!this.ctx || this.ctx.state === "closed") {
          this.ctx = new Ctor();
        }
        if (this.ctx.state === "suspended") {
          await this.ctx.resume();
        }
        if (token !== this.generation) return "interrupted";

        const decoded = await this.ctx.decodeAudioData(arrayBuffer.slice(0));
        if (token !== this.generation) return "interrupted";

        return await new Promise<PlaybackOutcome>((resolve) => {
          if (!this.ctx || token !== this.generation) {
            resolve("interrupted");
            return;
          }
          const source = this.ctx.createBufferSource();
          const gain = this.ctx.createGain();
          const analyser = this.ctx.createAnalyser();
          analyser.fftSize = 512;
          analyser.smoothingTimeConstant = 0.72;

          source.buffer = decoded;
          gain.gain.setValueAtTime(0.001, this.ctx.currentTime);
          gain.gain.linearRampToValueAtTime(1, this.ctx.currentTime + 0.025);

          source.connect(gain);
          gain.connect(analyser);
          analyser.connect(this.ctx.destination);

          this.currentSource = source;
          this.currentGain = gain;
          this.resolveActive = resolve;

          const data = new Uint8Array(analyser.fftSize);
          const pump = () => {
            if (token !== this.generation) return;
            analyser.getByteTimeDomainData(data);
            const rms = computeRmsFromTimeDomain(data);
            opts.onLevel?.(Math.min(1, rms * 4.5));
            this.rafId = requestAnimationFrame(pump);
          };
          this.rafId = requestAnimationFrame(pump);

          source.onended = () => {
            if (this.rafId) {
              cancelAnimationFrame(this.rafId);
              this.rafId = 0;
            }
            opts.onLevel?.(0);
            if (this.currentSource === source) {
              this.currentSource = null;
              this.currentGain = null;
            }
            if (this.resolveActive === resolve) {
              this.resolveActive = null;
              resolve(token === this.generation ? "completed" : "interrupted");
            }
          };

          source.start(0);
        });
      } catch {
        // Fall through to HTMLAudioElement below if Web Audio decodeAudioData fails
      }
    }

    // Secondary path: HTMLAudioElement Blob playback
    if (token !== this.generation) return "interrupted";
    return await new Promise<PlaybackOutcome>((resolve) => {
      try {
        const blob = new Blob([arrayBuffer], { type: mimeType || "audio/mpeg" });
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        this.currentAudioEl = audio;
        this.currentObjectUrl = url;
        this.resolveActive = resolve;

        const startTs = performance.now();
        const pump = (ts: number) => {
          if (token !== this.generation) return;
          const wave = 0.35 + 0.3 * Math.sin((ts - startTs) * 0.012) * Math.cos((ts - startTs) * 0.005);
          opts.onLevel?.(Math.max(0.1, Math.min(1, wave)));
          this.rafId = requestAnimationFrame(pump);
        };
        this.rafId = requestAnimationFrame(pump);

        const cleanup = (outcome: PlaybackOutcome) => {
          if (this.rafId) {
            cancelAnimationFrame(this.rafId);
            this.rafId = 0;
          }
          opts.onLevel?.(0);
          if (this.currentObjectUrl === url) {
            URL.revokeObjectURL(url);
            this.currentObjectUrl = null;
          }
          if (this.currentAudioEl === audio) this.currentAudioEl = null;
          if (this.resolveActive === resolve) {
            this.resolveActive = null;
            resolve(outcome);
          }
        };

        audio.onended = () => cleanup(token === this.generation ? "completed" : "interrupted");
        audio.onerror = () => cleanup("error");
        void audio.play().catch(() => cleanup("error"));
      } catch {
        opts.onLevel?.(0);
        resolve("error");
      }
    });
  }

  public async speakFallback(
    rawText: string,
    opts: { onLevel?: (level: number) => void } = {},
  ): Promise<PlaybackOutcome> {
    this.stop();
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return "error";
    const text = rawText.replace(/\s*\[\d+\]/g, "").trim();
    if (!text) return "error";

    const token = ++this.generation;
    return await new Promise<PlaybackOutcome>((resolve) => {
      try {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = navigator.language || "en-US";
        utterance.rate = 1.02;
        const bestVoice = pickBestBrowserVoice(utterance.lang);
        if (bestVoice) utterance.voice = bestVoice;
        this.resolveActive = resolve;

        const startTs = performance.now();
        const pump = (ts: number) => {
          if (token !== this.generation) return;
          const wave = 0.32 + 0.28 * Math.sin((ts - startTs) * 0.014) * Math.cos((ts - startTs) * 0.006);
          opts.onLevel?.(Math.max(0.1, Math.min(1, wave)));
          this.rafId = requestAnimationFrame(pump);
        };
        this.rafId = requestAnimationFrame(pump);

        const finish = (outcome: PlaybackOutcome) => {
          if (this.rafId) {
            cancelAnimationFrame(this.rafId);
            this.rafId = 0;
          }
          opts.onLevel?.(0);
          if (this.resolveActive === resolve) {
            this.resolveActive = null;
            resolve(outcome);
          }
        };

        utterance.onend = () => finish(token === this.generation ? "completed" : "interrupted");
        utterance.onerror = () => finish(token === this.generation ? "error" : "interrupted");
        window.speechSynthesis.speak(utterance);
      } catch {
        opts.onLevel?.(0);
        resolve("error");
      }
    });
  }

  public dispose(): void {
    this.stop();
    if (this.ctx && this.ctx.state !== "closed") {
      void this.ctx.close().catch(() => {});
    }
    this.ctx = null;
  }
}

export type SmartVoiceTurnCallbacks = {
  autoVad?: boolean;
  noSpeechTimeoutMs?: number;
  silenceAfterSpeechMs?: number;
  onStarted: () => void;
  onLevel: (level: number) => void;
  onInterim?: (text: string) => void;
  onCaptured: (blob: Blob, interimText: string) => void;
  onNoSpeech: () => void;
  onError: (message: string) => void;
};

export type SmartVoiceTurnHandle = {
  finishNow: () => void;
  abort: () => void;
};

/**
 * Starts a full-featured voice capture turn using `MediaRecorder` + Web Audio adaptive VAD,
 * plus optional passive live interim captions when browser SpeechRecognition is available.
 */
export function startSmartVoiceTurn(callbacks: SmartVoiceTurnCallbacks): SmartVoiceTurnHandle {
  let aborted = false;
  let finishing = false;
  let commitAsNoSpeech = false;
  let recorder: MediaRecorder | null = null;
  let stream: MediaStream | null = null;
  let monitorCtx: AudioContext | null = null;
  let rafId = 0;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let captionSession: BrowserRecognition | null = null;
  let latestInterim = "";

  const stopCaptions = () => {
    const cap = captionSession;
    captionSession = null;
    if (cap) {
      cap.onresult = null;
      cap.onerror = null;
      cap.onend = null;
      try {
        cap.abort();
      } catch {
        // Ignore
      }
    }
  };

  const cleanupMedia = () => {
    clearTimeout(maxTimer);
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    stopCaptions();
    callbacks.onLevel(0);
    if (monitorCtx && monitorCtx.state !== "closed") {
      void monitorCtx.close().catch(() => {});
    }
    monitorCtx = null;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
  };

  const finishNow = () => {
    if (aborted || finishing) return;
    finishing = true;
    clearTimeout(maxTimer);
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    stopCaptions();
    callbacks.onLevel(0);
    if (recorder && recorder.state === "recording") {
      try {
        recorder.stop();
      } catch {
        cleanupMedia();
        callbacks.onNoSpeech();
      }
    } else {
      cleanupMedia();
      callbacks.onNoSpeech();
    }
  };

  const abort = () => {
    if (aborted) return;
    aborted = true;
    finishing = true;
    if (recorder && recorder.state === "recording") {
      recorder.onstop = null;
      try {
        recorder.stop();
      } catch {
        // Ignore
      }
    }
    cleanupMedia();
  };

  const startPassiveCaptions = () => {
    if (captionsDisabledForSession || !callbacks.onInterim) return;
    const api = window as SpeechWindow;
    const Recognition = api.SpeechRecognition ?? api.webkitSpeechRecognition;
    if (!Recognition) return;
    try {
      const rec = new Recognition();
      rec.interimResults = true;
      rec.continuous = true;
      rec.lang = navigator.language || "en-US";
      rec.onresult = ({ results }) => {
        if (aborted || finishing) return;
        const text = Array.from(results, (r) => r[0].transcript)
          .join(" ")
          .trim();
        if (text) {
          latestInterim = text;
          callbacks.onInterim?.(text);
        }
      };
      rec.onerror = ({ error }) => {
        if (error === "network" || error === "service-not-allowed" || error === "not-allowed") {
          captionsDisabledForSession = true;
        }
        stopCaptions();
      };
      rec.onend = () => {
        if (captionSession === rec) captionSession = null;
      };
      captionSession = rec;
      rec.start();
    } catch {
      captionsDisabledForSession = true;
    }
  };

  const acquireMic = async (): Promise<MediaStream> => {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "OverconstrainedError" || name === "TypeError") {
        return await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      throw err;
    }
  };

  void acquireMic()
    .then((micStream) => {
      if (aborted) {
        for (const t of micStream.getTracks()) t.stop();
        return;
      }
      stream = micStream;

      try {
        const mimeType = pickRecorderMimeType();
        const rec = mimeType ? new MediaRecorder(micStream, { mimeType }) : new MediaRecorder(micStream);
        recorder = rec;
        const pieces: Blob[] = [];
        rec.ondataavailable = (e) => {
          if (e.data.size) pieces.push(e.data);
        };
        rec.onerror = () => {
          if (aborted) return;
          abort();
          callbacks.onError("Recording failed. Check your microphone.");
        };
        rec.onstop = () => {
          const capturedType = rec.mimeType || mimeType || "";
          const capturedInterim = latestInterim;
          const wasNoSpeech = commitAsNoSpeech;
          cleanupMedia();
          if (aborted) return;
          if (wasNoSpeech) {
            callbacks.onNoSpeech();
            return;
          }
          const blob = new Blob(pieces, { type: capturedType });
          if (!blob.size) {
            callbacks.onNoSpeech();
            return;
          }
          callbacks.onCaptured(blob, capturedInterim);
        };

        rec.start(250);
        callbacks.onStarted();
        startPassiveCaptions();

        maxTimer = setTimeout(() => {
          finishNow();
        }, 30000);

        // Live audio level meter + optional Adaptive VAD
        const Ctor = getAudioContextCtor();
        if (Ctor) {
          try {
            const ctx = new Ctor();
            monitorCtx = ctx;
            const source = ctx.createMediaStreamSource(micStream);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 1024;
            analyser.smoothingTimeConstant = 0.65;
            source.connect(analyser);

            const samples = new Uint8Array(analyser.fftSize);
            const vad = new AdaptiveVad({
              noSpeechTimeoutMs: callbacks.noSpeechTimeoutMs ?? 12000,
              silenceAfterSpeechMs: callbacks.silenceAfterSpeechMs ?? 1300,
              maxDurationMs: 29500,
            });
            const autoVad = callbacks.autoVad !== false;

            const tick = (now: number) => {
              if (aborted || finishing) return;
              analyser.getByteTimeDomainData(samples);
              const rms = computeRmsFromTimeDomain(samples);
              callbacks.onLevel(Math.min(1, rms * 5.5));

              if (autoVad) {
                const action = vad.step(rms, now);
                if (action === "commit") {
                  finishNow();
                  return;
                }
                if (action === "no_speech") {
                  commitAsNoSpeech = true;
                  finishNow();
                  return;
                }
              }
              rafId = requestAnimationFrame(tick);
            };
            rafId = requestAnimationFrame(tick);
          } catch {
            // Audio metering unavailable; manual tap-to-finish & 30s ceiling still work cleanly.
          }
        }
      } catch {
        cleanupMedia();
        callbacks.onError("This browser couldn’t record audio.");
      }
    })
    .catch((err) => {
      if (aborted) return;
      cleanupMedia();
      callbacks.onError(micErrorMessage(err));
    });

  return { finishNow, abort };
}
