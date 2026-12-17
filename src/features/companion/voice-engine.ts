// ============================================================================
// Mew Real-Time Voice Engine (v2 — Telephony Speech-Band DSP + Smart Turn)
//
// Combines:
// 1. Unlocked AudioContext neural TTS playback (Fish Audio MP3 / Gemini WAV)
//    with smooth barge-in fade-out, 60fps speaking amplitude telemetry, and
//    high-quality browser voice fallback.
// 2. Real-time MediaRecorder + Web Audio Telephony Bandpass (280–3400 Hz)
//    adaptive Voice Activity Detection (VAD) with continuous minimum-statistics
//    noise-floor tracking, peak-relative drop detection, and semantic Smart-Turn
//    endpointing (inspired by LiveKit Agents & Pipecat Smart Turn):
//    - Never cuts you off mid-thought during hesitations or incomplete clauses.
//    - Never hangs for 5–10s after you finish speaking when fans or browser AGC
//      raise background noise.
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

// Words that strongly indicate the speaker paused mid-thought and is NOT done yet.
const INCOMPLETE_TRAILING_WORDS = new Set([
  "um",
  "uh",
  "uhh",
  "erm",
  "hmm",
  "like",
  "well",
  "so",
  "and",
  "or",
  "but",
  "because",
  "for",
  "to",
  "at",
  "from",
  "in",
  "on",
  "with",
  "about",
  "that",
  "which",
  "if",
  "when",
  "where",
  "the",
  "a",
  "an",
  "my",
  "your",
  "our",
  "is",
  "are",
  "was",
  "were",
  "can",
  "could",
  "would",
  "should",
  "will",
  "just",
  "actually",
  "wait",
  "add",
  "put",
  "schedule",
  "remind",
  "open",
  "mark",
  "check",
  "create",
  "remember",
]);

const COMPLETE_SHORT_UTTERANCES = new Set([
  "yes",
  "yeah",
  "yep",
  "no",
  "nope",
  "thanks",
  "thank you",
  "bye",
  "goodbye",
  "stop",
  "cancel",
  "done",
  "okay",
  "ok",
  "never mind",
  "nevermind",
  "that's all",
  "thats all",
  "im good",
  "i'm good",
]);

/**
 * Semantic Smart-Turn endpointing heuristic (inspired by Pipecat Smart Turn & LiveKit EOT).
 * Dynamically adjusts how long VAD waits after speech stops:
 * - Incomplete / hesitant trailing phrase -> generous 2200ms so Mew never cuts you off mid-thought.
 * - Clearly complete utterance -> snappy 900ms for fluid conversational responsiveness.
 * - Standard utterance -> balanced 1400ms (or 1650ms for longer multi-clause thoughts).
 */
export function computeSmartSilenceWindowMs(
  interimText: string,
  speechDurationMs: number,
  baseSilenceMs = 1400,
): number {
  const trimmed = interimText.trim();
  if (!trimmed) {
    return speechDurationMs > 5000 ? Math.max(baseSilenceMs, 1650) : baseSilenceMs;
  }

  const lower = trimmed.toLowerCase();
  const cleanWords = lower
    .replace(/[^a-z0-9'\s-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  if (!cleanWords.length) return baseSilenceMs;

  if (COMPLETE_SHORT_UTTERANCES.has(cleanWords.join(" "))) {
    return Math.min(baseSilenceMs, 850);
  }

  const lastWord = cleanWords[cleanWords.length - 1] ?? "";

  // Trailing hesitation, conjunction, preposition, or dangling command verb -> wait patiently!
  if (trimmed.endsWith("...") || trimmed.endsWith(",") || INCOMPLETE_TRAILING_WORDS.has(lastWord)) {
    return Math.max(baseSilenceMs, 2200);
  }

  // Very short 1-2 word start (e.g. "Hey Mew") -> user is almost certainly about to continue
  if (cleanWords.length <= 2) {
    return Math.max(baseSilenceMs, 1950);
  }

  // Explicit sentence-ending punctuation -> snappy turn handoff
  if (/[.?!]$/.test(trimmed)) {
    return Math.min(baseSilenceMs, 900);
  }

  // Complete question or request (4+ words, not ending in an incomplete word) -> responsive
  if (cleanWords.length >= 4 && /^(what|how|when|where|who|why|can|could|show|open|tell|give)\b/.test(cleanWords[0])) {
    return Math.min(baseSilenceMs, 1100);
  }

  return speechDurationMs > 5500 ? Math.max(baseSilenceMs, 1650) : baseSilenceMs;
}

/**
 * Pure adaptive VAD + Smart-Turn state machine (deterministically unit-testable).
 *
 * Key upgrades over basic threshold VAD:
 * 1. Continuous minimum-statistics noise-floor tracking: adapts smoothly even if
 *    laptop fans or browser AGC raise ambient noise after speech ends (eliminates 5–10s hangs).
 * 2. Peak-relative voice drop detection: tracks the speaker's actual voice RMS so
 *    post-speech room noise cannot falsely keep the turn alive.
 * 3. Hangover + semantic Smart-Turn silence window: avoids mid-sentence cutoffs while
 *    staying snappy on complete utterances.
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
  private smoothedRms = 0;
  private speechPeakRms = 0;
  private aboveSince: number | null = null;
  private speechStartedAt: number | null = null;
  private lastVoiceAt: number | null = null;
  private hasSpeech = false;
  private interimText = "";
  private interimUpdatedAt = 0;
  private interimFinal = false;

  // Rolling window of recent RMS samples for minimum-statistics floor estimation
  private floorWindow: number[] = [];

  constructor(config: VadConfig = {}) {
    this.calibrationMs = config.calibrationMs ?? 240;
    this.onsetHoldMs = config.onsetHoldMs ?? 90;
    this.minSpeechMs = config.minSpeechMs ?? 300;
    this.silenceAfterSpeechMs = config.silenceAfterSpeechMs ?? 1400;
    this.noSpeechTimeoutMs = config.noSpeechTimeoutMs ?? 10000;
    this.maxDurationMs = config.maxDurationMs ?? 30000;
  }

  public get speaking(): boolean {
    return this.hasSpeech;
  }

  public updateInterim(text: string, nowMs = performance.now(), isFinal = false): void {
    const cleaned = text.trim();
    if (cleaned && (cleaned !== this.interimText || isFinal !== this.interimFinal)) {
      this.interimText = cleaned;
      this.interimUpdatedAt = nowMs;
      this.interimFinal = isFinal;
      // If browser SpeechRecognition heard real words while the OS analyser was momentarily muted/suspended
      // (common right after returning from background on mobile), still treat speech as active!
      if (!this.hasSpeech) {
        this.hasSpeech = true;
        this.speechStartedAt = Math.max(this.startedAt ?? 0, nowMs - this.minSpeechMs);
      }
      this.lastVoiceAt = nowMs;
    }
  }

  private updateNoiseFloor(rms: number, isQuiet: boolean): void {
    this.floorWindow.push(rms);
    if (this.floorWindow.length > 45) this.floorWindow.shift();

    if (isQuiet) {
      // Smoothly track ambient noise (adapts up slowly if fan/AGC rises, down quickly if room quiets)
      const alpha = rms < this.noiseFloor ? 0.18 : 0.06;
      this.noiseFloor = Math.min(0.06, Math.max(0.003, this.noiseFloor * (1 - alpha) + rms * alpha));
    } else if (this.floorWindow.length >= 20) {
      // Minimum-statistics safeguard during long turns: use 20th-percentile of recent window
      // so a steady rising fan/AGC floor can never lock the VAD open for 5-10 seconds.
      const sorted = [...this.floorWindow].sort((a, b) => a - b);
      const p20 = sorted[Math.floor(sorted.length * 0.2)] ?? this.noiseFloor;
      if (p20 > this.noiseFloor * 1.15) {
        this.noiseFloor = Math.min(0.06, this.noiseFloor * 0.94 + p20 * 0.06);
      }
    }
  }

  public step(rms: number, nowMs: number): VadAction {
    if (this.startedAt === null) this.startedAt = nowMs;
    const elapsed = nowMs - this.startedAt;

    if (elapsed >= this.maxDurationMs) {
      return this.hasSpeech ? "commit" : "no_speech";
    }

    // Asymmetric EMA: suppresses single-frame upward clicks while dropping cleanly on speech end
    if (this.smoothedRms === 0) {
      this.smoothedRms = rms;
    } else if (rms < this.smoothedRms) {
      this.smoothedRms = this.smoothedRms * 0.12 + rms * 0.88;
    } else {
      this.smoothedRms = this.smoothedRms * 0.35 + rms * 0.65;
    }
    const level = this.smoothedRms;

    if (elapsed < this.calibrationMs) {
      this.noiseSamples++;
      this.noiseSum += level;
      this.noiseFloor = Math.min(0.045, Math.max(0.003, this.noiseSum / this.noiseSamples));
      this.floorWindow.push(level);
      return "continue";
    }

    const onsetThreshold = Math.max(0.017, this.noiseFloor * 2.5);
    // Peak-relative sustain floor ensures post-speech fan/AGC hiss falls cleanly below speech
    const peakRelativeFloor = this.speechPeakRms > 0.04 ? this.speechPeakRms * 0.18 : 0;
    const sustainThreshold = Math.max(0.013, this.noiseFloor * 1.9, peakRelativeFloor);

    if (!this.hasSpeech) {
      if (level >= onsetThreshold) {
        if (this.aboveSince === null) this.aboveSince = nowMs;
        if (nowMs - this.aboveSince >= this.onsetHoldMs) {
          this.hasSpeech = true;
          this.speechStartedAt = this.aboveSince;
          this.lastVoiceAt = nowMs;
          this.speechPeakRms = level;
        }
      } else {
        this.aboveSince = null;
        this.updateNoiseFloor(level, true);
        if (elapsed >= this.noSpeechTimeoutMs) return "no_speech";
      }
      return "continue";
    }

    // Active speech tracking
    if (level >= sustainThreshold) {
      this.lastVoiceAt = nowMs;
      // Track speaker's peak volume with gentle decay so quieter trailing phrases still count
      this.speechPeakRms = Math.max(level, this.speechPeakRms * 0.992);
      this.updateNoiseFloor(level, false);
      return "continue";
    }

    // Below sustain threshold: adapt noise floor and evaluate semantic Smart-Turn silence window
    this.updateNoiseFloor(level, true);

    const speechDuration = (this.lastVoiceAt ?? nowMs) - (this.speechStartedAt ?? nowMs);
    const quietDuration = nowMs - (this.lastVoiceAt ?? nowMs);

    // If live captions literally just updated within the last 350ms, give the speaker a beat
    if (this.interimUpdatedAt > 0 && nowMs - this.interimUpdatedAt < 350) {
      return "continue";
    }

    let dynamicSilenceMs = computeSmartSilenceWindowMs(this.interimText, speechDuration, this.silenceAfterSpeechMs);
    // When browser SpeechRecognition marks the utterance final and it's not an incomplete clause,
    // hand off briskly (~950ms) instead of lingering silently.
    if (this.interimFinal && dynamicSilenceMs <= this.silenceAfterSpeechMs) {
      dynamicSilenceMs = Math.min(dynamicSilenceMs, 950);
    }

    if (speechDuration >= this.minSpeechMs && quietDuration >= dynamicSilenceMs) {
      return "commit";
    }

    // Safety guard: if someone made a tiny non-speech click/thump (< minSpeechMs) and then went
    // completely silent for 4s, reset back to waiting instead of hanging forever.
    if (speechDuration < this.minSpeechMs && quietDuration >= 3500) {
      this.hasSpeech = false;
      this.aboveSince = null;
      this.speechStartedAt = null;
      this.lastVoiceAt = null;
      this.speechPeakRms = 0;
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
  private playbackTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private resolveActive: ((outcome: PlaybackOutcome) => void) | null = null;

  private clearPlaybackTimer(): void {
    if (this.playbackTimer !== null) {
      clearTimeout(this.playbackTimer);
      this.playbackTimer = null;
    }
  }

  /**
   * Call synchronously inside a user click/tap handler to unlock Web Audio on iOS Safari & Chrome.
   * Recreates the AudioContext if iOS transitioned it to `"interrupted"` while backgrounded.
   */
  public unlock(): void {
    const Ctor = getAudioContextCtor();
    if (!Ctor) return;
    try {
      const state = this.ctx?.state as string | undefined;
      if (!this.ctx || state === "closed" || state === "interrupted") {
        if (this.ctx && state !== "closed") {
          void this.ctx.close().catch(() => {});
        }
        this.ctx = new Ctor();
      }
      if (this.ctx.state !== "running") {
        void this.ctx.resume().catch(() => {});
      }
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
    this.clearPlaybackTimer();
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
        const ctxState = this.ctx?.state as string | undefined;
        if (!this.ctx || ctxState === "closed" || ctxState === "interrupted") {
          if (this.ctx && ctxState !== "closed") {
            void this.ctx.close().catch(() => {});
          }
          this.ctx = new Ctor();
        }
        if (this.ctx.state !== "running") {
          const resumed = await Promise.race([
            this.ctx
              .resume()
              .then(() => true)
              .catch(() => false),
            new Promise<boolean>((r) => setTimeout(() => r(false), 900)),
          ]);
          if (!resumed) throw new Error("AudioContext resume timed out");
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

          const done = () => {
            this.clearPlaybackTimer();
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

          source.onended = done;
          // Watchdog guarantees speaking never hangs if OS audio focus interrupts onended
          const expectedMs = Math.min(45_000, Math.max(2_500, Math.ceil(decoded.duration * 1000) + 2_500));
          this.playbackTimer = setTimeout(() => {
            try {
              source.stop();
            } catch {
              // Already stopped
            }
            done();
          }, expectedMs);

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
          this.clearPlaybackTimer();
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

        const armAudioWatchdog = (ms: number) => {
          this.clearPlaybackTimer();
          this.playbackTimer = setTimeout(() => {
            try {
              audio.pause();
            } catch {
              // Ignore
            }
            cleanup(token === this.generation ? "completed" : "interrupted");
          }, ms);
        };

        audio.onloadedmetadata = () => {
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            armAudioWatchdog(Math.min(45_000, Math.ceil(audio.duration * 1000) + 2_500));
          }
        };
        audio.onended = () => cleanup(token === this.generation ? "completed" : "interrupted");
        audio.onerror = () => cleanup("error");
        armAudioWatchdog(30_000);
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
          this.clearPlaybackTimer();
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
        // Watchdog protects against Chrome/Safari silently dropping speechSynthesis onend
        const speechBudgetMs = Math.min(35_000, Math.max(8_000, text.length * 115 + 4_000));
        this.playbackTimer = setTimeout(() => {
          try {
            window.speechSynthesis.cancel();
          } catch {
            // Ignore
          }
          finish(token === this.generation ? "completed" : "interrupted");
        }, speechBudgetMs);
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
 * Starts a full-featured voice capture turn using `MediaRecorder` + Telephony Speech-Band
 * (280–3400 Hz) adaptive VAD + Semantic Smart-Turn endpointing, plus passive live captions.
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
  let stopWatchdog: ReturnType<typeof setTimeout> | undefined;
  let captionSession: BrowserRecognition | null = null;
  let latestInterim = "";
  let activeVad: AdaptiveVad | null = null;
  let settledStop = false;

  // Create & resume monitor AudioContext SYNCHRONOUSLY inside the user tap gesture
  // BEFORE awaiting getUserMedia — prevents iOS/Android from suspending the analyser
  // after returning from background!
  const EarlyAudioCtxCtor = getAudioContextCtor();
  if (EarlyAudioCtxCtor) {
    try {
      const ctx = new EarlyAudioCtxCtor();
      monitorCtx = ctx;
      if (ctx.state !== "running") {
        void ctx.resume().catch(() => {});
      }
    } catch {
      monitorCtx = null;
    }
  }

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
    clearTimeout(stopWatchdog);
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
        stopWatchdog = setTimeout(() => {
          if (settledStop || aborted) return;
          settledStop = true;
          cleanupMedia();
          callbacks.onNoSpeech();
        }, 2000);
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
        const arr = Array.from(results);
        const text = arr
          .map((r) => r[0].transcript)
          .join(" ")
          .trim();
        const allFinal = arr.length > 0 && arr.every((r) => r.isFinal);
        if (text) {
          latestInterim = text;
          activeVad?.updateInterim(text, performance.now(), allFinal);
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

  const waitForUnmutedTrack = async (track: MediaStreamTrack, timeoutMs = 750): Promise<boolean> => {
    if (track.readyState !== "live") return false;
    if (!track.muted) return true;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        track.removeEventListener("unmute", onUnmute);
        track.removeEventListener("ended", onEnded);
        resolve(ok);
      };
      const onUnmute = () => done(true);
      const onEnded = () => done(false);
      const timer = setTimeout(() => done(track.readyState === "live" && !track.muted), timeoutMs);
      track.addEventListener("unmute", onUnmute);
      track.addEventListener("ended", onEnded);
    });
  };

  const requestFreshStream = async (plain = false): Promise<MediaStream> => {
    if (plain) {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    }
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

  const acquireMic = async (): Promise<MediaStream> => {
    const first = await requestFreshStream(false);
    const firstTrack = first.getAudioTracks()[0];
    // After returning from mobile background, the OS can hand back an ended or muted track
    // on the first getUserMedia call. Wait briefly for hardware unmute or re-acquire fresh.
    if (firstTrack && (firstTrack.readyState === "ended" || firstTrack.muted)) {
      const becameLive = await waitForUnmutedTrack(firstTrack, 750);
      if (!becameLive && !aborted) {
        for (const t of first.getTracks()) t.stop();
        return await requestFreshStream(true);
      }
    }
    return first;
  };

  void acquireMic()
    .then((micStream) => {
      if (aborted) {
        for (const t of micStream.getTracks()) t.stop();
        return;
      }
      stream = micStream;
      const primaryTrack = micStream.getAudioTracks()[0];
      if (primaryTrack) {
        primaryTrack.addEventListener(
          "ended",
          () => {
            if (!aborted && !finishing) {
              finishNow();
            }
          },
          { once: true },
        );
      }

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
          if (settledStop) return;
          settledStop = true;
          const capturedType = rec.mimeType || mimeType || "";
          const capturedInterim = latestInterim;
          const wasNoSpeech = commitAsNoSpeech;
          cleanupMedia();
          if (aborted) return;
          if (wasNoSpeech && !capturedInterim.trim()) {
            callbacks.onNoSpeech();
            return;
          }
          const blob = new Blob(pieces, { type: capturedType });
          if (!blob.size && !capturedInterim.trim()) {
            callbacks.onNoSpeech();
            return;
          }
          callbacks.onCaptured(blob, capturedInterim);
        };

        rec.start(250);
        callbacks.onStarted();

        maxTimer = setTimeout(() => {
          finishNow();
        }, 30000);

        // Speech-band (280–3400 Hz) DSP chain -> Analyser -> AdaptiveVad + Smart Turn
        const Ctor = getAudioContextCtor();
        if (Ctor) {
          try {
            const existingState = monitorCtx?.state as string | undefined;
            if (!monitorCtx || existingState === "closed" || existingState === "interrupted") {
              if (monitorCtx && existingState !== "closed") {
                void monitorCtx.close().catch(() => {});
              }
              monitorCtx = new Ctor();
            }
            const ctx = monitorCtx;
            if (ctx.state !== "running") {
              void ctx.resume().catch(() => {});
            }
            const source = ctx.createMediaStreamSource(micStream);
            const highpass = ctx.createBiquadFilter();
            highpass.type = "highpass";
            highpass.frequency.value = 280;
            highpass.Q.value = 0.7;

            const lowpass = ctx.createBiquadFilter();
            lowpass.type = "lowpass";
            lowpass.frequency.value = 3400;
            lowpass.Q.value = 0.7;

            const analyser = ctx.createAnalyser();
            analyser.fftSize = 1024;
            analyser.smoothingTimeConstant = 0.55;

            source.connect(highpass);
            highpass.connect(lowpass);
            lowpass.connect(analyser);

            const samples = new Uint8Array(analyser.fftSize);
            const vad = new AdaptiveVad({
              noSpeechTimeoutMs: callbacks.noSpeechTimeoutMs ?? 12000,
              silenceAfterSpeechMs: callbacks.silenceAfterSpeechMs ?? 1400,
              maxDurationMs: 29500,
            });
            activeVad = vad;
            startPassiveCaptions();
            const autoVad = callbacks.autoVad !== false;

            const tick = (now: number) => {
              if (aborted || finishing) return;
              // If iOS/Android suspended the monitor AudioContext despite gesture unlock,
              // keep trying to resume and never falsely trigger RMS-only no_speech abort.
              const ctxRunning = ctx.state === "running";
              if (!ctxRunning) {
                void ctx.resume().catch(() => {});
              }
              analyser.getByteTimeDomainData(samples);
              const rms = ctxRunning ? computeRmsFromTimeDomain(samples) : 0;
              callbacks.onLevel(Math.min(1, rms * 5.8));

              if (autoVad && (ctxRunning || vad.speaking)) {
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
            startPassiveCaptions();
          }
        } else {
          startPassiveCaptions();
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
