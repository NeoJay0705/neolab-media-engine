import { readVuiTransfer, TRANSFER_UNSPECIFIED, type SpsInfo, type VideoConfig, unescapeRbsp } from "./avc.js";
import { BitReader } from "./bits.js";
import { MediaError } from "./errors.js";

const NAL_SPS = 33;

/** profile_tier_level() is 96 bits for the general part (H.265 7.3.3): 88 profile bits + 8 level bits. */
function skipProfileTierLevel(r: BitReader, maxSubLayersMinus1: number): void {
  r.skip(96);
  const profilePresent: number[] = [];
  const levelPresent: number[] = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    profilePresent.push(r.bit());
    levelPresent.push(r.bit());
  }
  if (maxSubLayersMinus1 > 0) r.skip(2 * (8 - maxSubLayersMinus1)); // reserved_zero_2bits
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (profilePresent[i]) r.skip(88);
    if (levelPresent[i]) r.skip(8);
  }
}

function skipScalingListData(r: BitReader): void {
  for (let sizeId = 0; sizeId < 4; sizeId++) {
    for (let matrixId = 0; matrixId < 6; matrixId += sizeId === 3 ? 3 : 1) {
      if (!r.bit()) {
        r.ue(); // scaling_list_pred_matrix_id_delta
      } else {
        const coefNum = Math.min(64, 1 << (4 + (sizeId << 1)));
        if (sizeId > 1) r.se(); // scaling_list_dc_coef_minus8
        for (let i = 0; i < coefNum; i++) r.se();
      }
    }
  }
}

interface StRps {
  /** DeltaPocS0 and DeltaPocS1 (H.265 7.4.8). */
  s0: number[];
  s1: number[];
}

/** st_ref_pic_set(stRpsIdx) inside an SPS (H.265 7.3.7); returns the derived delta POC lists the next sets predict from. */
function readStRefPicSet(r: BitReader, idx: number, sets: StRps[]): StRps {
  const inter = idx !== 0 ? r.bit() : 0;
  if (inter) {
    // In an SPS delta_idx_minus1 is not present: RefRpsIdx = stRpsIdx - 1.
    const ref = sets[idx - 1]!;
    const deltaRpsSign = r.bit();
    const absDeltaRps = r.ue() + 1;
    const deltaRps = (1 - 2 * deltaRpsSign) * absDeltaRps;
    const numDeltaPocs = ref.s0.length + ref.s1.length;
    const useDelta: number[] = [];
    for (let j = 0; j <= numDeltaPocs; j++) {
      const used = r.bit();
      useDelta.push(used ? 1 : r.bit());
    }
    const s0: number[] = [];
    const s1: number[] = [];
    for (let j = ref.s1.length - 1; j >= 0; j--) {
      const d = ref.s1[j]! + deltaRps;
      if (d < 0 && useDelta[ref.s0.length + j]) s0.push(d);
    }
    if (deltaRps < 0 && useDelta[numDeltaPocs]) s0.push(deltaRps);
    for (let j = 0; j < ref.s0.length; j++) {
      const d = ref.s0[j]! + deltaRps;
      if (d < 0 && useDelta[j]) s0.push(d);
    }
    for (let j = ref.s0.length - 1; j >= 0; j--) {
      const d = ref.s0[j]! + deltaRps;
      if (d > 0 && useDelta[j]) s1.push(d);
    }
    if (deltaRps > 0 && useDelta[numDeltaPocs]) s1.push(deltaRps);
    for (let j = 0; j < ref.s1.length; j++) {
      const d = ref.s1[j]! + deltaRps;
      if (d > 0 && useDelta[ref.s0.length + j]) s1.push(d);
    }
    return { s0, s1 };
  }
  const numNegative = r.ue();
  const numPositive = r.ue();
  if (numNegative > 16 || numPositive > 16) throw new MediaError("malformed_tag");
  const s0: number[] = [];
  const s1: number[] = [];
  let poc = 0;
  for (let i = 0; i < numNegative; i++) {
    poc -= r.ue() + 1; // delta_poc_s0_minus1
    r.bit(); // used_by_curr_pic_s0_flag
    s0.push(poc);
  }
  poc = 0;
  for (let i = 0; i < numPositive; i++) {
    poc += r.ue() + 1; // delta_poc_s1_minus1
    r.bit();
    s1.push(poc);
  }
  return { s0, s1 };
}

/**
 * Parses an HEVC SPS NAL unit (including its 2-byte NAL header, H.265 7.3.2.2): picture size after the conformance
 * window, luma bit depth, and the VUI transfer_characteristics (2 when the VUI has no colour description).
 */
export function parseHevcSps(nal: Buffer): SpsInfo {
  if (nal.length < 6 || ((nal[0]! >> 1) & 0x3f) !== NAL_SPS) throw new MediaError("malformed_tag");
  const r = new BitReader(unescapeRbsp(nal.subarray(2)));
  r.skip(4); // sps_video_parameter_set_id
  const maxSubLayersMinus1 = r.u(3);
  r.bit(); // sps_temporal_id_nesting_flag
  skipProfileTierLevel(r, maxSubLayersMinus1);
  r.ue(); // sps_seq_parameter_set_id
  const chromaFormatIdc = r.ue();
  if (chromaFormatIdc > 3) throw new MediaError("malformed_tag");
  const separateColourPlane = chromaFormatIdc === 3 ? r.bit() : 0;
  const picWidth = r.ue();
  const picHeight = r.ue();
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
  const bitDepth = r.ue() + 8; // bit_depth_luma_minus8
  r.ue(); // bit_depth_chroma_minus8
  const log2MaxPocLsb = r.ue() + 4;
  if (log2MaxPocLsb > 16) throw new MediaError("malformed_tag");
  const subLayerOrderingInfoPresent = r.bit();
  for (let i = subLayerOrderingInfoPresent ? 0 : maxSubLayersMinus1; i <= maxSubLayersMinus1; i++) {
    r.ue(); // sps_max_dec_pic_buffering_minus1
    r.ue(); // sps_max_num_reorder_pics
    r.ue(); // sps_max_latency_increase_plus1
  }
  r.ue(); // log2_min_luma_coding_block_size_minus3
  r.ue(); // log2_diff_max_min_luma_coding_block_size
  r.ue(); // log2_min_luma_transform_block_size_minus2
  r.ue(); // log2_diff_max_min_luma_transform_block_size
  r.ue(); // max_transform_hierarchy_depth_inter
  r.ue(); // max_transform_hierarchy_depth_intra
  if (r.bit()) {
    // scaling_list_enabled_flag
    if (r.bit()) skipScalingListData(r); // sps_scaling_list_data_present_flag
  }
  r.bit(); // amp_enabled_flag
  r.bit(); // sample_adaptive_offset_enabled_flag
  if (r.bit()) {
    // pcm_enabled_flag
    r.skip(8); // pcm_sample_bit_depth_luma_minus1, pcm_sample_bit_depth_chroma_minus1
    r.ue(); // log2_min_pcm_luma_coding_block_size_minus3
    r.ue(); // log2_diff_max_min_pcm_luma_coding_block_size
    r.bit(); // pcm_loop_filter_disabled_flag
  }
  const numStRps = r.ue();
  if (numStRps > 64) throw new MediaError("malformed_tag");
  const sets: StRps[] = [];
  for (let i = 0; i < numStRps; i++) sets.push(readStRefPicSet(r, i, sets));
  if (r.bit()) {
    // long_term_ref_pics_present_flag
    const n = r.ue(); // num_long_term_ref_pics_sps
    if (n > 32) throw new MediaError("malformed_tag");
    for (let i = 0; i < n; i++) {
      r.skip(log2MaxPocLsb); // lt_ref_pic_poc_lsb_sps
      r.bit(); // used_by_curr_pic_lt_sps_flag
    }
  }
  r.bit(); // sps_temporal_mvp_enabled_flag
  r.bit(); // strong_intra_smoothing_enabled_flag
  const transfer = r.bit() ? readVuiTransfer(r) : TRANSFER_UNSPECIFIED; // vui_parameters_present_flag

  const chromaArrayType = separateColourPlane ? 0 : chromaFormatIdc;
  const subW = chromaArrayType === 1 || chromaArrayType === 2 ? 2 : 1;
  const subH = chromaArrayType === 1 ? 2 : 1;
  const width = picWidth - subW * (cropL + cropR);
  const height = picHeight - subH * (cropT + cropB);
  if (width <= 0 || height <= 0 || width > 65535 || height > 65535) throw new MediaError("malformed_tag");
  return { width, height, bitDepth, transfer };
}

const hex = (n: number): string => n.toString(16).toUpperCase();

/**
 * RFC 6381 / ISO/IEC 14496-15 Annex E string: `hvc1.<space+profile>.<compat flags reversed, hex>.<L|H><level>.<constraint
 * bytes, trailing zero bytes dropped>`. `record` is an HEVCDecoderConfigurationRecord (>= 13 bytes).
 */
export function hevcCodecString(record: Buffer): string {
  const profileSpace = record[1]! >> 6;
  const tier = (record[1]! >> 5) & 1;
  const profileIdc = record[1]! & 0x1f;
  let compat = record.readUInt32BE(2);
  let reversed = 0;
  for (let i = 0; i < 32; i++) {
    reversed = (reversed << 1) | (compat & 1);
    compat >>>= 1;
  }
  const constraints = [...record.subarray(6, 12)];
  while (constraints.length > 0 && constraints[constraints.length - 1] === 0) constraints.pop();
  const parts = [
    `hvc1.${profileSpace === 0 ? "" : String.fromCharCode(64 + profileSpace)}${profileIdc}`,
    hex(reversed >>> 0),
    `${tier ? "H" : "L"}${record[12]}`,
    ...constraints.map(hex),
  ];
  return parts.join(".");
}

/** Parses an HEVCDecoderConfigurationRecord (ISO/IEC 14496-15 8.3.3.1; the legacy id 12 / `hvc1` SequenceStart payload). */
export function parseHevcC(raw: Buffer): VideoConfig {
  if (raw.length < 23 || raw[0] !== 1) throw new MediaError("malformed_tag");
  const nalLengthSize = (raw[21]! & 3) + 1;
  const numArrays = raw[22]!;
  let pos = 23;
  let sps: Buffer | undefined;
  for (let i = 0; i < numArrays; i++) {
    if (pos + 3 > raw.length) throw new MediaError("malformed_tag");
    const nalType = raw[pos]! & 0x3f;
    const numNalus = raw.readUInt16BE(pos + 1);
    pos += 3;
    for (let j = 0; j < numNalus; j++) {
      if (pos + 2 > raw.length) throw new MediaError("malformed_tag");
      const len = raw.readUInt16BE(pos);
      pos += 2;
      if (len === 0 || pos + len > raw.length) throw new MediaError("malformed_tag");
      if (nalType === NAL_SPS) sps ??= raw.subarray(pos, pos + len);
      pos += len;
    }
  }
  if (!sps) throw new MediaError("malformed_tag");
  const { width, height, bitDepth, transfer } = parseHevcSps(sps);
  return {
    codec: "hvc1",
    raw: Buffer.from(raw),
    width,
    height,
    bitDepth,
    transfer,
    codecString: hevcCodecString(raw),
    nalLengthSize,
  };
}
