import { type AacConfig, parseAudioSpecificConfig } from "./aac.js";
import { type AvcConfig, parseAvcC, validateAvcc } from "./avc.js";
import { MediaError } from "./errors.js";

export type VideoTag =
  | { kind: "config"; config: AvcConfig }
  | { kind: "frame"; keyframe: boolean; /** composition time offset, ms, signed */ cts: number; data: Buffer }
  | { kind: "ignore" };

export type AudioTag = { kind: "config"; config: AacConfig } | { kind: "frame"; data: Buffer };

/**
 * Parses an FLV video tag body (design §5.1, R3.3).
 * @param nalLengthSize NAL length prefix size from the current avcC; when unknown, NAL framing is not validated.
 */
export function parseVideoTag(body: Buffer, nalLengthSize?: number): VideoTag {
  if (body.length < 1) throw new MediaError("malformed_tag");
  const b0 = body[0]!;
  if (b0 & 0x80) throw new MediaError("enhanced_rtmp_unsupported"); // IsExHeader
  const frameType = b0 >> 4;
  const codecId = b0 & 0x0f;
  if (codecId !== 7) throw new MediaError("unsupported_video_codec");
  if (frameType === 5) return { kind: "ignore" }; // video info / command frame
  if (frameType < 1 || frameType > 4) throw new MediaError("malformed_tag");
  if (body.length < 5) throw new MediaError("malformed_tag");
  const packetType = body[1]!;
  if (packetType === 0) {
    return { kind: "config", config: parseAvcC(body.subarray(5)) };
  }
  if (packetType === 1) {
    // signed 24-bit composition time
    const cts = (body.readUIntBE(2, 3) << 8) >> 8;
    const data = body.subarray(5);
    if (nalLengthSize !== undefined) validateAvcc(data, nalLengthSize);
    else if (data.length === 0) throw new MediaError("malformed_tag");
    return { kind: "frame", keyframe: frameType === 1, cts, data };
  }
  if (packetType === 2) return { kind: "ignore" }; // end of sequence
  throw new MediaError("malformed_tag");
}

/** Parses an FLV audio tag body (design §5.1, R3.3). */
export function parseAudioTag(body: Buffer): AudioTag {
  if (body.length < 1) throw new MediaError("malformed_tag");
  const soundFormat = body[0]! >> 4;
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
