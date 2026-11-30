import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Amf0EcmaArray, encode } from "../src/rtmp/amf0.js";
import { av1CodecString, parseAv1C, parseObus, parseSequenceHeader, stripTemporalDelimiters } from "../src/media/av1.js";
import { parseAvcC, parseSps, parseSpsInfo, type VideoConfig } from "../src/media/avc.js";
import { MediaError } from "../src/media/errors.js";
import { parseVideoTag } from "../src/media/flv.js";
import { hevcCodecString, parseHevcC, parseHevcSps } from "../src/media/hevc.js";
import { createMediaPipeline } from "../src/media/pipeline.js";
import {
  av1Record,
  buildAv1SequenceHeader,
  buildHevcSps,
  exVideo,
  fixture,
  hevcRecord,
  obu,
  type RpsDesc,
} from "./helpers/codec-vectors.js";
import { ffmpegFlv, ffprobeStreams, HLS, readFlv, recorder } from "./helpers/media.js";

/**
 * V2 (design P9 §6): hevc.ts / av1.ts / avc.ts on FFmpeg 6.1 encodes (test/fixtures, regenerate with fixtures/gen.sh):
 * resolution with cropping, bit depth, codec strings, HDR transfer 16 / 18 rejection.
 *
 * Expected values below were NOT taken from the code under test. Cross-check sources (run once with FFmpeg 6.1.1):
 *  - ffprobe -show_streams: profile, level, pix_fmt / bits_per_raw_sample, size, color_transfer;
 *  - `ffmpeg -c copy -bsf:v trace_headers`: FFmpeg's own parse of the SPS / VPS / sequence header (profile space, tier,
 *    compatibility and constraint flags, conformance window / frame crop, VUI transfer_characteristics);
 *  - the codec-string rules of design D4 applied by hand to those values (avc1.PPCCLL; hvc1.<profile>.<reversed compat
 *    flags>.<L|H><level>.<constraint bytes>; av01.<profile>.<level><M|H>.<bit depth>).
 */
interface Case {
  name: string;
  codec: VideoConfig["codec"];
  width: number;
  height: number;
  bitDepth: number;
  transfer: number;
  codecString: string;
}

const SDR_CASES: Case[] = [
  // H.264: libx264 ultrafast gives Constrained Baseline (66, constraint_set0+1 = 0xc0); 1080 is coded as 1088 (crop_bottom 4).
  { name: "h264_8_1080p", codec: "avc1", width: 1920, height: 1080, bitDepth: 8, transfer: 2, codecString: "avc1.42c028" },
  // 854 coded as 864 (frame_crop_right 5 -> 10 luma samples)
  { name: "h264_8_854x480", codec: "avc1", width: 854, height: 480, bitDepth: 8, transfer: 2, codecString: "avc1.42c016" },
  // High 10 (110 = 0x6e), level 2.2; 360 coded as 368
  { name: "h264_10_360p", codec: "avc1", width: 640, height: 360, bitDepth: 10, transfer: 2, codecString: "avc1.6e0016" },
  // High 4:2:2 (122 = 0x7a): 4:2:2 crop unit is 1 row
  { name: "h264_422_10_360p", codec: "avc1", width: 640, height: 360, bitDepth: 10, transfer: 2, codecString: "avc1.7a0016" },
  { name: "h264_bt709", codec: "avc1", width: 640, height: 360, bitDepth: 8, transfer: 1, codecString: "avc1.42c016" },
  { name: "h264_sar_bt709", codec: "avc1", width: 640, height: 360, bitDepth: 8, transfer: 1, codecString: "avc1.42c016" },
  // HEVC Main: profile 1, compat flags 1+2 -> reversed 0x6, tier L, level_idc 120 (4.0), constraint byte 0x90 (progressive + frame-only)
  { name: "hevc_8_1080p", codec: "hvc1", width: 1920, height: 1080, bitDepth: 8, transfer: 2, codecString: "hvc1.1.6.L120.90" },
  { name: "hevc_8_2160p", codec: "hvc1", width: 3840, height: 2160, bitDepth: 8, transfer: 2, codecString: "hvc1.1.6.L150.90" },
  // Main 10: profile 2, compat flag 2 -> 0x4; 854 coded as 864 (conf_win_right 5 * SubWidthC 2)
  { name: "hevc_10_480p", codec: "hvc1", width: 854, height: 480, bitDepth: 10, transfer: 2, codecString: "hvc1.2.4.L90.90" },
  // RExt 4:2:2 10-bit: profile 4, compat flag 4 -> 0x10, constraint bytes 9D 08 (max_12bit, max_10bit, max_422, lower_bit_rate); 4:2:2 SubHeightC = 1
  { name: "hevc_422_10_360p", codec: "hvc1", width: 640, height: 360, bitDepth: 10, transfer: 2, codecString: "hvc1.4.10.L63.9D.8" },
  { name: "hevc_bt709", codec: "hvc1", width: 640, height: 360, bitDepth: 8, transfer: 1, codecString: "hvc1.1.6.L63.90" },
  // VUI with an extended SAR in front of the colour description; B-pyramid, 5 references
  { name: "hevc_sar_gop_bt709", codec: "hvc1", width: 640, height: 360, bitDepth: 8, transfer: 1, codecString: "hvc1.1.6.L63.90" },
  // AV1 (SVT-AV1): seq_profile 0, seq_level_idx[0] 8 = 4.0, tier 0; ffprobe level 8
  { name: "av1_8_1080p", codec: "av01", width: 1920, height: 1080, bitDepth: 8, transfer: 2, codecString: "av01.0.08M.08" },
  { name: "av1_10_360p", codec: "av01", width: 640, height: 360, bitDepth: 10, transfer: 2, codecString: "av01.0.01M.10" },
  { name: "av1_8_2160p", codec: "av01", width: 3840, height: 2160, bitDepth: 8, transfer: 2, codecString: "av01.0.12M.08" },
  { name: "av1_bt709", codec: "av01", width: 640, height: 360, bitDepth: 8, transfer: 1, codecString: "av01.0.01M.08" },
];

const HDR_CASES: { name: string; transfer: number }[] = [
  { name: "h264_pq", transfer: 16 },
  { name: "h264_hlg", transfer: 18 },
  { name: "h264_sar_pq", transfer: 16 },
  { name: "hevc_pq", transfer: 16 },
  { name: "hevc_hlg", transfer: 18 },
  { name: "hevc_sar_gop_pq", transfer: 16 },
  { name: "av1_pq", transfer: 16 },
  { name: "av1_hlg", transfer: 18 },
];

/** The configuration record of the first video tag (legacy: 5 header bytes; enhanced: header byte + FourCC). */
const recordOf = (name: string): Buffer => fixture(name).video[0]!.body.subarray(5);
const parserFor = (name: string): ((raw: Buffer) => VideoConfig) => (name.startsWith("h264") ? parseAvcC : name.startsWith("hevc") ? parseHevcC : parseAv1C);

describe("V2: codec configurations of FFmpeg-encoded samples", () => {
  for (const c of SDR_CASES) {
    it(`${c.name}: ${c.width}x${c.height}, ${c.bitDepth}-bit, transfer ${c.transfer}, ${c.codecString}`, () => {
      const cfg = parserFor(c.name)(recordOf(c.name));
      expect(cfg).toMatchObject({ codec: c.codec, width: c.width, height: c.height, bitDepth: c.bitDepth, transfer: c.transfer, codecString: c.codecString });
      // the same through the FLV tag parser
      const tag = parseVideoTag(fixture(c.name).video[0]!.body);
      expect(tag).toMatchObject({ kind: "config", config: { codecString: c.codecString } });
      if (c.codec === "avc1") expect(cfg.nalLengthSize).toBe(4);
      if (c.codec === "hvc1") expect(cfg.nalLengthSize).toBe(4);
      if (c.codec === "av01") expect(cfg.nalLengthSize).toBeUndefined();
      expect(cfg.raw.equals(recordOf(c.name))).toBe(true);
    });
  }

  it("the parsers give the H.264 SPS size the old way: parseSps({ width, height }) only", () => {
    const record = recordOf("h264_8_1080p");
    const spsLen = record.readUInt16BE(6);
    const sps = record.subarray(8, 8 + spsLen);
    expect(parseSps(sps)).toEqual({ width: 1920, height: 1080 });
    expect(parseSpsInfo(sps)).toEqual({ width: 1920, height: 1080, bitDepth: 8, transfer: 2 });
  });

  it("AV1 4:4:4 (profile 1, libaom): FFmpeg 6.1 sends an empty av1C first (ignored), then the real SequenceStart", () => {
    const f = fixture("av1_444_360p");
    expect(f.video[0]!.body.length).toBe(5); // header + FourCC, no record
    expect(parseVideoTag(f.video[0]!.body)).toEqual({ kind: "ignore" });
    // ffprobe: av1, High, 640x360, yuv444p, level 1; trace_headers: seq_profile 1, seq_level_idx[0] 1, high_bitdepth 0
    expect(parseVideoTag(f.video[1]!.body)).toMatchObject({
      kind: "config",
      config: { codec: "av01", width: 640, height: 360, bitDepth: 8, transfer: 2, codecString: "av01.1.01M.08" },
    });
  });
});

describe("V2: HDR (transfer 16 PQ / 18 HLG) is rejected", () => {
  for (const c of HDR_CASES) {
    it(`${c.name}: parser reports transfer ${c.transfer}, the FLV tag parser throws hdr_unsupported`, () => {
      expect(parserFor(c.name)(recordOf(c.name)).transfer).toBe(c.transfer);
      let err: unknown;
      try {
        parseVideoTag(fixture(c.name).video[0]!.body);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(MediaError);
      expect((err as MediaError).detail).toBe("hdr_unsupported");
    });
  }

  it("through the pipeline: the connection fails with hdr_unsupported (closes as protocol_error) before anything is published", () => {
    for (const c of HDR_CASES) {
      const rec = recorder();
      const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output }, rec.ctl);
      for (const t of fixture(c.name).video) sink.onVideo(t.ts, t.body);
      expect(rec.of("fail")).toEqual([{ e: "fail", detail: "hdr_unsupported" }]);
      expect(rec.of("init")).toEqual([]);
    }
  });

  const colorInfo = (transfer: number): Record<string, unknown> => ({
    colorConfig: { bitDepth: 10, colorPrimaries: 9, transferCharacteristics: transfer, matrixCoefficients: 9 },
    hdrCll: { maxFall: 400, maxCLL: 1000 },
  });
  const metadataBody = (...values: unknown[]): Buffer => encode(...(values as Parameters<typeof encode>));
  const metadataTag = (amf: Buffer, frameType = 0): Buffer => exVideo(frameType, 4, "hvc1", amf);
  const detailOf = (body: Buffer): string | undefined => {
    try {
      parseVideoTag(body);
    } catch (e) {
      return (e as MediaError).detail;
    }
    return undefined;
  };

  for (const frameType of [0, 5]) {
    for (const transfer of [16, 18]) {
      it(`Metadata packet (frame type ${frameType}) with colorInfo as an AMF0 object, transfer ${transfer} -> hdr_unsupported`, () => {
        expect(detailOf(metadataTag(metadataBody("colorInfo", colorInfo(transfer)), frameType))).toBe("hdr_unsupported");
      });
      it(`Metadata packet (frame type ${frameType}) with colorInfo / colorConfig as ECMA arrays, transfer ${transfer} -> hdr_unsupported`, () => {
        const ci = colorInfo(transfer) as { colorConfig: Record<string, number> };
        const ecma = new Amf0EcmaArray({ colorConfig: new Amf0EcmaArray(ci.colorConfig) });
        expect(detailOf(metadataTag(metadataBody("colorInfo", ecma), frameType))).toBe("hdr_unsupported");
      });
    }
  }

  it("Metadata packet: colorInfo wrapped in one object, and without the FourCC, is recognised too", () => {
    expect(detailOf(metadataTag(metadataBody("onMetaData", { colorInfo: colorInfo(16) })))).toBe("hdr_unsupported");
    expect(detailOf(exVideo(0, 4, null, metadataBody("colorInfo", colorInfo(18))))).toBe("hdr_unsupported");
  });

  it("Metadata packet: SDR colorInfo, an empty colorInfo, undefined (reset) and no colorInfo are ignored", () => {
    expect(parseVideoTag(metadataTag(metadataBody("colorInfo", colorInfo(1))))).toEqual({ kind: "ignore" });
    expect(parseVideoTag(metadataTag(metadataBody("colorInfo", {})))).toEqual({ kind: "ignore" });
    expect(parseVideoTag(metadataTag(metadataBody("colorInfo", undefined)))).toEqual({ kind: "ignore" });
    expect(parseVideoTag(metadataTag(metadataBody("other", { a: 1 })))).toEqual({ kind: "ignore" });
    expect(parseVideoTag(metadataTag(Buffer.alloc(0)))).toEqual({ kind: "ignore" });
  });

  it("Metadata packet: an AMF decode error is a MediaError (malformed_tag), not an internal error", () => {
    const good = metadataBody("colorInfo", colorInfo(1));
    expect(detailOf(metadataTag(good.subarray(0, good.length - 3)))).toBe("malformed_tag"); // truncated
    expect(detailOf(metadataTag(Buffer.from([0x02, 0x00, 0x09, 0x63])))).toBe("malformed_tag"); // string longer than the data
    expect(detailOf(metadataTag(Buffer.from([0x07])))).toBe("malformed_tag"); // unsupported marker
    expect(detailOf(metadataTag(Buffer.from([0x09])))).toBe("malformed_tag"); // stray object end
    expect(detailOf(exVideo(0, 4, null))).toBe("malformed_tag"); // no FourCC and no body at all
    // through the pipeline: ctl.fail, not an exception
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output }, rec.ctl);
    expect(() => sink.onVideo(0, metadataTag(good.subarray(0, 10)))).not.toThrow();
    expect(rec.of("fail")).toEqual([{ e: "fail", detail: "malformed_tag" }]);
  });
});

describe("V2: synthetic parameter sets (paths no encoder fixture reaches), checked against FFmpeg's header parser", () => {
  // Each vector below was also fed to `ffmpeg -c copy -bsf:v trace_headers` (HEVC as Annex B with a stub VPS, AV1 as .obu):
  // the fields asserted here are the ones FFmpeg printed (pic size, conf_win, bit depth, transfer_characteristics).
  const rpsMixed: RpsDesc[] = [
    { kind: "explicit", neg: [0, 1], pos: [1] }, // S0 = {-1, -3}, S1 = {+2}
    { kind: "inter", sign: 1, absMinus1: 0, flags: [{ used: true }, { used: true }, { used: true }, { used: true }] }, // deltaRps -1, all used
    { kind: "inter", sign: 0, absMinus1: 1, flags: [{ used: true }, { used: false, useDelta: false }, { used: true }, { used: false, useDelta: true }, { used: true }] },
    { kind: "inter", sign: 1, absMinus1: 2, flags: [{ used: false, useDelta: true }, { used: true }, { used: true }, { used: false, useDelta: false }, { used: true }] },
    { kind: "explicit", neg: [0], pos: [] },
  ];

  it("HEVC SPS: inter-RPS prediction, long-term pictures, PCM, explicit scaling lists, sub-layers, VUI with extended SAR + overscan", () => {
    const sps = buildHevcSps({
      width: 1920,
      height: 1088,
      conf: [0, 0, 0, 4],
      bitDepth: 10,
      maxSubLayersMinus1: 2,
      subLayerOrderingInfoPresent: false,
      scalingList: "data",
      pcm: true,
      rps: rpsMixed,
      longTermLsbs: 3,
      vui: { sar: true, overscan: true, transfer: 16 },
    });
    expect(parseHevcSps(sps)).toEqual({ width: 1920, height: 1080, bitDepth: 10, transfer: 16 });
  });

  it("HEVC SPS: plain 8-bit, no VUI (transfer unspecified); VUI without colour description; 4:4:4 and 4:2:2 conformance window units", () => {
    expect(parseHevcSps(buildHevcSps({ width: 640, height: 360 }))).toEqual({ width: 640, height: 360, bitDepth: 8, transfer: 2 });
    expect(parseHevcSps(buildHevcSps({ width: 640, height: 368, conf: [0, 0, 0, 4], vui: {} })).transfer).toBe(2);
    expect(parseHevcSps(buildHevcSps({ width: 648, height: 368, conf: [4, 4, 4, 4], chromaFormat: 3 }))).toMatchObject({ width: 640, height: 360 });
    expect(parseHevcSps(buildHevcSps({ width: 648, height: 368, conf: [2, 2, 4, 4], chromaFormat: 2 }))).toMatchObject({ width: 640, height: 360 });
    expect(parseHevcSps(buildHevcSps({ width: 648, height: 368, conf: [2, 2, 2, 2], chromaFormat: 1 }))).toMatchObject({ width: 640, height: 360 });
  });

  it("HEVC: transfer 18 behind the whole synthetic SPS", () => {
    const rec = hevcRecord(buildHevcSps({ width: 640, height: 360, rps: rpsMixed, vui: { transfer: 18 } }));
    expect(parseHevcC(rec)).toMatchObject({ transfer: 18, width: 640, height: 360 });
  });

  it("HEVC: truncated or malformed SPS and records -> MediaError", () => {
    const sps = buildHevcSps({ width: 640, height: 360, rps: rpsMixed, vui: { transfer: 1 } });
    expect(() => parseHevcSps(sps.subarray(0, 20))).toThrow(MediaError);
    expect(() => parseHevcSps(Buffer.from([0x40, 0x01, 1, 2, 3, 4, 5, 6]))).toThrow(MediaError); // not an SPS
    const rec = hevcRecord(sps);
    expect(() => parseHevcC(rec.subarray(0, 40))).toThrow(MediaError);
    expect(() => parseHevcC(Buffer.concat([Buffer.from([2]), rec.subarray(1)]))).toThrow(MediaError); // version 2
    const noSps = Buffer.concat([rec.subarray(0, 22), Buffer.from([0])]);
    expect(() => parseHevcC(noSps)).toThrow(MediaError); // no SPS array
  });

  it("hevcCodecString: profile space letters, tier H, trailing-zero constraint bytes dropped, bit-reversed compatibility flags", () => {
    const rec = (o: { profileByte: number; compat: number; constraints: number[]; level: number }): Buffer => hevcRecord(buildHevcSps({ width: 64, height: 64 }), o);
    // space 0, tier 0, profile 1; flags {1,2} -> reversed 0x6; constraint 0x90 then zeros
    expect(hevcCodecString(rec({ profileByte: 0x01, compat: 0x60000000, constraints: [0x90, 0, 0, 0, 0, 0], level: 93 }))).toBe("hvc1.1.6.L93.90");
    // tier H, Main 10
    expect(hevcCodecString(rec({ profileByte: 0x22, compat: 0x20000000, constraints: [0xb0, 0, 0, 0, 0, 0], level: 153 }))).toBe("hvc1.2.4.H153.B0");
    // profile space 1 -> "A"; flag 31 (LSB) -> reversed 0x80000000; all-zero constraints -> no constraint part
    expect(hevcCodecString(rec({ profileByte: 0x41, compat: 0x00000001, constraints: [0, 0, 0, 0, 0, 0], level: 120 }))).toBe("hvc1.A1.80000000.L120");
    // a zero byte in the middle is kept, trailing ones are dropped
    expect(hevcCodecString(rec({ profileByte: 0x04, compat: 0x08000000, constraints: [0x9d, 0x00, 0x40, 0, 0, 0], level: 63 }))).toBe("hvc1.4.10.L63.9D.0.40");
  });

  const avSeq = (o: Parameters<typeof buildAv1SequenceHeader>[0]): ReturnType<typeof parseSequenceHeader> => parseSequenceHeader(buildAv1SequenceHeader(o));

  it("AV1 sequence header: timing info + decoder model, three operating points (tier bit above level 7), initial display delay, frame ids", () => {
    const h = avSeq({
      width: 1920,
      height: 1080,
      levels: [9, 4, 13],
      tiers: [1, 0, 1],
      timing: { decoderModel: true, equalPictureInterval: true },
      initialDisplayDelay: true,
      frameIds: true,
      highBitdepth: true,
      color: { cp: 9, tc: 16, mc: 9 },
    });
    expect(h).toEqual({ profile: 0, level: 9, tier: 1, bitDepth: 10, width: 1920, height: 1080, transfer: 16 });
    expect(av1CodecString(h)).toBe("av01.0.09H.10");
  });

  it("AV1 sequence header: timing info without decoder model; screen content tools forced / not; no order hint", () => {
    for (const sc of ["choose", 0, 1] as const) {
      for (const orderHint of [true, false]) {
        const h = avSeq({ width: 1280, height: 720, levels: [5, 5], timing: { decoderModel: false }, forceScreenContent: sc, orderHint, color: { cp: 1, tc: 18, mc: 1 } });
        expect(h).toMatchObject({ width: 1280, height: 720, level: 5, tier: 0, bitDepth: 8, transfer: 18 });
      }
    }
  });

  it("AV1 sequence header: reduced still-picture header, profile 2 12-bit, profile 1 (no mono_chrome bit), no colour description", () => {
    expect(avSeq({ width: 100, height: 50, reduced: true, levels: [3] })).toEqual({ profile: 0, level: 3, tier: 0, bitDepth: 8, width: 100, height: 50, transfer: 2 });
    expect(avSeq({ width: 4096, height: 2176, profile: 2, highBitdepth: true, twelveBit: true, levels: [14], color: { cp: 2, tc: 1, mc: 2 } })).toMatchObject({ profile: 2, bitDepth: 12, transfer: 1 });
    expect(avSeq({ width: 4096, height: 2176, profile: 2, highBitdepth: true, twelveBit: false, levels: [14] })).toMatchObject({ bitDepth: 10 });
    expect(avSeq({ width: 640, height: 360, profile: 1, color: { cp: 1, tc: 16, mc: 1 } })).toMatchObject({ profile: 1, bitDepth: 8, transfer: 16 });
    expect(avSeq({ width: 640, height: 360, mono: true, color: { cp: 1, tc: 1, mc: 1 } })).toMatchObject({ transfer: 1 });
  });

  it("AV1 av1C: marker / version, missing sequence header OBU, malformed OBU framing -> MediaError; HDR via the record", () => {
    const seq = obu(1, buildAv1SequenceHeader({ width: 640, height: 360, color: { cp: 9, tc: 18, mc: 9 } }));
    expect(parseAv1C(av1Record(seq)).transfer).toBe(18);
    expect(() => parseAv1C(Buffer.concat([Buffer.from([0x01]), av1Record(seq).subarray(1)]))).toThrow(MediaError); // marker bit missing
    expect(() => parseAv1C(av1Record(obu(5, Buffer.from([1, 2, 3]))))).toThrow(MediaError); // no sequence header
    expect(() => parseAv1C(av1Record(Buffer.alloc(0)))).toThrow(MediaError);
    expect(() => parseAv1C(av1Record(seq.subarray(0, seq.length - 2)))).toThrow(MediaError); // OBU larger than the data
    expect(() => parseAv1C(av1Record(Buffer.from([0x0a, 0x00]).subarray(0, 1)))).toThrow(MediaError); // size field missing
  });

  it("H.264: a truncated VUI keeps the legacy behaviour (transfer unspecified, no error); a VUI after extended SAR is read", () => {
    const record = recordOf("h264_sar_pq");
    const spsLen = record.readUInt16BE(6);
    const sps = record.subarray(8, 8 + spsLen);
    expect(parseSpsInfo(sps).transfer).toBe(16);
    // cut inside the VUI: the SPS NAL up to the colour description is gone, the picture size is still read
    const cut = sps.subarray(0, sps.length - 20);
    expect(parseSpsInfo(cut)).toMatchObject({ width: 640, height: 360, transfer: 2 });
  });
});

describe("V2: AV1 temporal units", () => {
  const td = obu(2, Buffer.alloc(0));
  const frame = obu(6, Buffer.from([1, 2, 3, 4]));
  const seq = obu(1, buildAv1SequenceHeader({ width: 64, height: 64 }));

  it("temporal-delimiter OBUs are stripped (also with an extension header and without a size field); the rest is byte-identical", () => {
    expect(stripTemporalDelimiters(Buffer.concat([td, seq, frame])).equals(Buffer.concat([seq, frame]))).toBe(true);
    expect(stripTemporalDelimiters(Buffer.concat([obu(2, Buffer.alloc(0), { extension: true }), frame])).equals(frame)).toBe(true);
    expect(stripTemporalDelimiters(Buffer.concat([frame, obu(2, Buffer.alloc(0), { sized: false })])).equals(frame)).toBe(true);
    const noTd = Buffer.concat([seq, frame]);
    expect(stripTemporalDelimiters(noTd)).toBe(noTd);
    expect(stripTemporalDelimiters(td).length).toBe(0);
  });

  it("a keyframe without a sequence header OBU is accepted (av1C carries it)", () => {
    const cfg = parseAv1C(av1Record(seq));
    const tag = parseVideoTag(exVideo(1, 1, "av01", Buffer.concat([td, frame])), cfg);
    expect(tag).toMatchObject({ kind: "frame", keyframe: true, cts: 0 });
    expect((tag as { data: Buffer }).data.equals(frame)).toBe(true);
  });

  it("framing violations -> MediaError: forbidden bit, size beyond the data, unterminated leb128, missing extension byte, empty", () => {
    const bad: Buffer[] = [
      Buffer.from([0x80 | 0x32, 0x00]), // forbidden bit
      Buffer.from([0x32, 0x05, 0x01]), // size 5, 1 byte left
      Buffer.from([0x32, 0x80]), // leb128 runs off the end
      Buffer.from([0x32, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]), // 9-byte leb128
      Buffer.from([0x36]), // extension flag, but the extension byte is missing
      Buffer.alloc(0),
    ];
    for (const b of bad) expect(() => stripTemporalDelimiters(b)).toThrow(MediaError);
    // a sizeless OBU extends to the end of the temporal unit: valid as the last OBU
    expect(stripTemporalDelimiters(Buffer.concat([frame, obu(6, Buffer.from([9]), { sized: false })])).length).toBe(frame.length + 2);
  });
});

describe("V2: fMP4 output for HEVC and AV1 (pipeline, init, ftyp, sample entries, ffprobe / ffmpeg)", () => {
  const dir = mkdtempSync(join(tmpdir(), "codec-config-"));
  const flv = join(dir, "aac.flv");
  ffmpegFlv(flv, { size: "64x64", fps: 10, rate: 44100, seconds: 2, gop: 10, channels: 2 });
  const aac = readFlv(flv).filter((t) => t.type === 8);

  function run(name: string): { initBytes: Buffer; codecs: string; file: string; parts: Buffer[]; width: number } {
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => 1_700_000_000_000 }, rec.ctl);
    const f = fixture(name);
    sink.onAudio(0, aac[0]!.body); // AudioSpecificConfig
    f.video.forEach((t, i) => sink.onVideo(i === 0 ? 0 : i * 600, t.body));
    aac.slice(1, 40).forEach((t, i) => sink.onAudio(i * 23, t.body)); // 40 real AAC frames
    sink.close("unpublished");
    expect(rec.of("fail")).toEqual([]);
    const init = rec.of("init")[0]!;
    const parts = rec.of("part").map((p) => p.bytes);
    const file = join(dir, `${name}.mp4`);
    writeFileSync(file, Buffer.concat([init.bytes, ...parts]));
    return { initBytes: init.bytes, codecs: init.info.codecs, file, parts, width: init.info.width };
  }

  const brands = (init: Buffer): string => init.toString("latin1", 16, init.readUInt32BE(0)); // after size, "ftyp", major, minor

  it("hvc1: ftyp brands, hvc1 + hvcC (the received record), codecs string, ffprobe sees hevc, decodes cleanly", () => {
    const r = run("hevc_8_1080p");
    expect(brands(r.initBytes)).toBe("iso6isomhvc1mp41");
    expect(r.codecs).toBe("hvc1.1.6.L120.90,mp4a.40.2");
    const i = r.initBytes.indexOf("hvc1");
    expect(i).toBeGreaterThan(0);
    const hvcC = r.initBytes.indexOf("hvcC");
    expect(r.initBytes.subarray(hvcC + 4, hvcC + 4 + recordOf("hevc_8_1080p").length).equals(recordOf("hevc_8_1080p"))).toBe(true);
    expect(r.initBytes.includes("avc1")).toBe(false);
    const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name,codec_tag_string,width,height", "-of", "csv=p=0", r.file], { encoding: "utf8" });
    expect(probe.stdout.trim()).toBe("hevc,hvc1,1920,1080");
    const dec = spawnSync("ffmpeg", ["-v", "error", "-i", r.file, "-map", "0:v", "-an", "-f", "null", "-"], { encoding: "utf8" });
    expect({ status: dec.status, stderr: dec.stderr }).toEqual({ status: 0, stderr: "" });
  });

  it("av01: ftyp brands, av01 + av1C, codecs string, samples hold no temporal delimiter, ffprobe sees av1, decodes cleanly", () => {
    const r = run("av1_8_1080p");
    expect(brands(r.initBytes)).toBe("iso6isomav01mp41");
    expect(r.codecs).toBe("av01.0.08M.08,mp4a.40.2");
    expect(r.initBytes.includes("av01")).toBe(true);
    const av1C = r.initBytes.indexOf("av1C");
    expect(r.initBytes.subarray(av1C + 4, av1C + 4 + recordOf("av1_8_1080p").length).equals(recordOf("av1_8_1080p"))).toBe(true);
    // the first sample of the first part starts after moof: it is the temporal unit without its delimiter
    const mdat = r.parts[0]!.indexOf("mdat");
    const first = r.parts[0]!.subarray(mdat + 4);
    expect(first[0]! >> 3 & 0x0f).not.toBe(2);
    const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name,codec_tag_string,width,height", "-of", "csv=p=0", r.file], { encoding: "utf8" });
    expect(probe.stdout.trim()).toBe("av1,av01,1920,1080");
    const dec = spawnSync("ffmpeg", ["-v", "error", "-i", r.file, "-map", "0:v", "-an", "-f", "null", "-"], { encoding: "utf8" });
    expect({ status: dec.status, stderr: dec.stderr }).toEqual({ status: 0, stderr: "" });
  });

  it("avc1 (unchanged): ftyp brands iso6 isom avc1 mp41, codecs string from the configuration", () => {
    const r = run("h264_8_1080p");
    expect(brands(r.initBytes)).toBe("iso6isomavc1mp41");
    expect(r.codecs).toBe("avc1.42c028,mp4a.40.2");
    expect(ffprobeStreams(r.file).streams.find((s) => s.codec_name === "h264")).toMatchObject({ width: 1920, height: 1080 });
  });
});
