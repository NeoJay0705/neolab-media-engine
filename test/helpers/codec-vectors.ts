import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readFlv, type FlvTag } from "./media.js";

/** MSB-first bit writer for building synthetic parameter sets. */
export class BitWriter {
  private bits: number[] = [];
  u(n: number, v: number): this {
    for (let i = n - 1; i >= 0; i--) this.bits.push(Math.floor(v / 2 ** i) % 2);
    return this;
  }
  bit(v: number | boolean): this {
    return this.u(1, v ? 1 : 0);
  }
  ue(v: number): this {
    const x = v + 1;
    const len = Math.floor(Math.log2(x));
    return this.u(len, 0).u(len + 1, x);
  }
  se(v: number): this {
    return this.ue(v > 0 ? 2 * v - 1 : -2 * v);
  }
  uvlc(v: number): this {
    return this.ue(v);
  }
  zeros(n: number): this {
    return this.u(n, 0);
  }
  /** rbsp_trailing_bits / trailing_bits: a one bit, then zero bits up to the byte boundary. */
  finish(): Buffer {
    this.bit(1);
    while (this.bits.length % 8 !== 0) this.bits.push(0);
    const out = Buffer.alloc(this.bits.length / 8);
    this.bits.forEach((b, i) => (out[i >> 3]! |= b << (7 - (i & 7))));
    return out;
  }
}

/** Inserts emulation-prevention bytes (00 00 0x -> 00 00 03 0x). */
export function escapeRbsp(rbsp: Buffer): Buffer {
  const out: number[] = [];
  let zeros = 0;
  for (const b of rbsp) {
    if (zeros >= 2 && b <= 3) {
      out.push(3);
      zeros = 0;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

export type RpsDesc =
  | { kind: "explicit"; neg: number[]; pos: number[] }
  | { kind: "inter"; sign: 0 | 1; absMinus1: number; flags: { used: boolean; useDelta?: boolean }[] };

export interface HevcSpsOpts {
  width: number;
  height: number;
  conf?: [number, number, number, number];
  chromaFormat?: number;
  bitDepth?: number;
  maxSubLayersMinus1?: number;
  subLayerOrderingInfoPresent?: boolean;
  scalingList?: "default" | "data";
  pcm?: boolean;
  rps?: RpsDesc[];
  longTermLsbs?: number;
  vui?: { sar?: boolean; overscan?: boolean; transfer?: number };
}

/** A complete HEVC SPS NAL unit (2-byte header, emulation prevention applied) per H.265 7.3.2.2. */
export function buildHevcSps(o: HevcSpsOpts): Buffer {
  const w = new BitWriter();
  const maxSub = o.maxSubLayersMinus1 ?? 0;
  w.u(4, 0).u(3, maxSub).bit(1);
  // profile_tier_level(1, maxSub)
  const general = (): void => {
    w.u(2, 0).bit(0).u(5, 1);
    for (let i = 0; i < 32; i++) w.bit(i === 1 || i === 2);
    w.bit(1).bit(0).bit(0).bit(1).zeros(43).bit(0);
  };
  general();
  w.u(8, 93);
  for (let i = 0; i < maxSub; i++) w.bit(i === 0).bit(i === 0); // sub_layer_profile_present, sub_layer_level_present
  if (maxSub > 0) w.zeros(2 * (8 - maxSub));
  for (let i = 0; i < maxSub; i++) {
    if (i === 0) {
      general(); // 88 bits of sub-layer profile
      w.u(8, 90); // sub_layer_level_idc
    }
  }
  w.ue(0); // sps_seq_parameter_set_id
  const chroma = o.chromaFormat ?? 1;
  w.ue(chroma);
  if (chroma === 3) w.bit(0);
  w.ue(o.width).ue(o.height);
  if (o.conf) {
    w.bit(1);
    o.conf.forEach((v) => w.ue(v));
  } else w.bit(0);
  const bd = o.bitDepth ?? 8;
  w.ue(bd - 8).ue(bd - 8).ue(4); // luma, chroma, log2_max_pic_order_cnt_lsb_minus4 (8 bits)
  const ordering = o.subLayerOrderingInfoPresent ?? true;
  w.bit(ordering);
  for (let i = ordering ? 0 : maxSub; i <= maxSub; i++) w.ue(4).ue(2).ue(0);
  w.ue(0).ue(3).ue(0).ue(3).ue(1).ue(1);
  if (o.scalingList) {
    w.bit(1);
    if (o.scalingList === "default") w.bit(0);
    else {
      w.bit(1);
      for (let sizeId = 0; sizeId < 4; sizeId++) {
        for (let m = 0; m < 6; m += sizeId === 3 ? 3 : 1) {
          if (sizeId === 0 && m === 0) {
            w.bit(1); // scaling_list_pred_mode_flag: explicit coefficients
            for (let i = 0; i < 16; i++) w.se(i % 3 === 0 ? -2 : 3);
          } else if (sizeId === 2 && m === 1) {
            w.bit(1);
            w.se(-1); // scaling_list_dc_coef_minus8
            for (let i = 0; i < 64; i++) w.se(i % 2 === 0 ? 1 : -1);
          } else {
            w.bit(0).ue(0); // scaling_list_pred_matrix_id_delta
          }
        }
      }
    }
  } else w.bit(0);
  w.bit(1).bit(1); // amp, sao
  if (o.pcm) w.bit(1).u(4, 7).u(4, 7).ue(0).ue(2).bit(1);
  else w.bit(0);
  const rps = o.rps ?? [];
  w.ue(rps.length);
  rps.forEach((s, idx) => {
    if (idx !== 0) w.bit(s.kind === "inter");
    if (s.kind === "inter") {
      w.bit(s.sign).ue(s.absMinus1);
      for (const f of s.flags) {
        w.bit(f.used);
        if (!f.used) w.bit(f.useDelta ?? true);
      }
    } else {
      w.ue(s.neg.length).ue(s.pos.length);
      for (const d of s.neg) w.ue(d).bit(1);
      for (const d of s.pos) w.ue(d).bit(1);
    }
  });
  if (o.longTermLsbs) {
    w.bit(1).ue(o.longTermLsbs);
    for (let i = 0; i < o.longTermLsbs; i++) w.u(8, 5 + i).bit(1);
  } else w.bit(0);
  w.bit(1).bit(1); // sps_temporal_mvp_enabled_flag, strong_intra_smoothing_enabled_flag
  if (o.vui) {
    w.bit(1);
    if (o.vui.sar) w.bit(1).u(8, 255).u(16, 27).u(16, 32);
    else w.bit(1).u(8, 1);
    if (o.vui.overscan) w.bit(1).bit(1);
    else w.bit(0);
    if (o.vui.transfer !== undefined) w.bit(1).u(3, 5).bit(0).bit(1).u(8, 9).u(8, o.vui.transfer).u(8, 9);
    else w.bit(0);
    // chroma_loc_info, neutral_chroma, field_seq, frame_field_info, default_display_window, timing_info, bitstream_restriction
    w.zeros(7);
  } else w.bit(0);
  w.bit(0); // sps_extension_present_flag
  return Buffer.concat([Buffer.from([0x42, 0x01]), escapeRbsp(w.finish())]);
}

/** An HEVCDecoderConfigurationRecord holding the given SPS (and a stub VPS / PPS), 4-byte NAL lengths. */
export function hevcRecord(sps: Buffer, o: { profileByte?: number; compat?: number; constraints?: number[]; level?: number } = {}): Buffer {
  const head = Buffer.alloc(23);
  head[0] = 1;
  head[1] = o.profileByte ?? 0x01;
  head.writeUInt32BE(o.compat ?? 0x60000000, 2);
  Buffer.from(o.constraints ?? [0x90, 0, 0, 0, 0, 0]).copy(head, 6);
  head[12] = o.level ?? 93;
  head[13] = 0xf0;
  head[15] = 0xfc;
  head[16] = 0xfd;
  head[17] = 0xf8;
  head[18] = 0xf8;
  head[21] = 0x0f; // lengthSizeMinusOne = 3
  head[22] = 3;
  const arr = (type: number, nal: Buffer): Buffer => {
    const h = Buffer.alloc(5);
    h[0] = 0x80 | type;
    h.writeUInt16BE(1, 1);
    h.writeUInt16BE(nal.length, 3);
    return Buffer.concat([h, nal]);
  };
  return Buffer.concat([head, arr(32, Buffer.from([0x40, 0x01, 0xaa])), arr(33, sps), arr(34, Buffer.from([0x44, 0x01, 0xbb]))]);
}

export interface Av1SeqOpts {
  profile?: number;
  still?: boolean;
  reduced?: boolean;
  /** seq_level_idx per operating point; seq_tier is written (as `tiers`) when the level is above 7. */
  levels?: number[];
  tiers?: number[];
  timing?: { decoderModel: boolean; equalPictureInterval?: boolean };
  initialDisplayDelay?: boolean;
  width: number;
  height: number;
  frameIds?: boolean;
  orderHint?: boolean;
  forceScreenContent?: "choose" | 0 | 1;
  highBitdepth?: boolean;
  twelveBit?: boolean;
  mono?: boolean;
  color?: { cp: number; tc: number; mc: number };
}

/** Sequence header OBU payload (AV1 5.5), without the OBU header. */
export function buildAv1SequenceHeader(o: Av1SeqOpts): Buffer {
  const w = new BitWriter();
  const profile = o.profile ?? 0;
  const reduced = o.reduced ?? false;
  w.u(3, profile).bit(o.still ?? reduced).bit(reduced);
  const levels = o.levels ?? [8];
  if (reduced) {
    w.u(5, levels[0]!);
  } else {
    w.bit(o.timing !== undefined);
    const dm = o.timing?.decoderModel ?? false;
    if (o.timing) {
      w.u(32, 1001).u(32, 60000);
      if (o.timing.equalPictureInterval) w.bit(1).uvlc(0);
      else w.bit(0);
      w.bit(dm);
      if (dm) w.u(5, 9).u(32, 1).u(5, 9).u(5, 4);
    }
    w.bit(o.initialDisplayDelay ?? false);
    w.u(5, levels.length - 1);
    levels.forEach((lvl, i) => {
      w.u(12, i === 0 ? 0 : 0x101).u(5, lvl);
      if (lvl > 7) w.bit(o.tiers?.[i] ?? 0);
      if (dm) {
        w.bit(1); // decoder_model_present_for_this_op
        w.u(10, 3).u(10, 4).bit(0); // buffer_delay_length = 10
      }
      if (o.initialDisplayDelay) w.bit(1).u(4, 5);
    });
  }
  const wb = Math.max(1, Math.ceil(Math.log2(o.width)));
  const hb = Math.max(1, Math.ceil(Math.log2(o.height)));
  w.u(4, wb - 1).u(4, hb - 1).u(wb, o.width - 1).u(hb, o.height - 1);
  if (!reduced) {
    w.bit(o.frameIds ?? false);
    if (o.frameIds) w.u(4, 5).u(3, 2);
  }
  w.bit(1).bit(1).bit(1); // 128x128 superblock, filter intra, intra edge filter
  if (!reduced) {
    w.bit(1).bit(1).bit(1).bit(1); // interintra, masked, warped, dual filter
    const oh = o.orderHint ?? true;
    w.bit(oh);
    if (oh) w.bit(1).bit(1);
    const sc = o.forceScreenContent ?? "choose";
    if (sc === "choose") w.bit(1);
    else w.bit(0).bit(sc);
    if (sc === "choose" || sc === 1) w.bit(0).bit(1); // seq_choose_integer_mv = 0, seq_force_integer_mv = 1
    if (oh) w.u(3, 6);
  }
  w.bit(1).bit(1).bit(1); // superres, cdef, restoration
  // color_config()
  const hbd = o.highBitdepth ?? false;
  w.bit(hbd);
  if (profile === 2 && hbd) w.bit(o.twelveBit ?? false);
  if (profile !== 1) w.bit(o.mono ?? false);
  if (o.color) w.bit(1).u(8, o.color.cp).u(8, o.color.tc).u(8, o.color.mc);
  else w.bit(0);
  // The rest of color_config() and the sequence header (not parsed by the engine; written so that FFmpeg accepts it).
  if (o.mono) {
    w.bit(0); // color_range
  } else if (o.color && o.color.cp === 1 && o.color.tc === 13 && o.color.mc === 0) {
    w.bit(1).bit(0); // color_range, separate_uv_delta_q
  } else {
    w.bit(0); // color_range
    if (profile === 2 && (o.highBitdepth ?? false) && (o.twelveBit ?? false)) w.bit(1).bit(0); // subsampling_x = 1, subsampling_y = 0
    if (profile === 0) w.u(2, 0); // chroma_sample_position (only when both axes are subsampled: profile 0)
    w.bit(0); // separate_uv_delta_q
  }
  w.bit(0); // film_grain_params_present
  return w.finish();
}

export function leb128(n: number): Buffer {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

/** An OBU with obu_has_size_field = 1 (or 0 when `sized` is false). */
export function obu(type: number, payload: Buffer, o: { sized?: boolean; extension?: boolean } = {}): Buffer {
  const sized = o.sized ?? true;
  const header = Buffer.from([(type << 3) | (o.extension ? 4 : 0) | (sized ? 2 : 0)]);
  return Buffer.concat([header, o.extension ? Buffer.from([0x20]) : Buffer.alloc(0), sized ? leb128(payload.length) : Buffer.alloc(0), payload]);
}

/** An AV1CodecConfigurationRecord with the given configOBUs (profile / level fields are filled from the header opts). */
export function av1Record(configObus: Buffer, o: { profile?: number; level?: number } = {}): Buffer {
  return Buffer.concat([Buffer.from([0x81, ((o.profile ?? 0) << 5) | (o.level ?? 8), 0x0c, 0x00]), configObus]);
}

// ---- E-RTMP packet builders ----

export const fourcc = (s: string): Buffer => Buffer.from(s, "latin1");

/** Enhanced video tag body: IsExHeader | frame type | packet type, FourCC, payload. */
export function exVideo(frameType: number, packetType: number, cc: string | null, payload: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from([0x80 | (frameType << 4) | packetType]), cc === null ? Buffer.alloc(0) : fourcc(cc), payload]);
}

/** ModEx-wrapped packet: `modEx` data bytes (TimestampOffsetNano = UI24 ns), then the wrapped packet type. */
export function modEx(prefix: number, modExData: Buffer, wrapped: number, rest: Buffer): Buffer {
  const size = modExData.length - 1;
  const sizeBytes = size < 255 ? Buffer.from([size]) : Buffer.from([255, size >> 8, size & 0xff]);
  // `prefix` already holds the first byte's high bits (0x80 | frame type << 4 for video, 0x90 for audio) and packet type ModEx (7).
  return Buffer.concat([Buffer.from([prefix | 7]), sizeBytes, modExData, Buffer.from([(0 << 4) | wrapped]), rest]);
}

export const si24 = (n: number): Buffer => Buffer.from([(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);

/** Enhanced audio tag body: sound format 9 | packet type, FourCC, payload. */
export function exAudio(packetType: number, cc: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([Buffer.from([0x90 | packetType]), fourcc(cc), payload]);
}

// ---- E-RTMP multitrack packet builders (AvMultitrackType: 0 OneTrack, 1 ManyTracks, 2 ManyTracksManyCodecs) ----

export type MultitrackKind = "one" | "many" | "manycodecs";

export interface MtTrack {
  trackId: number;
  /** FourCC: shared by all tracks for "one" / "many" (the first track's is used), per track for "manycodecs". */
  cc: string;
  /** The packet data after the FourCC (SI24 + NALUs for a CodedFrames packet, a configuration record, ...). */
  data: Buffer;
}

const ui24 = (n: number): Buffer => Buffer.from([(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);

/** The bytes after the packet type: [type << 4 | inner packet type], [FourCC], per track [FourCC] trackId [UI24 size] data. */
export function multitrackBody(kind: MultitrackKind, inner: number, tracks: MtTrack[]): Buffer {
  const type = kind === "one" ? 0 : kind === "many" ? 1 : 2;
  if (kind === "one" && tracks.length !== 1) throw new Error("OneTrack carries one track");
  const parts: Buffer[] = [Buffer.from([(type << 4) | inner])];
  if (kind !== "manycodecs") parts.push(fourcc(tracks[0]!.cc));
  for (const t of tracks) {
    if (kind === "manycodecs") parts.push(fourcc(t.cc));
    parts.push(Buffer.from([t.trackId]));
    if (kind !== "one") parts.push(ui24(t.data.length));
    parts.push(t.data);
  }
  return Buffer.concat(parts);
}

/** Multitrack video tag body; `modExData` wraps the packet in a ModEx packet (TimestampOffsetNano). */
export function exVideoMultitrack(frameType: number, inner: number, kind: MultitrackKind, tracks: MtTrack[], modExData?: Buffer): Buffer {
  const rest = multitrackBody(kind, inner, tracks);
  return modExData === undefined ? Buffer.concat([Buffer.from([0x80 | (frameType << 4) | 6]), rest]) : modEx(0x80 | (frameType << 4), modExData, 6, rest);
}

/** Multitrack audio tag body. */
export function exAudioMultitrack(inner: number, kind: MultitrackKind, tracks: MtTrack[], modExData?: Buffer): Buffer {
  const rest = multitrackBody(kind, inner, tracks);
  return modExData === undefined ? Buffer.concat([Buffer.from([0x90 | 5]), rest]) : modEx(0x90, modExData, 5, rest);
}

// ---- fixtures ----

const FIXTURES = join(import.meta.dirname, "..", "fixtures");

export interface Fixture {
  /** FLV video tag bodies in file order (first = SequenceStart, then the frames). */
  video: FlvTag[];
  audio: FlvTag[];
}

export function fixture(name: string): Fixture {
  const tags = readFlv(join(FIXTURES, `${name}.flv`));
  return { video: tags.filter((t) => t.type === 9), audio: tags.filter((t) => t.type === 8) };
}

export const readFixtureBytes = (name: string): Buffer => readFileSync(join(FIXTURES, `${name}.flv`));
