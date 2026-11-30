import { TRANSFER_UNSPECIFIED, type VideoConfig } from "./avc.js";
import { BitReader } from "./bits.js";
import { MediaError } from "./errors.js";

export const OBU_SEQUENCE_HEADER = 1;
export const OBU_TEMPORAL_DELIMITER = 2;

export interface Obu {
  type: number;
  /** Offset of the OBU header byte in the parsed buffer. */
  start: number;
  /** Offset of the payload and one past its last byte. */
  payloadStart: number;
  end: number;
}

/**
 * Splits `data` into OBUs of the low-overhead format (AV1 5.2, AV1-ISOBMFF 2.4) and validates the framing: forbidden
 * bit 0, a well-formed leb128 size that fits, and `obu_has_size_field` = 0 only on the last OBU (it then extends to the end).
 */
export function parseObus(data: Buffer): Obu[] {
  const obus: Obu[] = [];
  let pos = 0;
  while (pos < data.length) {
    const start = pos;
    const header = data[pos++]!;
    if (header & 0x80) throw new MediaError("malformed_tag"); // obu_forbidden_bit
    const type = (header >> 3) & 0x0f;
    if (header & 0x04) pos++; // obu_extension_flag
    if (pos > data.length) throw new MediaError("malformed_tag");
    let size: number;
    if (header & 0x02) {
      // obu_has_size_field: leb128, at most 8 bytes
      size = 0;
      let i = 0;
      for (;;) {
        if (pos >= data.length || i >= 8) throw new MediaError("malformed_tag");
        const b = data[pos++]!;
        size += (b & 0x7f) * 2 ** (7 * i);
        i++;
        if (!(b & 0x80)) break;
      }
      if (pos + size > data.length) throw new MediaError("malformed_tag");
    } else {
      size = data.length - pos;
    }
    obus.push({ type, start, payloadStart: pos, end: pos + size });
    pos += size;
  }
  return obus;
}

/**
 * Removes temporal-delimiter OBUs from a temporal unit (AV1-ISOBMFF 2.4: they must not be stored in samples) after
 * validating the OBU framing. Returns an empty buffer when nothing else remains.
 */
export function stripTemporalDelimiters(tu: Buffer): Buffer {
  const obus = parseObus(tu);
  if (obus.length === 0) throw new MediaError("malformed_tag");
  if (!obus.some((o) => o.type === OBU_TEMPORAL_DELIMITER)) return tu;
  return Buffer.concat(obus.filter((o) => o.type !== OBU_TEMPORAL_DELIMITER).map((o) => tu.subarray(o.start, o.end)));
}

export interface SequenceHeader {
  profile: number;
  /** seq_level_idx[0] and seq_tier[0]. */
  level: number;
  tier: number;
  bitDepth: number;
  width: number;
  height: number;
  transfer: number;
}

/** Parses a sequence header OBU payload (AV1 5.5), through color_config() (5.5.2). */
export function parseSequenceHeader(payload: Buffer): SequenceHeader {
  const r = new BitReader(payload);
  const profile = r.u(3);
  if (profile > 2) throw new MediaError("malformed_tag");
  r.bit(); // still_picture
  const reduced = r.bit();
  let level: number;
  let tier = 0;
  if (reduced) {
    level = r.u(5);
  } else {
    const timingInfoPresent = r.bit();
    let decoderModelInfoPresent = 0;
    let bufferDelayLength = 0;
    if (timingInfoPresent) {
      r.skip(32 + 32); // num_units_in_display_tick, time_scale
      if (r.bit()) r.uvlc(); // equal_picture_interval, num_ticks_per_picture_minus_1
      decoderModelInfoPresent = r.bit();
      if (decoderModelInfoPresent) {
        bufferDelayLength = r.u(5) + 1;
        r.skip(32); // num_units_in_decoding_tick
        r.skip(5 + 5); // buffer_removal_time_length_minus_1, frame_presentation_time_length_minus_1
      }
    }
    const initialDisplayDelayPresent = r.bit();
    const opCount = r.u(5) + 1;
    level = 0;
    for (let i = 0; i < opCount; i++) {
      r.skip(12); // operating_point_idc
      const lvl = r.u(5);
      const t = lvl > 7 ? r.bit() : 0;
      if (i === 0) {
        level = lvl;
        tier = t;
      }
      if (decoderModelInfoPresent && r.bit()) r.skip(2 * bufferDelayLength + 1); // operating_parameters_info
      if (initialDisplayDelayPresent && r.bit()) r.skip(4);
    }
  }
  const widthBits = r.u(4) + 1;
  const heightBits = r.u(4) + 1;
  const width = r.u(widthBits) + 1;
  const height = r.u(heightBits) + 1;
  if (!reduced && r.bit()) r.skip(4 + 3); // frame_id_numbers_present_flag: delta_frame_id_length_minus_2, additional_frame_id_length_minus_1
  r.skip(3); // use_128x128_superblock, enable_filter_intra, enable_intra_edge_filter
  if (!reduced) {
    r.skip(4); // enable_interintra_compound, enable_masked_compound, enable_warped_motion, enable_dual_filter
    const enableOrderHint = r.bit();
    if (enableOrderHint) r.skip(2); // enable_jnt_comp, enable_ref_frame_mvs
    const forceScreenContentTools = r.bit() ? 2 : r.bit(); // seq_choose_screen_content_tools
    if (forceScreenContentTools > 0) {
      if (!r.bit()) r.bit(); // seq_choose_integer_mv, seq_force_integer_mv
    }
    if (enableOrderHint) r.skip(3); // order_hint_bits_minus_1
  }
  r.skip(3); // enable_superres, enable_cdef, enable_restoration
  // color_config()
  const highBitdepth = r.bit();
  let bitDepth = highBitdepth ? 10 : 8;
  if (profile === 2 && highBitdepth) bitDepth = r.bit() ? 12 : 10;
  if (profile !== 1) r.bit(); // mono_chrome
  let transfer = TRANSFER_UNSPECIFIED;
  if (r.bit()) {
    // color_description_present_flag
    r.skip(8); // color_primaries
    transfer = r.u(8);
  }
  return { profile, level, tier, bitDepth, width, height, transfer };
}

/** "av01.<profile>.<level, 2 digits><M|H>.<bit depth, 2 digits>" (AV1-ISOBMFF Annex / RFC 6381, mandatory fields only). */
export function av1CodecString(h: Pick<SequenceHeader, "profile" | "level" | "tier" | "bitDepth">): string {
  return `av01.${h.profile}.${String(h.level).padStart(2, "0")}${h.tier ? "H" : "M"}.${String(h.bitDepth).padStart(2, "0")}`;
}

/** Parses an AV1CodecConfigurationRecord (AV1-ISOBMFF 2.3): its configOBUs must hold a sequence header OBU. */
export function parseAv1C(raw: Buffer): VideoConfig {
  if (raw.length < 5 || raw[0] !== 0x81) throw new MediaError("malformed_tag"); // marker 1, version 1
  const config = raw.subarray(4);
  const seq = parseObus(config).find((o) => o.type === OBU_SEQUENCE_HEADER);
  if (!seq) throw new MediaError("malformed_tag");
  const h = parseSequenceHeader(config.subarray(seq.payloadStart, seq.end));
  return {
    codec: "av01",
    raw: Buffer.from(raw),
    width: h.width,
    height: h.height,
    bitDepth: h.bitDepth,
    transfer: h.transfer,
    codecString: av1CodecString(h),
  };
}
