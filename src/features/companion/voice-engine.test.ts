import { afterEach, describe, expect, it, vi } from "vitest";
import { AdaptiveVad, computeRmsFromTimeDomain, computeSmartSilenceWindowMs, MewVoicePlayer } from "./voice-engine";

describe("Mew Voice Engine — RMS & Adaptive VAD", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("computes accurate RMS from 8-bit unsigned time-domain PCM", () => {
    // Pure silence is centered at 128 -> RMS = 0
    const silence = new Uint8Array(256).fill(128);
    expect(computeRmsFromTimeDomain(silence)).toBe(0);

    // Full-scale square wave (0 / 255) -> RMS ≈ 1
    const loud = new Uint8Array(256);
    for (let i = 0; i < loud.length; i++) loud[i] = i % 2 === 0 ? 255 : 0;
    expect(computeRmsFromTimeDomain(loud)).toBeGreaterThan(0.95);
  });

  it("calibrates room noise floor, detects speech onset, and commits after natural silence pause", () => {
    const vad = new AdaptiveVad({
      calibrationMs: 200,
      onsetHoldMs: 80,
      minSpeechMs: 300,
      silenceAfterSpeechMs: 1200,
      noSpeechTimeoutMs: 6000,
    });

    // 0..200ms ambient room hum (0.01) -> calibrating
    expect(vad.step(0.01, 0)).toBe("continue");
    expect(vad.step(0.01, 100)).toBe("continue");
    expect(vad.step(0.01, 200)).toBe("continue");
    expect(vad.speaking).toBe(false);

    // Speech starts at 400ms (0.08 > 2.5 * 0.01) and sustains for > 300ms
    expect(vad.step(0.08, 400)).toBe("continue");
    expect(vad.step(0.09, 500)).toBe("continue");
    expect(vad.speaking).toBe(true);
    expect(vad.step(0.07, 850)).toBe("continue");

    // User pauses at 900ms — still waiting at 1800ms (900ms quiet < 1200ms)
    expect(vad.step(0.008, 1200)).toBe("continue");
    expect(vad.step(0.008, 1800)).toBe("continue");

    // At 2150ms (1300ms quiet >= 1200ms) -> auto-commits utterance!
    expect(vad.step(0.008, 2150)).toBe("commit");
  });

  it("returns no_speech cleanly when the user stays quiet past the timeout", () => {
    const vad = new AdaptiveVad({
      calibrationMs: 200,
      noSpeechTimeoutMs: 5000,
    });
    expect(vad.step(0.006, 0)).toBe("continue");
    expect(vad.step(0.006, 250)).toBe("continue");
    expect(vad.step(0.006, 3000)).toBe("continue");
    expect(vad.step(0.006, 5100)).toBe("no_speech");
    expect(vad.speaking).toBe(false);
  });

  it("detects speech via live interim captions even if OS analyser RMS stays at zero after resume", () => {
    const vad = new AdaptiveVad({
      calibrationMs: 200,
      minSpeechMs: 300,
      silenceAfterSpeechMs: 1200,
      noSpeechTimeoutMs: 5000,
    });
    expect(vad.step(0, 0)).toBe("continue");
    expect(vad.step(0, 250)).toBe("continue");
    vad.updateInterim("I ate 1800 calories today.", 600, true);
    expect(vad.speaking).toBe(true);
    expect(vad.step(0, 1700)).toBe("commit");
  });

  it("recreates interrupted AudioContext on unlock after app backgrounding", () => {
    let created = 0;
    const closed = vi.fn().mockResolvedValue(undefined);
    const resume = vi.fn().mockResolvedValue(undefined);
    class FakeAudioContext {
      state = "running";
      destination = {};
      constructor() {
        created++;
      }
      close = closed;
      resume = resume;
      createBuffer = () => ({});
      createBufferSource = () => ({ buffer: null, connect: vi.fn(), start: vi.fn() });
    }
    vi.stubGlobal("window", { AudioContext: FakeAudioContext });

    const player = new MewVoicePlayer();
    player.unlock();
    expect(created).toBe(1);

    // Simulate iOS backgrounding marking the AudioContext "interrupted"
    (player as unknown as { ctx: { state: string } }).ctx.state = "interrupted";
    player.unlock();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(created).toBe(2);
  });

  it("does not falsely commit on a tiny transient click shorter than minSpeechMs", () => {
    const vad = new AdaptiveVad({
      calibrationMs: 200,
      onsetHoldMs: 80,
      minSpeechMs: 350,
      silenceAfterSpeechMs: 1000,
      noSpeechTimeoutMs: 5000,
    });
    expect(vad.step(0.005, 0)).toBe("continue");
    expect(vad.step(0.005, 220)).toBe("continue");
    // Short 120ms burst (not full speech)
    expect(vad.step(0.09, 300)).toBe("continue");
    expect(vad.step(0.09, 400)).toBe("continue");
    // Silence afterwards should NOT commit a 100ms click
    expect(vad.step(0.005, 1600)).toBe("continue");
  });

  it("gives generous patience on mid-thought pauses and commits briskly on complete utterances", () => {
    expect(computeSmartSilenceWindowMs("Add gym tomorrow and", 2500, 1250)).toBeGreaterThanOrEqual(2200);
    expect(computeSmartSilenceWindowMs("Hey Mew", 1200, 1250)).toBeGreaterThanOrEqual(1950);
    expect(computeSmartSilenceWindowMs("Yes", 800, 1250)).toBeLessThanOrEqual(850);
    expect(computeSmartSilenceWindowMs("Add gym tomorrow at 6 AM.", 2500, 1250)).toBeLessThanOrEqual(950);
  });
});
