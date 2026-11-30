import { Amf0Date, Amf0EcmaArray, Amf0Error, decodeAll, type Amf0Value } from "../rtmp/amf0.js";
import { type AacConfig, parseAudioSpecificConfig } from "./aac.js";
import { parseAv1C, stripTemporalDelimiters } from "./av1.js";
import { parseAvcC, rejectHdr, validateAvcc, type VideoCodec, type VideoConfig } from "./avc.js";
import { MediaError } from "./errors.js";
import { parseHevcC } from "./hevc.js";

export type VideoTag =
  | { kind: "config"; config: VideoConfig }
  | { kind: "frame"; keyframe: boolean; /** composition time offset, ms, signed */ cts: number; data: Buffer }
  | { kind: "ignore" };

export type AudioTag =
  | { kind: "config"; config: AacConfig }
  | { kind: "frame"; data: Buffer }
  /** Nothing to do; `channelCount` is set by an enhanced MultichannelConfig packet (design P9 D2). */
  | { kind: "ignore"; channelCount?: number };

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

function parseEnhancedVideoTag(body: Buffer, current: VideoContext | undefined): VideoTag {
  const frameType = (body[0]! >> 4) & 7;
  let packetType = body[0]! & 0x0f;
  let pos = 1;
  if (packetType === PT_MODEX) ({ packetType, pos } = skipModEx(body, pos));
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
  if (packetType === PT_MULTITRACK_VIDEO) throw new MediaError("unsupported_multitrack");
  if (packetType > PT_CODED_FRAMES_X) throw new MediaError("unsupported_packet_type"); // 5 = MPEG2TSSequenceStart, reserved
  if (pos + 4 > body.length) throw new MediaError("malformed_tag");
  const codec = FOURCC_VIDEO[body.toString("latin1", pos, pos + 4)];
  if (codec === undefined) throw new MediaError("unsupported_video_codec");
  pos += 4;
  switch (packetType) {
    case PT_SEQUENCE_START: {
      const record = body.subarray(pos);
      // FFmpeg 6.1 (libaom, librav1e) announces AV1 with an empty av1C before the first packet and repeats the
      // SequenceStart with the sequence header once it exists: an av1C without configOBUs is not a configuration yet.
      if (codec === "av01" && (record.length === 0 || (record.length === 4 && record[0] === 0x81))) return { kind: "ignore" };
      return { kind: "config", config: configFor(codec, record) };
    }
    case PT_SEQUENCE_END:
      return { kind: "ignore" };
    case PT_CODED_FRAMES:
    case PT_CODED_FRAMES_X: {
      if (frameType < 1 || frameType > 4) throw new MediaError("malformed_tag");
      let cts = 0;
      if (packetType === PT_CODED_FRAMES && codec !== "av01") {
        if (pos + 3 > body.length) throw new MediaError("malformed_tag");
        cts = (body.readUIntBE(pos, 3) << 8) >> 8; // SI24
        pos += 3;
      }
      const data = frameData(codec, body.subarray(pos), current);
      if (data.length === 0) return { kind: "ignore" }; // AV1 temporal unit holding only a temporal delimiter
      return { kind: "frame", keyframe: frameType === 1, cts, data };
    }
    default:
      throw new MediaError("unsupported_packet_type");
  }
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

function parseEnhancedAudioTag(body: Buffer): AudioTag {
  let packetType = body[0]! & 0x0f;
  let pos = 1;
  if (packetType === PT_MODEX) ({ packetType, pos } = skipModEx(body, pos));
  if (packetType === AUDIO_PT_MULTITRACK) throw new MediaError("unsupported_multitrack");
  if (packetType !== PT_SEQUENCE_START && packetType !== PT_CODED_FRAMES && packetType !== PT_SEQUENCE_END && packetType !== AUDIO_PT_MULTICHANNEL_CONFIG) {
    throw new MediaError("unsupported_packet_type"); // 3 and 6 reserved, 8..15 unknown
  }
  if (pos + 4 > body.length) throw new MediaError("malformed_tag");
  if (body.toString("latin1", pos, pos + 4) !== FOURCC_AAC) throw new MediaError("unsupported_audio_codec"); // Opus, fLaC, ac-3 from P9c
  pos += 4;
  switch (packetType) {
    case PT_SEQUENCE_START:
      return { kind: "config", config: parseAudioSpecificConfig(body.subarray(pos)) };
    case PT_CODED_FRAMES:
      if (pos >= body.length) throw new MediaError("malformed_tag");
      return { kind: "frame", data: body.subarray(pos) };
    case PT_SEQUENCE_END:
      return { kind: "ignore" };
    default: {
      // MultichannelConfig: AudioChannelOrder UI8 (2 = Custom, 1 = Native), channelCount UI8, mapping[count] | UI32 flags.
      if (pos + 2 > body.length) throw new MediaError("malformed_tag");
      const order = body[pos]!;
      const channelCount = body[pos + 1]!;
      const rest = body.length - (pos + 2);
      if (order === 2 && rest < channelCount) throw new MediaError("malformed_tag");
      if (order === 1 && rest < 4) throw new MediaError("malformed_tag");
      return { kind: "ignore", channelCount };
    }
  }
}

/** Parses an FLV audio tag body: legacy AAC (sound format 10) or E-RTMP ExAudioTagHeader (9) with `mp4a` (design §5.1, P9 D2). */
export function parseAudioTag(body: Buffer): AudioTag {
  if (body.length < 1) throw new MediaError("malformed_tag");
  const soundFormat = body[0]! >> 4;
  if (soundFormat === 9) return parseEnhancedAudioTag(body);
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
