// ============================================================================
// Audio normalization, validation, silence check, and MP4/AAC -> ADTS converter
// for the `mew-capture` Supabase Edge Function.
//
// Supported browser & client inputs:
// - WebM / Opus: `audio/webm`, `audio/webm;codecs=opus` -> `audio/webm`
// - OGG / Opus:  `audio/ogg`,  `audio/ogg;codecs=opus`  -> `audio/ogg`
// - MP4 / AAC:   `audio/mp4`,  `audio/mp4;codecs=mp4a.40.2`, `audio/m4a`, `audio/x-m4a`
//                -> converts AAC elementary stream to raw ADTS `audio/aac` when possible,
//                   otherwise forwards as `audio/m4a`
// - Raw AAC:     `audio/aac`,  `audio/x-aac`            -> `audio/aac`
// - WAV / PCM:   `audio/wav`,  `audio/x-wav`, `audio/wave` -> `audio/wav`
//
// No audio bytes or transcripts are ever logged or written to disk.
// ============================================================================

export const MAX_AUDIO_BYTES = 2.5 * 1024 * 1024; // 2.5 MiB decoded audio cap
export const MIN_AUDIO_BYTES = 44; // Minimum valid container/header size

export type PreparedAudio = {
  bytes: Uint8Array;
  base64: string;
  mimeType: "audio/webm" | "audio/ogg" | "audio/aac" | "audio/m4a" | "audio/wav";
  convertedFrom?: string;
  isLikelySilence: boolean;
};

export type AudioErrorCode =
  | "UNSUPPORTED_MEDIA_TYPE"
  | "INVALID_AUDIO"
  | "PAYLOAD_TOO_LARGE";

export class AudioPreparationError extends Error {
  public readonly code: AudioErrorCode;
  public readonly status: number;

  constructor(code: AudioErrorCode, status: number, message: string) {
    super(message);
    this.name = "AudioPreparationError";
    this.code = code;
    this.status = status;
  }
}

const ALLOWED_BASE_MIMES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/aac",
  "audio/x-aac",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
]);

export function parseMimeBase(rawMime: string): string {
  return rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function decodeBase64Bounded(rawBase64: string, maxBytes = MAX_AUDIO_BYTES): Uint8Array {
  const cleaned = rawBase64.replace(/\s+/g, "");
  if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new AudioPreparationError("INVALID_AUDIO", 400, "Audio payload is not valid base64.");
  }
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - (cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0);
  if (estimatedBytes > maxBytes) {
    throw new AudioPreparationError(
      "PAYLOAD_TOO_LARGE",
      413,
      `Audio exceeds the maximum allowed size of ${Math.floor(maxBytes / (1024 * 1024) * 10) / 10} MB.`,
    );
  }
  let binary: string;
  try {
    binary = atob(cleaned);
  } catch {
    throw new AudioPreparationError("INVALID_AUDIO", 400, "Audio payload could not be decoded.");
  }
  if (binary.length > maxBytes) {
    throw new AudioPreparationError("PAYLOAD_TOO_LARGE", 413, "Audio exceeds maximum allowed size.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    let chunkStr = "";
    for (let j = 0; j < slice.length; j++) {
      chunkStr += String.fromCharCode(slice[j]);
    }
    parts.push(chunkStr);
  }
  return btoa(parts.join(""));
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > bytes.length) return "";
  let out = "";
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function isWebmMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  );
}

function isOggMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && readAscii(bytes, 0, 4) === "OggS";
}

function isWavMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 44 &&
    readAscii(bytes, 0, 4) === "RIFF" &&
    readAscii(bytes, 8, 4) === "WAVE"
  );
}

function isMp4Magic(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && readAscii(bytes, 4, 4) === "ftyp";
}

function isAdtsAacMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 7 && bytes[0] === 0xff && (bytes[1] & 0xf0) === 0xf0;
}

/**
 * Checks whether a 16-bit PCM WAV buffer is effectively silent (peak amplitude
 * below ~-48 dBFS). Returns false for compressed/non-16-bit WAV so we never
 * falsely discard valid speech.
 */
export function isSilentPcmWav(bytes: Uint8Array): boolean {
  if (!isWavMagic(bytes)) return false;
  let offset = 12;
  let audioFormat = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataLength = 0;

  while (offset + 8 <= bytes.length) {
    const chunkId = readAscii(bytes, offset, 4);
    const chunkSize = readU32LE(bytes, offset + 4);
    const bodyOffset = offset + 8;
    if (chunkId === "fmt " && chunkSize >= 16 && bodyOffset + 16 <= bytes.length) {
      audioFormat = readU16LE(bytes, bodyOffset);
      bitsPerSample = readU16LE(bytes, bodyOffset + 14);
    } else if (chunkId === "data") {
      dataStart = bodyOffset;
      dataLength = Math.min(chunkSize, bytes.length - bodyOffset);
      break;
    }
    offset = bodyOffset + chunkSize + (chunkSize % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || dataStart < 0) return false;
  if (dataLength < 2) return true;

  const SILENCE_PEAK_THRESHOLD = 130; // ~ -48 dBFS on 16-bit signed PCM (-32768..32767)
  let peak = 0;
  for (let i = dataStart; i + 1 < dataStart + dataLength; i += 2) {
    let sample = bytes[i] | (bytes[i + 1] << 8);
    if (sample >= 0x8000) sample -= 0x10000;
    const abs = sample < 0 ? -sample : sample;
    if (abs > peak) {
      peak = abs;
      if (peak >= SILENCE_PEAK_THRESHOLD) return false;
    }
  }
  return true;
}

// ============================================================================
// Pure-TypeScript MP4/M4A (ISO BMFF) -> Raw ADTS AAC converter
// Allows browser `audio/mp4` (Safari/iOS MediaRecorder AAC) to be converted
// cleanly into raw `audio/aac` (ADTS) with zero external binaries.
// ============================================================================

type Mp4Box = { type: string; start: number; dataStart: number; end: number };

function iterBoxes(bytes: Uint8Array, start: number, end: number): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    const size32 = readU32BE(bytes, pos);
    const type = readAscii(bytes, pos + 4, 4);
    let headerSize = 8;
    let size = size32;
    if (size32 === 1) {
      if (pos + 16 > end) break;
      const hi = readU32BE(bytes, pos + 8);
      const lo = readU32BE(bytes, pos + 12);
      size = hi * 0x100000000 + lo;
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, start: pos, dataStart: pos + headerSize, end: pos + size });
    pos += size;
  }
  return boxes;
}

function findBox(bytes: Uint8Array, start: number, end: number, type: string): Mp4Box | null {
  for (const b of iterBoxes(bytes, start, end)) {
    if (b.type === type) return b;
  }
  return null;
}

function parseAudioSpecificConfigFromEsds(bytes: Uint8Array, start: number, end: number): {
  profile: number;
  freqIndex: number;
  channelConfig: number;
} | null {
  // Scan inside esds fullbox payload (skip 4-byte version/flags) for DecoderSpecificInfo tag 0x05
  let pos = start + 4;
  while (pos + 4 <= end) {
    if (bytes[pos] === 0x05) {
      pos++;
      // Read ISO 14496-1 expandable length
      let len = 0;
      let count = 0;
      while (pos < end && count < 4) {
        const b = bytes[pos++];
        len = (len << 7) | (b & 0x7f);
        count++;
        if ((b & 0x80) === 0) break;
      }
      if (len >= 2 && pos + 2 <= end) {
        const b0 = bytes[pos];
        const b1 = bytes[pos + 1];
        const audioObjectType = (b0 >>> 3) & 0x1f;
        const freqIndex = ((b0 & 0x07) << 1) | ((b1 >>> 7) & 0x01);
        const channelConfig = (b1 >>> 3) & 0x0f;
        if (audioObjectType >= 1 && audioObjectType <= 4 && freqIndex <= 12 && channelConfig >= 1 && channelConfig <= 7) {
          return { profile: audioObjectType - 1, freqIndex, channelConfig };
        }
      }
      return null;
    }
    pos++;
  }
  return null;
}

/**
 * Extracts raw AAC frames from an ISO BMFF (`audio/mp4` / `audio/m4a`) container
 * and wraps each frame with a 7-byte ADTS header. Returns `null` if the MP4
 * does not contain a standard single-chunk/multi-chunk AAC (`mp4a`) track.
 */
export function extractAdtsAacFromMp4(bytes: Uint8Array): Uint8Array | null {
  if (!isMp4Magic(bytes)) return null;
  const moov = findBox(bytes, 0, bytes.length, "moov");
  if (!moov) return null;

  for (const trak of iterBoxes(bytes, moov.dataStart, moov.end)) {
    if (trak.type !== "trak") continue;
    const mdia = findBox(bytes, trak.dataStart, trak.end, "mdia");
    if (!mdia) continue;
    const minf = findBox(bytes, mdia.dataStart, mdia.end, "minf");
    if (!minf) continue;
    const stbl = findBox(bytes, minf.dataStart, minf.end, "stbl");
    if (!stbl) continue;

    const stsd = findBox(bytes, stbl.dataStart, stbl.end, "stsd");
    const stsz = findBox(bytes, stbl.dataStart, stbl.end, "stsz");
    const stsc = findBox(bytes, stbl.dataStart, stbl.end, "stsc");
    const stco = findBox(bytes, stbl.dataStart, stbl.end, "stco");
    if (!stsd || !stsz || !stsc || !stco) continue;

    // stsd fullbox: 4 version/flags + 4 entry_count, then sample entry boxes
    const mp4a = findBox(bytes, stsd.dataStart + 8, stsd.end, "mp4a");
    if (!mp4a) continue;
    // AudioSampleEntry header is 28 bytes after box header
    const esds = findBox(bytes, mp4a.dataStart + 28, mp4a.end, "esds");
    if (!esds) continue;
    const asc = parseAudioSpecificConfigFromEsds(bytes, esds.dataStart, esds.end);
    if (!asc) continue;

    // Parse stsz (sample sizes)
    if (stsz.dataStart + 12 > stsz.end) continue;
    const defaultSampleSize = readU32BE(bytes, stsz.dataStart + 4);
    const sampleCount = readU32BE(bytes, stsz.dataStart + 8);
    if (sampleCount === 0 || sampleCount > 50_000) continue;
    const sampleSizes = new Uint32Array(sampleCount);
    if (defaultSampleSize > 0) {
      sampleSizes.fill(defaultSampleSize);
    } else {
      if (stsz.dataStart + 12 + sampleCount * 4 > stsz.end) continue;
      for (let i = 0; i < sampleCount; i++) {
        sampleSizes[i] = readU32BE(bytes, stsz.dataStart + 12 + i * 4);
      }
    }

    // Parse stco (chunk offsets)
    if (stco.dataStart + 8 > stco.end) continue;
    const chunkCount = readU32BE(bytes, stco.dataStart + 4);
    if (chunkCount === 0 || stco.dataStart + 8 + chunkCount * 4 > stco.end) continue;
    const chunkOffsets = new Uint32Array(chunkCount);
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets[i] = readU32BE(bytes, stco.dataStart + 8 + i * 4);
    }

    // Parse stsc (sample-to-chunk table)
    if (stsc.dataStart + 8 > stsc.end) continue;
    const stscCount = readU32BE(bytes, stsc.dataStart + 4);
    if (stscCount === 0 || stsc.dataStart + 8 + stscCount * 12 > stsc.end) continue;
    const runs: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
    for (let i = 0; i < stscCount; i++) {
      const base = stsc.dataStart + 8 + i * 12;
      runs.push({
        firstChunk: readU32BE(bytes, base),
        samplesPerChunk: readU32BE(bytes, base + 4),
      });
    }

    // Compute total ADTS output size
    let totalOut = 0;
    for (let i = 0; i < sampleCount; i++) {
      if (sampleSizes[i] === 0 || sampleSizes[i] + 7 > 0x1fff) return null;
      totalOut += sampleSizes[i] + 7;
    }
    if (totalOut > MAX_AUDIO_BYTES) return null;

    const out = new Uint8Array(totalOut);
    let outPos = 0;
    let sampleIdx = 0;
    for (let chunkIdx = 0; chunkIdx < chunkCount && sampleIdx < sampleCount; chunkIdx++) {
      const chunkNum1 = chunkIdx + 1;
      let samplesInChunk = runs[0].samplesPerChunk;
      for (let r = 0; r < runs.length; r++) {
        if (runs[r].firstChunk <= chunkNum1) samplesInChunk = runs[r].samplesPerChunk;
        else break;
      }
      let offset = chunkOffsets[chunkIdx];
      for (let s = 0; s < samplesInChunk && sampleIdx < sampleCount; s++, sampleIdx++) {
        const frameSize = sampleSizes[sampleIdx];
        if (offset + frameSize > bytes.length) return null;
        const adtsLen = frameSize + 7;
        out[outPos] = 0xff;
        out[outPos + 1] = 0xf1; // MPEG-4, Layer 0, no CRC
        out[outPos + 2] = ((asc.profile & 0x03) << 6) | ((asc.freqIndex & 0x0f) << 2) | ((asc.channelConfig >> 2) & 0x01);
        out[outPos + 3] = ((asc.channelConfig & 0x03) << 6) | ((adtsLen >> 11) & 0x03);
        out[outPos + 4] = (adtsLen >> 3) & 0xff;
        out[outPos + 5] = ((adtsLen & 0x07) << 5) | 0x1f;
        out[outPos + 6] = 0xfc;
        out.set(bytes.subarray(offset, offset + frameSize), outPos + 7);
        outPos += adtsLen;
        offset += frameSize;
      }
    }

    if (sampleIdx === sampleCount && outPos === totalOut) {
      return out;
    }
  }
  return null;
}

export function prepareAudioPayload(audioBase64: string, rawMimeType: string): PreparedAudio {
  const baseMime = parseMimeBase(rawMimeType);
  if (!ALLOWED_BASE_MIMES.has(baseMime)) {
    throw new AudioPreparationError(
      "UNSUPPORTED_MEDIA_TYPE",
      400,
      "Unsupported audio format. Use WebM/Opus, MP4/AAC, OGG/Opus, AAC, or WAV.",
    );
  }

  const decoded = decodeBase64Bounded(audioBase64);
  if (decoded.length < MIN_AUDIO_BYTES) {
    throw new AudioPreparationError("INVALID_AUDIO", 400, "Audio clip is too short or empty.");
  }

  if (baseMime === "audio/wav" || baseMime === "audio/x-wav" || baseMime === "audio/wave") {
    if (!isWavMagic(decoded)) {
      throw new AudioPreparationError("INVALID_AUDIO", 400, "Invalid WAV audio header.");
    }
    return {
      bytes: decoded,
      base64: encodeBase64(decoded),
      mimeType: "audio/wav",
      isLikelySilence: isSilentPcmWav(decoded),
    };
  }

  if (baseMime === "audio/webm") {
    if (!isWebmMagic(decoded)) {
      throw new AudioPreparationError("INVALID_AUDIO", 400, "Invalid WebM audio header.");
    }
    return {
      bytes: decoded,
      base64: encodeBase64(decoded),
      mimeType: "audio/webm",
      isLikelySilence: false,
    };
  }

  if (baseMime === "audio/ogg") {
    if (!isOggMagic(decoded)) {
      throw new AudioPreparationError("INVALID_AUDIO", 400, "Invalid OGG audio header.");
    }
    return {
      bytes: decoded,
      base64: encodeBase64(decoded),
      mimeType: "audio/ogg",
      isLikelySilence: false,
    };
  }

  if (baseMime === "audio/aac" || baseMime === "audio/x-aac") {
    if (!isAdtsAacMagic(decoded)) {
      throw new AudioPreparationError("INVALID_AUDIO", 400, "Invalid AAC audio header.");
    }
    return {
      bytes: decoded,
      base64: encodeBase64(decoded),
      mimeType: "audio/aac",
      isLikelySilence: false,
    };
  }

  // MP4 / M4A (Safari/iOS browser MediaRecorder default)
  if (!isMp4Magic(decoded)) {
    throw new AudioPreparationError("INVALID_AUDIO", 400, "Invalid MP4/M4A audio header.");
  }
  const adts = extractAdtsAacFromMp4(decoded);
  if (adts) {
    return {
      bytes: adts,
      base64: encodeBase64(adts),
      mimeType: "audio/aac",
      convertedFrom: baseMime,
      isLikelySilence: false,
    };
  }
  // Container without standard stbl/mp4a (e.g. fragmented MP4) -> Gemini natively accepts audio/m4a
  return {
    bytes: decoded,
    base64: encodeBase64(decoded),
    mimeType: "audio/m4a",
    convertedFrom: baseMime === "audio/mp4" ? "audio/mp4" : undefined,
    isLikelySilence: false,
  };
}
