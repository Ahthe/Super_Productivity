import type { AmbienceSoundId } from "./types";

/**
 * Original procedural Web Audio synthesizer for Phase 8B ambient soundscapes.
 *
 * Audio Provenance:
 * - 100% original mathematical synthesis generated on-device via Web Audio API.
 * - Zero third-party recordings, zero unlicensed samples, zero network fetches,
 *   100% offline-ready, and lazy-loaded only when the user explicitly plays audio.
 *
 * Seamless Looping:
 * - Each sound generates (durationSec + crossfadeSec) of stereo audio and folds
 *   the trailing crossfade window back into the opening window with equal-power
 *   cos/sin weighting, guaranteeing mathematically click-free looping.
 */

const LOOP_SECONDS = 10;
const CROSSFADE_SECONDS = 1.5;

function createSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function foldSeamlessLoop(raw: Float32Array, loopSamples: number, fadeSamples: number): Float32Array {
  const out = new Float32Array(loopSamples);
  for (let i = 0; i < loopSamples; i++) {
    out[i] = raw[i];
  }
  for (let i = 0; i < fadeSamples; i++) {
    const t = i / fadeSamples;
    const fadeIn = Math.sin(t * Math.PI * 0.5);
    const fadeOut = Math.cos(t * Math.PI * 0.5);
    out[i] = raw[i] * fadeIn + raw[loopSamples + i] * fadeOut;
  }
  return out;
}

function normalizeHeadroom(channels: Float32Array[], targetPeak = 0.46): void {
  let maxAbs = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > maxAbs) maxAbs = a;
    }
  }
  if (maxAbs < 1e-6) return;
  const scale = targetPeak / maxAbs;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      ch[i] *= scale;
    }
  }
}

function generateRainChannel(totalSamples: number, sampleRate: number, seed: number): Float32Array {
  const rand = createSeededRng(seed);
  const out = new Float32Array(totalSamples);
  // Paul Kellet pink-noise approximation + warm low-pass for steady rainfall bed
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  let lp = 0;
  let dropEnv = 0;
  let dropOsc = 0;
  let dropFreq = 1200;
  const lpAlpha = Math.min(0.45, (2 * Math.PI * 2400) / sampleRate);

  for (let i = 0; i < totalSamples; i++) {
    const white = rand() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
    b6 = white * 0.115926;

    // Gentle high-frequency taming so rainfall sounds soft, never harsh hiss
    lp += lpAlpha * (pink - lp);

    // Subtle organic raindrop micro-impulses
    if (rand() < 0.00045) {
      dropEnv = 0.14 + rand() * 0.16;
      dropFreq = 900 + rand() * 1400;
    }
    dropOsc += (2 * Math.PI * dropFreq) / sampleRate;
    const drop = Math.sin(dropOsc) * dropEnv;
    dropEnv *= 0.992;

    // Very slow natural rain density breath (0.18 Hz)
    const swell = 0.88 + 0.12 * Math.sin((2 * Math.PI * 0.2 * i) / sampleRate + seed);
    out[i] = (lp * 0.85 + pink * 0.15) * swell + drop * 0.35;
  }
  return out;
}

function generateBrownChannel(totalSamples: number, sampleRate: number, seed: number): Float32Array {
  const rand = createSeededRng(seed);
  const out = new Float32Array(totalSamples);
  let last = 0;
  let lp = 0;
  const lpAlpha = Math.min(0.25, (2 * Math.PI * 460) / sampleRate);

  for (let i = 0; i < totalSamples; i++) {
    const white = rand() * 2 - 1;
    // Leaky integrator prevents DC drift while producing rich warm brown noise
    last = (last + 0.025 * white) * 0.996;
    lp += lpAlpha * (last - lp);
    out[i] = lp;
  }
  return out;
}

function generateFireplaceChannel(totalSamples: number, sampleRate: number, seed: number): Float32Array {
  const rand = createSeededRng(seed);
  const out = new Float32Array(totalSamples);
  let rumble = 0;
  let lp = 0;
  let crackle = 0;
  let crackleLp = 0;
  const rumbleAlpha = Math.min(0.12, (2 * Math.PI * 190) / sampleRate);
  const crackleAlpha = Math.min(0.55, (2 * Math.PI * 3200) / sampleRate);

  for (let i = 0; i < totalSamples; i++) {
    const white = rand() * 2 - 1;
    rumble = (rumble + 0.02 * white) * 0.995;
    lp += rumbleAlpha * (rumble - lp);

    const flameSwell =
      0.78 +
      0.14 * Math.sin((2 * Math.PI * 0.3 * i) / sampleRate + seed) +
      0.08 * Math.sin((2 * Math.PI * 0.7 * i) / sampleRate + seed * 1.7);

    // Sparse delicate warm hearth crackles
    if (rand() < 0.00028) {
      crackle = (rand() > 0.5 ? 1 : -1) * (0.25 + rand() * 0.45);
    }
    crackleLp += crackleAlpha * (crackle - crackleLp);
    crackle *= 0.93;

    out[i] = lp * 1.35 * flameSwell + crackleLp * 0.28;
  }
  return out;
}

function generateForestChannel(totalSamples: number, sampleRate: number, seed: number): Float32Array {
  const rand = createSeededRng(seed);
  const out = new Float32Array(totalSamples);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let lp = 0;
  let hp = 0;
  let prev = 0;
  const lpAlpha = Math.min(0.3, (2 * Math.PI * 1150) / sampleRate);
  const hpAlpha = 0.985;

  for (let i = 0; i < totalSamples; i++) {
    const white = rand() * 2 - 1;
    b0 = 0.99765 * b0 + white * 0.099046;
    b1 = 0.96300 * b1 + white * 0.2965164;
    b2 = 0.57000 * b2 + white * 1.0526913;
    const pink = (b0 + b1 + b2 + white * 0.1848) * 0.14;

    // Bandpass wind-through-canopy shaping
    lp += lpAlpha * (pink - lp);
    hp = hpAlpha * (hp + lp - prev);
    prev = lp;

    // Slow stereo breeze swells (aligned to loop period so crossfade stays seamless)
    const breeze =
      0.62 +
      0.24 * Math.sin((2 * Math.PI * 0.1 * i) / sampleRate + seed) +
      0.14 * Math.sin((2 * Math.PI * 0.3 * i) / sampleRate + seed * 2.1);

    out[i] = hp * breeze;
  }
  return out;
}

function generateRainFireChannel(totalSamples: number, sampleRate: number, seed: number): Float32Array {
  const rain = generateRainChannel(totalSamples, sampleRate, seed + 17);
  const fire = generateFireplaceChannel(totalSamples, sampleRate, seed + 211);
  const out = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    // Cozy cabin balance: soft steady rainfall outside + warm hearth crackle inside
    out[i] = rain[i] * 0.64 + fire[i] * 0.78;
  }
  return out;
}

export function synthesizeAmbienceBuffer(ctx: AudioContext, sound: AmbienceSoundId): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44100;
  const loopSamples = Math.floor(LOOP_SECONDS * sampleRate);
  const fadeSamples = Math.floor(CROSSFADE_SECONDS * sampleRate);
  const totalSamples = loopSamples + fadeSamples;

  const generator = {
    rain: generateRainChannel,
    rain_fire: generateRainFireChannel,
    brown: generateBrownChannel,
    fireplace: generateFireplaceChannel,
    forest: generateForestChannel,
  }[sound];

  const seedBase = { rain: 101, rain_fire: 505, brown: 202, fireplace: 303, forest: 404 }[sound];
  const rawLeft = generator(totalSamples, sampleRate, seedBase);
  const rawRight = generator(totalSamples, sampleRate, seedBase + 997);

  const left = foldSeamlessLoop(rawLeft, loopSamples, fadeSamples);
  const right = foldSeamlessLoop(rawRight, loopSamples, fadeSamples);
  normalizeHeadroom([left, right], 0.46);

  const buffer = ctx.createBuffer(2, loopSamples, sampleRate);
  buffer.copyToChannel(left as Float32Array<ArrayBuffer>, 0);
  buffer.copyToChannel(right as Float32Array<ArrayBuffer>, 1);
  return buffer;
}
