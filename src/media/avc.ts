import { BitReader } from "./bits.js";
import { MediaError } from "./errors.js";

export interface AvcConfig {
  /** The raw avcC payload (AVCDecoderConfigurationRecord), copied byte-for-byte into the init segment. */
  raw: Buffer;
  width: number;
  height: number;
  /** Size in bytes of the NAL length prefix (1..4). */
  nalLengthSize: number;
}

/** Removes emulation-prevention bytes (00 00 03 -> 00 00). */
export function unescapeRbsp(nal: Buffer): Buffer {
  const out = Buffer.allocUnsafe(nal.length);
  let n = 0;
  let zeros = 0;
  for (const b of nal) {
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out[n++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, n);
}

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

function skipScalingList(r: BitReader, size: number): void {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) {
      next = (last + r.se() + 256) % 256;
    }
    if (next !== 0) last = next;
  }
}

/** Parses a SPS NAL unit (including its 1-byte NAL header) into the coded picture size, cropping applied (H.264 7.3.2.1.1). */
export function parseSps(nal: Buffer): { width: number; height: number } {
  if (nal.length < 5 || (nal[0]! & 0x1f) !== 7) throw new MediaError("malformed_tag");
  const r = new BitReader(unescapeRbsp(nal.subarray(1)));
  const profileIdc = r.u(8);
  r.u(8); // constraint flags + reserved
  r.u(8); // level_idc
  r.ue(); // seq_parameter_set_id
  let chromaFormatIdc = 1;
  let separateColourPlane = 0;
  if (HIGH_PROFILES.has(profileIdc)) {
    chromaFormatIdc = r.ue();
    if (chromaFormatIdc > 3) throw new MediaError("malformed_tag");
    if (chromaFormatIdc === 3) separateColourPlane = r.bit();
    r.ue(); // bit_depth_luma_minus8
    r.ue(); // bit_depth_chroma_minus8
    r.bit(); // qpprime_y_zero_transform_bypass_flag
    if (r.bit()) {
      const lists = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < lists; i++) {
        if (r.bit()) skipScalingList(r, i < 6 ? 16 : 64);
      }
    }
  }
  r.ue(); // log2_max_frame_num_minus4
  const pocType = r.ue();
  if (pocType === 0) {
    r.ue();
  } else if (pocType === 1) {
    r.bit();
    r.se();
    r.se();
    const n = r.ue();
    if (n > 255) throw new MediaError("malformed_tag");
    for (let i = 0; i < n; i++) r.se();
  } else if (pocType !== 2) {
    throw new MediaError("malformed_tag");
  }
  r.ue(); // max_num_ref_frames
  r.bit(); // gaps_in_frame_num_value_allowed_flag
  const wMbs = r.ue() + 1;
  const hMapUnits = r.ue() + 1;
  const frameMbsOnly = r.bit();
  if (!frameMbsOnly) r.bit(); // mb_adaptive_frame_field_flag
  r.bit(); // direct_8x8_inference_flag
  let cropL = 0;
  let cropR = 0;
  let cropT = 0;
  let cropB = 0;
  if (r.bit()) {
    cropL = r.ue();
    cropR = r.ue();
    cropT = r.ue();
    cropB = r.ue();
  }
  const chromaArrayType = separateColourPlane ? 0 : chromaFormatIdc;
  const subW = chromaArrayType === 1 || chromaArrayType === 2 ? 2 : 1;
  const subH = chromaArrayType === 1 ? 2 : 1;
  const cropUnitX = chromaArrayType === 0 ? 1 : subW;
  const cropUnitY = (chromaArrayType === 0 ? 1 : subH) * (2 - frameMbsOnly);
  const width = wMbs * 16 - cropUnitX * (cropL + cropR);
  const height = (2 - frameMbsOnly) * hMapUnits * 16 - cropUnitY * (cropT + cropB);
  if (width <= 0 || height <= 0 || width > 65535 || height > 65535) throw new MediaError("malformed_tag");
  return { width, height };
}

/** Parses an AVCDecoderConfigurationRecord (the AVC packet type 0 payload). */
export function parseAvcC(raw: Buffer): AvcConfig {
  if (raw.length < 7 || raw[0] !== 1) throw new MediaError("malformed_tag");
  const nalLengthSize = (raw[4]! & 3) + 1;
  const numSps = raw[5]! & 0x1f;
  if (numSps < 1) throw new MediaError("malformed_tag");
  let pos = 6;
  let sps: Buffer | undefined;
  for (let i = 0; i < numSps; i++) {
    if (pos + 2 > raw.length) throw new MediaError("malformed_tag");
    const len = raw.readUInt16BE(pos);
    pos += 2;
    if (len === 0 || pos + len > raw.length) throw new MediaError("malformed_tag");
    sps ??= raw.subarray(pos, pos + len);
    pos += len;
  }
  if (pos >= raw.length) throw new MediaError("malformed_tag");
  const numPps = raw[pos++]!;
  for (let i = 0; i < numPps; i++) {
    if (pos + 2 > raw.length) throw new MediaError("malformed_tag");
    const len = raw.readUInt16BE(pos);
    pos += 2 + len;
    if (pos > raw.length) throw new MediaError("malformed_tag");
  }
  const { width, height } = parseSps(sps!);
  return { raw: Buffer.from(raw), width, height, nalLengthSize };
}

/** Checks that `data` is a sequence of complete length-prefixed NAL units. */
export function validateAvcc(data: Buffer, nalLengthSize: number): void {
  let pos = 0;
  let count = 0;
  while (pos < data.length) {
    if (pos + nalLengthSize > data.length) throw new MediaError("malformed_tag");
    let len = 0;
    for (let i = 0; i < nalLengthSize; i++) len = len * 256 + data[pos + i]!;
    pos += nalLengthSize + len;
    if (pos > data.length) throw new MediaError("malformed_tag");
    count++;
  }
  if (count === 0) throw new MediaError("malformed_tag");
}
