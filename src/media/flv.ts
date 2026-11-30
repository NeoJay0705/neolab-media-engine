import { Amf0Date, Amf0EcmaArray, Amf0Error, decodeAll, type Amf0Value } from "../rtmp/amf0.js";
import { type AacConfig, parseAudioSpecificConfig } from "./aac.js";
import { parseAv1C, stripTemporalDelimiters } from "./av1.js";
import { parseAvcC, rejectHdr, validateAvcc, type VideoCodec, type VideoConfig } from "./avc.js";
import { MediaError } from "./errors.js";
import { parseHevcC } from "./hevc.js";
import { parseAc3Frame, parseFlacHeader, parseOpusHead, synthesizeOpusHead, type SourceAudioCodec, type SourceAudioConfig } from "./srcaudio.js";

export type VideoTag =
  | { kind: "config"; config: VideoConfig }
  | { kind: "frame"; keyframe: boolean; /** composition time offset, ms, signed */ cts: number; data: Buffer }
  | { kind: "ignore" };

export type AudioTag =
  | { kind: "config"; config: AacConfig }
  /** Enhanced `Opus` / `fLaC` SequenceStart (design P9 D18): the configuration of audio that is transcoded to AAC. */
  | { kind: "source_config"; config: SourceAudioConfig }
  /** `source`: a frame of non-AAC audio. AC-3 has no SequenceStart: `source.config` is parsed from the frame (D18). */
  | { kind: "frame"; data: Buffer; source?: { codec: SourceAudioCodec; config?: SourceAudioConfig } }
  /** Nothing to do; `channelCount` is set by an enhanced MultichannelConfig packet (design P9 D2). */
  | { kind: "ignore"; channelCount?: number; /** The packet belongs to non-AAC audio (an AC-3 SequenceStart: AC-3 has none). */ source?: SourceAudioCodec };

/** The codec configuration the frames are parsed against: frames of another codec are a protocol violation. */
export type VideoContext = Pick<VideoConfig, "codec" | "nalLengthSize">;

// Enhanced RTMP (Veovera E-RTMP v2) packet types.
const PT_SEQUENCE_START = 0;
const PT_CODED_FRAMES = 1;
const PT_SEQUENCE_END = 2;
const PT_CODED_FRAMES_X = 3;
const PT_METADATA = 4;
const PT_MULTITRACK_VIDEO = 6;
const PT_MODEX = 7;
const AUDIO_PT_MULTICHANNEL_CONFIG = 4;
const AUDIO_PT_MULTITRACK = 5;

const FRAME_TYPE_COMMAND = 5;
const MODEX_TIMESTAMP_OFFSET_NANO = 0;

const FOURCC_VIDEO: Readonly<Record<string, VideoCodec>> = { avc1: "avc1", hvc1: "hvc1", av01: "av01" };
const FOURCC_AAC = "mp4a";
/** Enhanced audio FourCCs that are accepted when transcoded to AAC (P9 D18). */
const FOURCC_SOURCE_AUDIO: Readonly<Record<string, SourceAudioCodec>> = { Opus: "opus", fLaC: "flac", "ac-3": "ac3" };

/** Context of the audio parsers: the channel count of the last MultichannelConfig packet (an empty Opus SequenceStart uses it). */
export interface AudioParseContext {
  channelCount?: number | undefined;
}

function configFor(codec: VideoCodec, record: Buffer): VideoConfig {
  const config = codec === "avc1" ? parseAvcC(record) : codec === "hvc1" ? parseHevcC(record) : parseAv1C(record);
  rejectHdr(config.transfer); // R3.21
  return config;
}

/** Validates the coded data of one frame and returns the sample bytes (AV1: without temporal delimiters). */
function frameData(codec: VideoCodec, data: Buffer, current: VideoContext | undefined): Buffer {
  if (current !== undefined && current.codec !== codec) throw new MediaError("malformed_tag"); // codec switch without a SequenceStart
  if (codec === "av01") return stripTemporalDelimiters(data);
  if (current?.nalLengthSize !== undefined) validateAvcc(data, current.nalLengthSize);
  else if (data.length === 0) throw new MediaError("malformed_tag");
  return data;
}

/**
 * Skips ModEx packets (E-RTMP v2): each carries 1..65536 bytes of modifier data and a byte holding the ModEx type
 * (high nibble) and the wrapped packet type (low nibble). Returns the wrapped packet type and the new position.
 * `TimestampOffsetNano` is parsed and ignored (the sub-millisecond offset has no effect on the 90 kHz timeline here).
 */
function skipModEx(body: Buffer, pos: number): { packetType: number; pos: number } {
  let packetType = PT_MODEX;
  while (packetType === PT_MODEX) {
    if (pos >= body.length) throw new MediaError("malformed_tag");
    let size = body[pos++]! + 1;
    if (size === 256) {
      if (pos + 2 > body.length) throw new MediaError("malformed_tag");
      size = body.readUInt16BE(pos) + 1;
      pos += 2;
    }
    if (pos + size + 1 > body.length) throw new MediaError("malformed_tag");
    pos += size;
    const modExType = body[pos]! >> 4;
    packetType = body[pos]! & 0x0f;
    pos++;
    if (modExType !== MODEX_TIMESTAMP_OFFSET_NANO) throw new MediaError("malformed_tag"); // unknown ModEx type
    if (size < 3) throw new MediaError("malformed_tag"); // TimestampOffsetNano carries a UI24
  }
  return { packetType, pos };
}

function asObject(v: Amf0Value): Record<string, Amf0Value> | undefined {
  if (v instanceof Amf0EcmaArray) return v.entries as Record<string, Amf0Value>;
  if (typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Amf0Date)) {
    return v as Record<string, Amf0Value>;
  }
  return undefined;
}

/** Finds `colorInfo.colorConfig.transferCharacteristics` (AMF0 object or ECMA array at each level) in a Metadata packet. */
function metadataTransfer(values: Amf0Value[]): number | undefined {
  const fromColorInfo = (colorInfo: Amf0Value): number | undefined => {
    const info = asObject(colorInfo);
    const config = info === undefined ? undefined : asObject(info["colorConfig"]);
    const t = config?.["transferCharacteristics"];
    return typeof t === "number" ? t : undefined;
  };
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (v === "colorInfo") {
      const t = fromColorInfo(values[i + 1]);
      if (t !== undefined) return t;
    } else {
      // The pair can also arrive wrapped in one object (e.g. after an "onMetaData"-style name).
      const t = fromColorInfo(asObject(v)?.["colorInfo"]);
      if (t !== undefined) return t;
    }
  }
  return undefined;
}

/** VideoPacketType.Metadata body: AMF0 name/value pairs; HDR colorInfo is rejected (design P9 D5). */
function parseVideoMetadata(body: Buffer): VideoTag {
  let values: Amf0Value[];
  try {
    values = decodeAll(body);
  } catch (e) {
    if (e instanceof Amf0Error) throw new MediaError("malformed_tag");
    throw e;
  }
  const transfer = metadataTransfer(values);
  if (transfer !== undefined) rejectHdr(transfer);
  return { kind: "ignore" };
}

/** The enhanced video header after any ModEx packets: frame type, packet type and the position of what follows. */
function enhancedVideoHeader(body: Buffer): { frameType: number; packetType: number; pos: number } {
  const frameType = (body[0]! >> 4) & 7;
  let packetType = body[0]! & 0x0f;
  let pos = 1;
  if (packetType === PT_MODEX) ({ packetType, pos } = skipModEx(body, pos));
  return { frameType, packetType, pos };
}

/** One track's video packet from its FourCC and the data after it (everything the packet type defines). */
function videoPacket(frameType: number, packetType: number, cc: string, data: Buffer, current: VideoContext | undefined): VideoTag {
  if (packetType === PT_METADATA) return parseVideoMetadata(data); // inside Multitrack: FourCC, trackId, size, then the AMF0 body
  if (packetType > PT_CODED_FRAMES_X) throw new MediaError("unsupported_packet_type"); // 5 = MPEG2TSSequenceStart, reserved
  const codec = FOURCC_VIDEO[cc];
  if (codec === undefined) throw new MediaError("unsupported_video_codec");
  switch (packetType) {
    case PT_SEQUENCE_START: {
      // FFmpeg 6.1 (libaom, librav1e) announces AV1 with an empty av1C before the first packet and repeats the
      // SequenceStart with the sequence header once it exists: an av1C without configOBUs is not a configuration yet.
      if (codec === "av01" && (data.length === 0 || (data.length === 4 && data[0] === 0x81))) return { kind: "ignore" };
      return { kind: "config", config: configFor(codec, data) };
    }
    case PT_SEQUENCE_END:
      return { kind: "ignore" };
    case PT_CODED_FRAMES:
    case PT_CODED_FRAMES_X: {
      if (frameType < 1 || frameType > 4) throw new MediaError("malformed_tag");
      let cts = 0;
      let pos = 0;
      if (packetType === PT_CODED_FRAMES && codec !== "av01") {
        if (pos + 3 > data.length) throw new MediaError("malformed_tag");
        cts = (data.readUIntBE(pos, 3) << 8) >> 8; // SI24
        pos += 3;
      }
      const frame = frameData(codec, data.subarray(pos), current);
      if (frame.length === 0) return { kind: "ignore" }; // AV1 temporal unit holding only a temporal delimiter
      return { kind: "frame", keyframe: frameType === 1, cts, data: frame };
    }
    default:
      throw new MediaError("unsupported_packet_type");
  }
}

function parseEnhancedVideoTag(body: Buffer, current: VideoContext | undefined): VideoTag {
  const { frameType, packetType, pos: afterHeader } = enhancedVideoHeader(body);
  let pos = afterHeader;
  if (packetType === PT_METADATA) {
    // The frame type is ignored. The FourCC (spec pseudo-code) precedes the AMF0 body; an AMF0 body never starts with
    // a byte of a FourCC (it starts with the string marker 0x02), so a sender that leaves it out is accepted too.
    if (body[pos] !== 0x02) pos += 4;
    if (pos > body.length) throw new MediaError("malformed_tag");
    return parseVideoMetadata(body.subarray(pos));
  }
  if (frameType === FRAME_TYPE_COMMAND) {
    if (pos + 1 > body.length) throw new MediaError("malformed_tag"); // video command byte, no FourCC and no body
    return { kind: "ignore" };
  }
  if (packetType === PT_MULTITRACK_VIDEO) throw new MediaError("unsupported_multitrack"); // parseVideoMessage splits it
  if (packetType > PT_CODED_FRAMES_X) throw new MediaError("unsupported_packet_type");
  if (pos + 4 > body.length) throw new MediaError("malformed_tag");
  return videoPacket(frameType, packetType, body.toString("latin1", pos, pos + 4), body.subarray(pos + 4), current);
}

/** One track of an E-RTMP multitrack packet (design P9 D11): its id and the FourCC and data of its packet. */
interface RawTrack {
  trackId: number;
  cc: string;
  data: Buffer;
}

const MT_ONE_TRACK = 0;
const MT_MANY_TRACKS = 1;
const MT_MANY_TRACKS_MANY_CODECS = 2;

/**
 * Splits the body of a multitrack packet (`pos` = after the AvMultitrackType / packet type byte): the shared FourCC
 * (not for ManyTracksManyCodecs), then per track [FourCC (ManyTracksManyCodecs)] trackId UI8 [size UI24 (not OneTrack)]
 * and its data. OneTrack's data is the rest of the message; a size that does not fit, a truncated field or no track at
 * all is `malformed_tag`.
 */
function splitTracks(body: Buffer, pos: number, multitrackType: number): RawTrack[] {
  if (multitrackType > MT_MANY_TRACKS_MANY_CODECS) throw new MediaError("unsupported_multitrack"); // 3..15 reserved
  let sharedCc = "";
  if (multitrackType !== MT_MANY_TRACKS_MANY_CODECS) {
    if (pos + 4 > body.length) throw new MediaError("malformed_tag");
    sharedCc = body.toString("latin1", pos, pos + 4);
    pos += 4;
  }
  const tracks: RawTrack[] = [];
  do {
    let cc = sharedCc;
    if (multitrackType === MT_MANY_TRACKS_MANY_CODECS) {
      if (pos + 4 > body.length) throw new MediaError("malformed_tag");
      cc = body.toString("latin1", pos, pos + 4);
      pos += 4;
    }
    if (pos + 1 > body.length) throw new MediaError("malformed_tag");
    const trackId = body[pos++]!;
    let end = body.length;
    if (multitrackType !== MT_ONE_TRACK) {
      if (pos + 3 > body.length) throw new MediaError("malformed_tag");
      const size = body.readUIntBE(pos, 3);
      pos += 3;
      end = pos + size;
      if (end > body.length) throw new MediaError("malformed_tag");
    }
    tracks.push({ trackId, cc, data: body.subarray(pos, end) });
    pos = end;
  } while (multitrackType !== MT_ONE_TRACK && pos < body.length);
  return tracks;
}

/** What one track of a message carries: its tag, or the error its own packet has (the caller decides whether that ends the connection). */
export type TrackResult<T> = { trackId: number } & ({ tag: T; error?: undefined } | { tag?: undefined; error: MediaError });

export interface TrackMessage<T> {
  /** The message was a Multitrack packet (design P9 D11). Otherwise there is exactly one entry, track 0. */
  multitrack: boolean;
  tracks: TrackResult<T>[];
}

function perTrack<T>(tracks: RawTrack[], parse: (t: RawTrack) => T): TrackResult<T>[] {
  return tracks.map((t) => {
    try {
      return { trackId: t.trackId, tag: parse(t) };
    } catch (e) {
      if (e instanceof MediaError) return { trackId: t.trackId, error: e };
      throw e;
    }
  });
}

/**
 * Parses an FLV video tag body into its per-track tags (design P9 D11, R3.19): a Multitrack packet (OneTrack, ManyTracks,
 * ManyTracksManyCodecs) gives one entry per track, anything else one entry for track 0. A violation in the packet
 * structure (header, sizes, ModEx) throws `MediaError`; a violation inside one track's packet (codec, framing, HDR)
 * is that entry's `error`.
 * @param contextFor The current configuration of a track (see `parseVideoTag`).
 */
export function parseVideoMessage(body: Buffer, contextFor?: (trackId: number) => VideoContext | undefined): TrackMessage<VideoTag> {
  if (body.length < 1) throw new MediaError("malformed_tag");
  if (body[0]! & 0x80) {
    const { frameType, packetType, pos } = enhancedVideoHeader(body);
    if (packetType === PT_MULTITRACK_VIDEO && frameType !== FRAME_TYPE_COMMAND) {
      if (pos >= body.length) throw new MediaError("malformed_tag");
      const multitrackType = body[pos]! >> 4;
      const inner = body[pos]! & 0x0f;
      if (inner === PT_MULTITRACK_VIDEO) throw new MediaError("malformed_tag"); // the packet type fetch "MUST NOT result in Multitrack"
      if (inner === PT_MODEX || inner > PT_METADATA) throw new MediaError("unsupported_packet_type");
      const tracks = splitTracks(body, pos + 1, multitrackType);
      return { multitrack: true, tracks: perTrack(tracks, (t) => videoPacket(frameType, inner, t.cc, t.data, contextFor?.(t.trackId))) };
    }
  }
  return { multitrack: false, tracks: [{ trackId: 0, tag: parseVideoTag(body, contextFor?.(0)) }] };
}

/**
 * Parses an FLV video tag body: legacy H.264 (codec id 7) and HEVC (codec id 12), or an E-RTMP enhanced header
 * (design §5.1, P9 D1, R3.3, R3.17).
 * @param current The current configuration; its NAL length prefix size validates NAL framing (unknown: not validated).
 */
export function parseVideoTag(body: Buffer, current?: VideoContext): VideoTag {
  if (body.length < 1) throw new MediaError("malformed_tag");
  const b0 = body[0]!;
  if (b0 & 0x80) return parseEnhancedVideoTag(body, current); // IsExHeader
  const frameType = b0 >> 4;
  const codecId = b0 & 0x0f;
  if (codecId !== 7 && codecId !== 12) throw new MediaError("unsupported_video_codec");
  const codec: VideoCodec = codecId === 7 ? "avc1" : "hvc1";
  if (frameType === 5) return { kind: "ignore" }; // video info / command frame
  if (frameType < 1 || frameType > 4) throw new MediaError("malformed_tag");
  if (body.length < 5) throw new MediaError("malformed_tag");
  const packetType = body[1]!;
  if (packetType === 0) {
    return { kind: "config", config: configFor(codec, body.subarray(5)) };
  }
  if (packetType === 1) {
    // signed 24-bit composition time
    const cts = (body.readUIntBE(2, 3) << 8) >> 8;
    const data = frameData(codec, body.subarray(5), current);
    return { kind: "frame", keyframe: frameType === 1, cts, data };
  }
  if (packetType === 2) return { kind: "ignore" }; // end of sequence
  throw new MediaError("malformed_tag");
}

function audioPacket(packetType: number, cc: string, data: Buffer, ctx: AudioParseContext | undefined): AudioTag {
  if (packetType !== PT_SEQUENCE_START && packetType !== PT_CODED_FRAMES && packetType !== PT_SEQUENCE_END && packetType !== AUDIO_PT_MULTICHANNEL_CONFIG) {
    throw new MediaError("unsupported_packet_type"); // 3 and 6 reserved, 8..15 unknown
  }
  const source = FOURCC_SOURCE_AUDIO[cc];
  if (cc !== FOURCC_AAC && source === undefined) throw new MediaError("unsupported_audio_codec"); // ec-3, .mp3, ...
  switch (packetType) {
    case PT_SEQUENCE_START:
      if (source === "opus") return { kind: "source_config", config: data.length === 0 ? synthesizeOpusHead(ctx?.channelCount ?? 2) : parseOpusHead(data) };
      if (source === "flac") return { kind: "source_config", config: parseFlacHeader(data) };
      if (source === "ac3") return { kind: "ignore", source }; // AC-3 has no SequenceStart (a sender that adds one is accepted)
      return { kind: "config", config: parseAudioSpecificConfig(data) };
    case PT_CODED_FRAMES:
      if (data.length === 0) throw new MediaError("malformed_tag");
      if (source === "ac3") return { kind: "frame", data, source: { codec: source, config: parseAc3Frame(data) } };
      if (source !== undefined) return { kind: "frame", data, source: { codec: source } };
      return { kind: "frame", data };
    case PT_SEQUENCE_END:
      return { kind: "ignore" };
    default: {
      // MultichannelConfig: AudioChannelOrder UI8 (2 = Custom, 1 = Native), channelCount UI8, mapping[count] | UI32 flags.
      if (data.length < 2) throw new MediaError("malformed_tag");
      const order = data[0]!;
      const channelCount = data[1]!;
      const rest = data.length - 2;
      if (order === 2 && rest < channelCount) throw new MediaError("malformed_tag");
      if (order === 1 && rest < 4) throw new MediaError("malformed_tag");
      return { kind: "ignore", channelCount };
    }
  }
}

function parseEnhancedAudioTag(body: Buffer, ctx: AudioParseContext | undefined): AudioTag {
  let packetType = body[0]! & 0x0f;
  let pos = 1;
  if (packetType === PT_MODEX) ({ packetType, pos } = skipModEx(body, pos));
  if (packetType === AUDIO_PT_MULTITRACK) throw new MediaError("unsupported_multitrack"); // parseAudioMessage splits it
  if (packetType !== PT_SEQUENCE_START && packetType !== PT_CODED_FRAMES && packetType !== PT_SEQUENCE_END && packetType !== AUDIO_PT_MULTICHANNEL_CONFIG) {
    throw new MediaError("unsupported_packet_type"); // 3 and 6 reserved, 8..15 unknown
  }
  if (pos + 4 > body.length) throw new MediaError("malformed_tag");
  return audioPacket(packetType, body.toString("latin1", pos, pos + 4), body.subarray(pos + 4), ctx);
}

/**
 * Parses an FLV audio tag body into its per-track tags (design P9 D11): see `parseVideoMessage`. The caller uses track 0
 * only; an error inside another track's packet is that entry's `error`.
 */
export function parseAudioMessage(body: Buffer, ctx?: AudioParseContext): TrackMessage<AudioTag> {
  if (body.length < 1) throw new MediaError("malformed_tag");
  if (body[0]! >> 4 === 9) {
    let packetType = body[0]! & 0x0f;
    let pos = 1;
    if (packetType === PT_MODEX) ({ packetType, pos } = skipModEx(body, pos));
    if (packetType === AUDIO_PT_MULTITRACK) {
      if (pos >= body.length) throw new MediaError("malformed_tag");
      const multitrackType = body[pos]! >> 4;
      const inner = body[pos]! & 0x0f;
      if (inner === AUDIO_PT_MULTITRACK) throw new MediaError("malformed_tag");
      if (inner === PT_MODEX) throw new MediaError("unsupported_packet_type");
      const tracks = splitTracks(body, pos + 1, multitrackType);
      return { multitrack: true, tracks: perTrack(tracks, (t) => audioPacket(inner, t.cc, t.data, ctx)) };
    }
  }
  return { multitrack: false, tracks: [{ trackId: 0, tag: parseAudioTag(body, ctx) }] };
}

/**
 * Parses an FLV audio tag body: legacy AAC (sound format 10) or E-RTMP ExAudioTagHeader (9) with `mp4a`, `Opus`, `fLaC` or
 * `ac-3` (design §5.1, P9 D2, D18). Whether the non-AAC codecs are accepted at all (`transcode.encoder`) is the caller's decision.
 */
export function parseAudioTag(body: Buffer, ctx?: AudioParseContext): AudioTag {
  if (body.length < 1) throw new MediaError("malformed_tag");
  const soundFormat = body[0]! >> 4;
  if (soundFormat === 9) return parseEnhancedAudioTag(body, ctx);
  if (soundFormat !== 10) throw new MediaError("unsupported_audio_codec");
  if (body.length < 2) throw new MediaError("malformed_tag");
  const packetType = body[1]!;
  if (packetType === 0) return { kind: "config", config: parseAudioSpecificConfig(body.subarray(2)) };
  if (packetType === 1) {
    if (body.length < 3) throw new MediaError("malformed_tag");
    return { kind: "frame", data: body.subarray(2) };
  }
  throw new MediaError("malformed_tag");
}
