import { BitReader } from "./bits.js";
import { MediaError } from "./errors.js";

export interface AacConfig {
  /** The raw AudioSpecificConfig, copied byte-for-byte into esds. */
  raw: Buffer;
  objectType: number;
  sampleRate: number;
  /** channelConfiguration from the ASC (0 = defined by a PCE). */
  channelConfig: number;
}

const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** Parses an AudioSpecificConfig (ISO/IEC 14496-3 1.6.2.1). For SBR/PS signalling the core (first) rate is used. */
export function parseAudioSpecificConfig(raw: Buffer): AacConfig {
  if (raw.length < 2) throw new MediaError("malformed_tag");
  const r = new BitReader(raw);
  let objectType = r.u(5);
  if (objectType === 31) objectType = 32 + r.u(6);
  const freqIndex = r.u(4);
  let sampleRate: number;
  if (freqIndex === 15) {
    sampleRate = r.u(24);
  } else if (freqIndex < SAMPLE_RATES.length) {
    sampleRate = SAMPLE_RATES[freqIndex]!;
  } else {
    throw new MediaError("malformed_tag");
  }
  if (sampleRate <= 0) throw new MediaError("malformed_tag");
  const channelConfig = r.u(4);
  return { raw: Buffer.from(raw), objectType, sampleRate, channelConfig };
}

/** Channel count for an mp4a sample entry. */
export function channelCount(cfg: AacConfig): number {
  const table = [2, 1, 2, 3, 4, 5, 6, 8]; // index 0 (PCE) falls back to 2
  return cfg.channelConfig <= 7 ? table[cfg.channelConfig]! : 2;
}
