import { BitReader } from "./bits.js";
import { MediaError } from "./errors.js";

export interface AacConfig {
  /** The raw AudioSpecificConfig, copied byte-for-byte into esds. */
  raw: Buffer;
  /** The first signalled audio object type (5 / 29 for hierarchical SBR / PS). */
  objectType: number;
  /** The core codec's audio object type (differs from `objectType` for hierarchical SBR / PS). */
  coreObjectType: number;
  /** Core sampling rate: the rate of the AAC core, used for fMP4 timing. */
  sampleRate: number;
  /** Output rate: the SBR extension rate when SBR is signalled, else the core rate. */
  outputSampleRate: number;
  /** channelConfiguration from the ASC (0 = defined by a PCE). */
  channelConfig: number;
  /** Output channel count: 2 with PS, else from the channel configuration (PCE falls back to 2). */
  channels: number;
  /** Core samples per access unit: 960 when frameLengthFlag = 1, else 1024. */
  samplesPerFrame: number;
  sbr: boolean;
  ps: boolean;
}

const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const CHANNELS = [2, 1, 2, 3, 4, 5, 6, 8]; // index 0 (PCE) falls back to 2
/** Object types with a GASpecificConfig (ISO/IEC 14496-3 1.6.2.1). */
const GA_TYPES = new Set([1, 2, 3, 4, 6, 7, 17, 19, 20, 21, 22, 23]);

function audioObjectType(r: BitReader): number {
  const t = r.u(5);
  return t === 31 ? 32 + r.u(6) : t;
}

function samplingFrequency(r: BitReader): number {
  const idx = r.u(4);
  const rate = idx === 15 ? r.u(24) : idx < SAMPLE_RATES.length ? SAMPLE_RATES[idx]! : 0;
  if (rate <= 0) throw new MediaError("malformed_tag");
  return rate;
}

/** Parses an AudioSpecificConfig (ISO/IEC 14496-3 1.6.2.1, 4.4.1), including explicit SBR / PS signalling. */
export function parseAudioSpecificConfig(raw: Buffer): AacConfig {
  if (raw.length < 2) throw new MediaError("malformed_tag");
  const r = new BitReader(raw);
  const objectType = audioObjectType(r);
  const sampleRate = samplingFrequency(r);
  const channelConfig = r.u(4);
  let coreObjectType = objectType;
  let outputSampleRate = sampleRate;
  let sbr = false;
  let ps = false;
  let hierarchical = false;
  if (objectType === 5 || objectType === 29) {
    hierarchical = true;
    sbr = true;
    ps = objectType === 29;
    outputSampleRate = samplingFrequency(r);
    coreObjectType = audioObjectType(r);
    if (coreObjectType === 22) r.u(4); // extensionChannelConfiguration
  }
  let samplesPerFrame = 1024;
  if (GA_TYPES.has(coreObjectType)) {
    // GASpecificConfig (4.4.1)
    if (r.bit() === 1) samplesPerFrame = 960; // frameLengthFlag
    if (r.bit() === 1) r.u(14); // dependsOnCoreCoder -> coreCoderDelay
    const extensionFlag = r.bit();
    // channelConfig 0: the program_config_element follows; it is not parsed (extensions are not searched then).
    if (channelConfig !== 0) {
      if (coreObjectType === 6 || coreObjectType === 20) r.u(3); // layerNr
      if (extensionFlag === 1) {
        if (coreObjectType === 22) r.u(16); // numOfSubFrame (5) + layer_length (11)
        if (coreObjectType === 17 || coreObjectType === 19 || coreObjectType === 20 || coreObjectType === 23) r.u(3); // resilience flags
        r.bit(); // extensionFlag3
      }
    }
  }
  // Backward-compatible SBR / PS signalling after an AAC-LC core.
  if (coreObjectType === 2 && !hierarchical && channelConfig !== 0 && r.remaining() >= 16) {
    if (r.u(11) === 0x2b7 && audioObjectType(r) === 5) {
      sbr = r.bit() === 1;
      if (sbr) {
        outputSampleRate = samplingFrequency(r);
        if (r.remaining() >= 12 && r.u(11) === 0x548) ps = r.bit() === 1;
      }
    }
  }
  const channels = ps ? 2 : channelConfig <= 7 ? CHANNELS[channelConfig]! : 2;
  return { raw: Buffer.from(raw), objectType, coreObjectType, sampleRate, outputSampleRate, channelConfig, channels, samplesPerFrame, sbr, ps };
}
