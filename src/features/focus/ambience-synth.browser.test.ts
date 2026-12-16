import { describe, expect, it } from "vitest";
import { synthesizeAmbienceBuffer } from "./ambience-synth";
import type { AmbienceSoundId } from "./types";

describe("Phase 8B — Procedural ambient audio synthesizer (browser Web Audio)", () => {
  it("synthesizes bounded, click-free, NaN-free seamless stereo loops for all soundscapes", async () => {
    const offline = new OfflineAudioContext(2, 44100, 44100);
    const sounds: AmbienceSoundId[] = ["rain", "brown", "fireplace", "forest"];

    for (const sound of sounds) {
      const t0 = performance.now();
      const buffer = synthesizeAmbienceBuffer(offline as unknown as AudioContext, sound);
      const elapsedMs = performance.now() - t0;

      expect(buffer.numberOfChannels).toBe(2);
      expect(buffer.length).toBeGreaterThanOrEqual(44100 * 5);
      // Fast on-device generation (must remain responsive)
      expect(elapsedMs).toBeLessThan(1500);

      for (let ch = 0; ch < 2; ch++) {
        const data = buffer.getChannelData(ch);
        let maxAbs = 0;
        let rmsSum = 0;
        let nonFinite = 0;
        for (let i = 0; i < data.length; i++) {
          const sample = data[i];
          if (!Number.isFinite(sample)) nonFinite++;
          const a = Math.abs(sample);
          if (a > maxAbs) maxAbs = a;
          rmsSum += sample * sample;
        }
        expect(nonFinite).toBe(0);
        // Audible energy without clipping (normalized to ~0.46 peak)
        const rms = Math.sqrt(rmsSum / data.length);
        expect(maxAbs).toBeLessThanOrEqual(0.5);
        expect(maxAbs).toBeGreaterThan(0.1);
        expect(rms).toBeGreaterThan(0.01);

        // Seam continuity: jump between last sample and first sample must be tiny
        const seamDelta = Math.abs(data[data.length - 1] - data[0]);
        expect(seamDelta).toBeLessThan(0.25);
      }
    }
  });
});
