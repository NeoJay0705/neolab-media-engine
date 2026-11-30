import { MediaError } from "./errors.js";

/**
 * Source audio that is not AAC (E-RTMP enhanced audio `Opus`, `fLaC`, `ac-3`; design P9 D2, D18): it is only ever
 * transcoded to AAC, so the configuration is what the transcoder's Matroska input track needs (D15).
 */
export type SourceAudioCodec = "opus" | "flac" | "ac3";

export interface SourceAudioConfig {
  codec: SourceAudioCodec;
  /** Matroska CodecPrivate: the OpusHead, `fLaC` + metadata blocks (STREAMINFO first), none (empty) for AC-3. */
  raw: Buffer;
  /** Hz. Opus: 48000 (the decoder output rate; the header's input rate is informational). */
  sampleRate: number;
  channels: number;
  /** Opus: pre-skip in 48 kHz samples. */
  preSkip?: number;
  /** Opus: the OpusHead was synthesized (empty SequenceStart): a later MultichannelConfig may still change `channels`. */
  synthesized?: boolean;
}

/** libopus' default encoder look-ahead at 48 kHz (6.5 ms): used when the header is synthesized. */
const DEFAULT_PRE_SKIP = 312;

/** RFC 7845 §5.1 ID header. Magic `OpusHead`, version (major nibble 0), channels, pre-skip, rate, gain, mapping family (+ table). */
export function parseOpusHead(raw: Buffer): SourceAudioConfig {
  if (raw.length < 19 || raw.toString("latin1", 0, 8) !== "OpusHead") throw new MediaError("malformed_tag");
  if (raw[8]! >> 4 !== 0) throw new MediaError("malformed_tag"); // unsupported major version
  const channels = raw[9]!;
  if (channels < 1) throw new MediaError("malformed_tag");
  const family = raw[18]!;
  if (family === 0) {
    if (channels > 2) throw new MediaError("malformed_tag");
  } else if (raw.length < 21 + channels) {
    throw new MediaError("malformed_tag"); // stream count, coupled count, channel mapping table
  }
  return { codec: "opus", raw: Buffer.from(raw), sampleRate: 48000, channels, preSkip: raw.readUInt16LE(10) };
}

/** The OpusHead of an empty SequenceStart: mapping family 0, 1 or 2 channels (more need a real header). */
export function synthesizeOpusHead(channels: number): SourceAudioConfig {
  if (channels !== 1 && channels !== 2) throw new MediaError("unsupported_audio_config"); // > 2 channels need the mapping of a real header
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "latin1");
  head[8] = 1;
  head[9] = channels;
  head.writeUInt16LE(DEFAULT_PRE_SKIP, 10);
  head.writeUInt32LE(48000, 12);
  return { codec: "opus", raw: head, sampleRate: 48000, channels, preSkip: DEFAULT_PRE_SKIP, synthesized: true };
}

/** FLAC SequenceStart: `fLaC`, then the STREAMINFO metadata block (type 0, 34 bytes) first (FLAC format §7, §8.2). */
export function parseFlacHeader(raw: Buffer): SourceAudioConfig {
  if (raw.length < 4 + 4 + 34 || raw.toString("latin1", 0, 4) !== "fLaC") throw new MediaError("malformed_tag");
  if ((raw[4]! & 0x7f) !== 0 || raw.readUIntBE(5, 3) < 34) throw new MediaError("malformed_tag"); // STREAMINFO is the first block
  // STREAMINFO: min/max block size (2+2), min/max frame size (3+3), then 20 bits sample rate, 3 bits channels - 1, 5 bits bps - 1.
  const s = 8 + 10;
  const sampleRate = (raw[s]! << 12) | (raw[s + 1]! << 4) | (raw[s + 2]! >> 4);
  const channels = ((raw[s + 2]! >> 1) & 7) + 1;
  if (sampleRate < 1) throw new MediaError("malformed_tag");
  return { codec: "flac", raw: Buffer.from(raw), sampleRate, channels };
}

const AC3_RATES = [48000, 44100, 32000];
/** Channels of `acmod` without the LFE: 1+1 (dual mono), 1/0, 2/0, 3/0, 2/1, 3/1, 2/2, 3/2. */
const AC3_ACMOD_CHANNELS = [2, 1, 2, 3, 3, 4, 4, 5];
/** Frame size codes run to 37 (ATSC A/52 table 4.13). */
const AC3_MAX_FRMSIZECOD = 37;

/**
 * AC-3 has no SequenceStart (design D18): the first frame's syncinfo and BSI (ATSC A/52 §5.3, §5.4) are the configuration:
 * the sample rate from `fscod`, the channels from `acmod` and `lfeon`. A frame that does not parse is `malformed_tag`.
 */
export function parseAc3Frame(frame: Buffer): SourceAudioConfig {
  // syncword (2), crc1 (2), fscod/frmsizecod (1), bsid/bsmod (1), acmod ... lfeon (up to 2 bytes)
  if (frame.length < 8 || frame[0] !== 0x0b || frame[1] !== 0x77) throw new MediaError("malformed_tag");
  const fscod = frame[4]! >> 6;
  const frmsizecod = frame[4]! & 0x3f;
  const bsid = frame[5]! >> 3;
  if (fscod > 2 || frmsizecod > AC3_MAX_FRMSIZECOD || bsid > 10) throw new MediaError("malformed_tag"); // bsid 16 is E-AC-3
  const bits = (frame[6]! << 8) | frame[7]!; // acmod and what follows, MSB first
  let pos = 0;
  const take = (n: number): number => {
    const v = (bits >> (16 - pos - n)) & ((1 << n) - 1);
    pos += n;
    return v;
  };
  const acmod = take(3);
  if ((acmod & 1) !== 0 && acmod !== 1) take(2); // cmixlev
  if ((acmod & 4) !== 0) take(2); // surmixlev
  if (acmod === 2) take(2); // dsurmod
  const lfeon = take(1);
  return { codec: "ac3", raw: Buffer.alloc(0), sampleRate: AC3_RATES[fscod]!, channels: AC3_ACMOD_CHANNELS[acmod]! + lfeon };
}

/** True when both describe the same input (the transcoder needs no new session). */
export function sameSourceAudio(a: SourceAudioConfig | null, b: SourceAudioConfig): boolean {
  return a !== null && a.codec === b.codec && a.sampleRate === b.sampleRate && a.channels === b.channels && a.raw.equals(b.raw);
}
