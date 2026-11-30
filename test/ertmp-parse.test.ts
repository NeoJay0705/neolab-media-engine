import { describe, expect, it } from "vitest";
import { MediaError } from "../src/media/errors.js";
import { parseAudioMessage, parseAudioTag, parseVideoMessage, parseVideoTag, type AudioTag, type VideoTag } from "../src/media/flv.js";
import { parseAvcC } from "../src/media/avc.js";
import { createMediaPipeline } from "../src/media/pipeline.js";
import { encode } from "../src/rtmp/amf0.js";
import { buildAv1SequenceHeader, exAudio, exAudioMultitrack, exVideo, exVideoMultitrack, fixture, modEx, obu, si24, type MultitrackKind } from "./helpers/codec-vectors.js";
import { HLS, recorder } from "./helpers/media.js";

/**
 * V1 (design P9 §6): parser vectors for the E-RTMP header grammar and the controlled-failure rule.
 * The `_result` / connect vectors are in ertmp-connect.test.ts.
 */

const hevc = fixture("hevc_8_1080p");
const av1 = fixture("av1_8_1080p");
const h264 = fixture("h264_8_854x480");

/** Configuration records and one frame payload per codec, from FFmpeg-encoded fixtures. */
const hvcC = hevc.video[0]!.body.subarray(5);
const av1C = av1.video[0]!.body.subarray(5);
const avcC = h264.video[0]!.body.subarray(5);
/** Coded data of a fixture frame: enhanced header + FourCC, then (CodedFrames only) SI24, then the payload. */
const payloadOf = (body: Buffer): Buffer => body.subarray(5 + ((body[0]! & 0x0f) === 1 ? 3 : 0));
const hevcNals = payloadOf(hevc.video[1]!.body);
const avcNals = h264.video[1]!.body.subarray(5);
const av1Tu = av1.video[1]!.body.subarray(5); // enhanced CodedFrames: header + FourCC, then the temporal unit (with delimiter)

const hevcCfg = (): VideoTag => parseVideoTag(exVideo(1, 0, "hvc1", hvcC));
const cfgOf = (t: VideoTag): { codec: string; width: number; height: number } => {
  if (t.kind !== "config") throw new Error(`not a config: ${t.kind}`);
  return t.config;
};
const detail = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof MediaError) return e.detail;
    throw e;
  }
  return "no error";
};

describe("V1: enhanced video packets", () => {
  it("SequenceStart for avc1, hvc1 and av01 (frame type 1 = keyframe, ignored for configuration)", () => {
    expect(cfgOf(parseVideoTag(exVideo(1, 0, "avc1", avcC)))).toMatchObject({ codec: "avc1", width: 854, height: 480 });
    expect(cfgOf(parseVideoTag(exVideo(1, 0, "hvc1", hvcC)))).toMatchObject({ codec: "hvc1", width: 1920, height: 1080 });
    expect(cfgOf(parseVideoTag(exVideo(1, 0, "av01", av1C)))).toMatchObject({ codec: "av01", width: 1920, height: 1080 });
    // the record is copied byte for byte
    expect((parseVideoTag(exVideo(1, 0, "hvc1", hvcC)) as { config: { raw: Buffer } }).config.raw.equals(hvcC)).toBe(true);
  });

  it("the FFmpeg-written enhanced fixtures (hvc1 and av01 headers) parse as written", () => {
    expect(cfgOf(parseVideoTag(hevc.video[0]!.body)).codec).toBe("hvc1");
    expect(cfgOf(parseVideoTag(av1.video[0]!.body)).codec).toBe("av01");
    const hevcFrame = parseVideoTag(hevc.video[1]!.body, cfgOf(hevcCfg()) as never);
    expect(hevcFrame).toMatchObject({ kind: "frame", keyframe: true });
  });

  it("CodedFrames: SI24 composition time for avc1 and hvc1 (negative too), none for av01", () => {
    const avc = cfgOf(parseVideoTag(exVideo(1, 0, "avc1", avcC))) as never;
    const hvc = cfgOf(hevcCfg()) as never;
    expect(parseVideoTag(exVideo(1, 1, "avc1", Buffer.concat([si24(66), avcNals])), avc)).toMatchObject({ kind: "frame", keyframe: true, cts: 66 });
    expect(parseVideoTag(exVideo(2, 1, "hvc1", Buffer.concat([si24(-33 & 0xffffff), hevcNals])), hvc)).toMatchObject({ kind: "frame", keyframe: false, cts: -33 });
    const a = parseVideoTag(exVideo(1, 1, "av01", av1Tu)) as { kind: string; cts: number; data: Buffer };
    expect(a).toMatchObject({ kind: "frame", cts: 0 });
    expect(a.data.equals(av1Tu)).toBe(false); // temporal delimiter removed
    expect(a.data.length).toBe(av1Tu.length - 2);
  });

  it("CodedFramesX: composition time 0, no SI24", () => {
    const avc = cfgOf(parseVideoTag(exVideo(1, 0, "avc1", avcC))) as never;
    const hvc = cfgOf(hevcCfg()) as never;
    const t1 = parseVideoTag(exVideo(1, 3, "avc1", avcNals), avc) as { data: Buffer };
    expect(t1).toMatchObject({ kind: "frame", keyframe: true, cts: 0 });
    expect(t1.data.equals(avcNals)).toBe(true);
    const t2 = parseVideoTag(exVideo(2, 3, "hvc1", hevcNals), hvc) as { data: Buffer };
    expect(t2).toMatchObject({ kind: "frame", keyframe: false, cts: 0 });
    expect(t2.data.equals(hevcNals)).toBe(true);
    expect(parseVideoTag(exVideo(1, 3, "av01", av1Tu))).toMatchObject({ kind: "frame", keyframe: true, cts: 0 });
  });

  it("frames are NAL-framed against the current configuration (invalid framing is malformed)", () => {
    const hvc = cfgOf(hevcCfg()) as never;
    expect(detail(() => parseVideoTag(exVideo(1, 3, "hvc1", hevcNals.subarray(0, hevcNals.length - 1)), hvc))).toBe("malformed_tag");
    expect(detail(() => parseVideoTag(exVideo(1, 3, "hvc1", Buffer.alloc(0)), hvc))).toBe("malformed_tag");
    expect(detail(() => parseVideoTag(exVideo(1, 3, "hvc1", hevcNals)))).toBe("no error"); // no configuration yet: only non-empty is checked
    expect(detail(() => parseVideoTag(exVideo(1, 3, "hvc1", Buffer.alloc(0))))).toBe("malformed_tag");
    // a frame of another codec than the current configuration
    expect(detail(() => parseVideoTag(exVideo(1, 3, "avc1", avcNals), hvc))).toBe("malformed_tag");
  });

  it("ModEx-wrapped packets: TimestampOffsetNano skipped (8-bit and 16-bit size), the wrapped packet type applies", () => {
    const hvc = cfgOf(hevcCfg()) as never;
    const ns = Buffer.from([0x00, 0x03, 0xe7]); // 999 ns
    // video: IsExHeader | frame type 1 | ModEx(7); wrapped CodedFrames(1)
    const wrapped = modEx(0x80 | (1 << 4), ns, 1, Buffer.concat([Buffer.from("hvc1"), si24(0), hevcNals]));
    expect(parseVideoTag(wrapped, hvc)).toMatchObject({ kind: "frame", keyframe: true, cts: 0 });
    // wrapped CodedFramesX and SequenceStart
    expect(parseVideoTag(modEx(0x80 | (1 << 4), ns, 3, Buffer.concat([Buffer.from("hvc1"), hevcNals])), hvc)).toMatchObject({ kind: "frame" });
    expect(cfgOf(parseVideoTag(modEx(0x80 | (1 << 4), ns, 0, Buffer.concat([Buffer.from("hvc1"), hvcC]))))).toMatchObject({ codec: "hvc1" });
    // 300 bytes of ModEx data use the 16-bit size form
    const big = Buffer.alloc(300, 0x11);
    expect(parseVideoTag(modEx(0x80 | (1 << 4), big, 1, Buffer.concat([Buffer.from("hvc1"), si24(0), hevcNals])), hvc)).toMatchObject({ kind: "frame" });
    // two ModEx in a row: the second wraps the first's packet type
    const twice = Buffer.concat([Buffer.from([0x80 | (1 << 4) | 7, 2, 0, 0, 0, 0x07, 2, 0, 0, 0, 0x01]), Buffer.from("hvc1"), si24(0), hevcNals]);
    expect(parseVideoTag(twice, hvc)).toMatchObject({ kind: "frame" });
    // truncated ModEx data, an unknown ModEx type, and TimestampOffsetNano shorter than 3 bytes are malformed
    expect(detail(() => parseVideoTag(Buffer.from([0x80 | (1 << 4) | 7, 9, 0, 0])))).toBe("malformed_tag");
    expect(detail(() => parseVideoTag(Buffer.concat([Buffer.from([0x80 | (1 << 4) | 7, 2, 0, 0, 0, 0x11]), Buffer.from("hvc1"), si24(0), hevcNals])))).toBe("malformed_tag");
    expect(detail(() => parseVideoTag(Buffer.concat([Buffer.from([0x80 | (1 << 4) | 7, 1, 0, 0, 0x01]), Buffer.from("hvc1"), si24(0), hevcNals])))).toBe("malformed_tag");
    expect(detail(() => parseVideoTag(Buffer.from([0x80 | (1 << 4) | 7])))).toBe("malformed_tag");
  });

  const colorInfo = encode("colorInfo", { colorConfig: { bitDepth: 10, colorPrimaries: 1, transferCharacteristics: 1, matrixCoefficients: 1 } });

  it("Metadata packet: frame type 0 and frame type 5 (the frame type is ignored), also ModEx-wrapped", () => {
    expect(parseVideoTag(exVideo(0, 4, "hvc1", colorInfo))).toEqual({ kind: "ignore" });
    expect(parseVideoTag(exVideo(5, 4, "hvc1", colorInfo))).toEqual({ kind: "ignore" });
    expect(parseVideoTag(exVideo(1, 4, "av01", colorInfo))).toEqual({ kind: "ignore" });
    expect(parseVideoTag(modEx(0x80, Buffer.from([0, 0, 1]), 4, Buffer.concat([Buffer.from("hvc1"), colorInfo])))).toEqual({ kind: "ignore" });
  });

  it("Command frame (frame type 5): one command byte, no FourCC, ignored (also ModEx-wrapped); a missing command byte is malformed", () => {
    expect(parseVideoTag(Buffer.from([0x80 | (5 << 4) | 1, 0x00]))).toEqual({ kind: "ignore" }); // StartSeek
    expect(parseVideoTag(Buffer.from([0x80 | (5 << 4) | 1, 0x01]))).toEqual({ kind: "ignore" }); // EndSeek
    expect(parseVideoTag(modEx(0x80 | (5 << 4), Buffer.from([0, 0, 1]), 1, Buffer.from([0x00])))).toEqual({ kind: "ignore" });
    expect(detail(() => parseVideoTag(Buffer.from([0x80 | (5 << 4) | 1])))).toBe("malformed_tag");
  });

  it("SequenceEnd is ignored for every FourCC", () => {
    for (const cc of ["avc1", "hvc1", "av01"]) expect(parseVideoTag(exVideo(1, 2, cc))).toEqual({ kind: "ignore" });
  });

  it("legacy codec id 12 = HEVC with the AVC packet layout (SequenceStart, frames with SI24, end of sequence)", () => {
    const cfg = parseVideoTag(Buffer.concat([Buffer.from([0x1c, 0x00, 0, 0, 0]), hvcC]));
    expect(cfgOf(cfg)).toMatchObject({ codec: "hvc1", width: 1920, height: 1080 });
    const frame = parseVideoTag(Buffer.concat([Buffer.from([0x2c, 0x01]), si24(-40 & 0xffffff), hevcNals]), cfgOf(cfg) as never);
    expect(frame).toMatchObject({ kind: "frame", keyframe: false, cts: -40 });
    expect(parseVideoTag(Buffer.from([0x1c, 0x02, 0, 0, 0]))).toEqual({ kind: "ignore" });
    expect(parseVideoTag(Buffer.from([0x5c, 0x00]))).toEqual({ kind: "ignore" }); // command frame
    // legacy H.264 is unchanged
    expect(cfgOf(parseVideoTag(Buffer.concat([Buffer.from([0x17, 0x00, 0, 0, 0]), avcC])))).toMatchObject({ codec: "avc1", width: 854, height: 480 });
    expect(parseAvcC(avcC).codecString).toBe("avc1.42c016");
  });

  it("AV1: a sequence-header-less keyframe is accepted; a TU of only a temporal delimiter is ignored; bad OBU framing is malformed", () => {
    const frameObu = obu(6, Buffer.from([1, 2, 3]));
    expect(parseVideoTag(exVideo(1, 1, "av01", frameObu))).toMatchObject({ kind: "frame", keyframe: true });
    expect(parseVideoTag(exVideo(1, 1, "av01", obu(2, Buffer.alloc(0))))).toEqual({ kind: "ignore" });
    expect(detail(() => parseVideoTag(exVideo(1, 1, "av01", Buffer.from([0x32, 0x09, 0x01]))))).toBe("malformed_tag");
    expect(detail(() => parseVideoTag(exVideo(1, 1, "av01", Buffer.alloc(0))))).toBe("malformed_tag");
  });

  it("AV1 SequenceStart: an empty av1C (FFmpeg 6.1 + libaom, before the first packet) is not a configuration; a record without a sequence header OBU is malformed", () => {
    expect(parseVideoTag(exVideo(1, 0, "av01"))).toEqual({ kind: "ignore" });
    expect(parseVideoTag(exVideo(1, 0, "av01", Buffer.from([0x81, 0x00, 0x00, 0x00])))).toEqual({ kind: "ignore" });
    expect(detail(() => parseVideoTag(exVideo(1, 0, "av01", Buffer.concat([Buffer.from([0x81, 0, 0, 0]), obu(6, Buffer.from([1]))]))))).toBe("malformed_tag");
    const seq = obu(1, buildAv1SequenceHeader({ width: 64, height: 64 }));
    expect(cfgOf(parseVideoTag(exVideo(1, 0, "av01", Buffer.concat([Buffer.from([0x81, 8, 0, 0]), seq]))))).toMatchObject({ width: 64, height: 64 });
  });
});

describe("V1: enhanced audio packets (mp4a)", () => {
  const asc = Buffer.from([0x12, 0x10]); // AAC-LC 44.1 kHz stereo
  const cfgChannels = (t: AudioTag): number => {
    if (t.kind !== "config") throw new Error("not a config");
    return t.config.channels;
  };

  it("SequenceStart (AudioSpecificConfig) and CodedFrames", () => {
    expect(cfgChannels(parseAudioTag(exAudio(0, "mp4a", asc)))).toBe(2);
    const t = parseAudioTag(exAudio(1, "mp4a", Buffer.from([0x21, 0x22]))) as { kind: string; data: Buffer };
    expect(t.kind).toBe("frame");
    expect([...t.data]).toEqual([0x21, 0x22]);
    expect(detail(() => parseAudioTag(exAudio(1, "mp4a")))).toBe("malformed_tag");
    expect(detail(() => parseAudioTag(Buffer.from([0x90, 0x6d, 0x70])))).toBe("malformed_tag"); // truncated FourCC
  });

  it("ModEx-wrapped audio (CodedFrames and SequenceStart)", () => {
    const ns = Buffer.from([0, 1, 0]);
    expect(parseAudioTag(modEx(0x90, ns, 1, Buffer.concat([Buffer.from("mp4a"), Buffer.from([0x21])])))).toMatchObject({ kind: "frame" });
    expect(cfgChannels(parseAudioTag(modEx(0x90, ns, 0, Buffer.concat([Buffer.from("mp4a"), asc]))))).toBe(2);
    expect(detail(() => parseAudioTag(modEx(0x90, Buffer.from([1]), 1, Buffer.concat([Buffer.from("mp4a"), Buffer.from([0x21])]))))).toBe("malformed_tag"); // < 3 bytes
  });

  it("SequenceEnd is ignored", () => {
    expect(parseAudioTag(exAudio(2, "mp4a"))).toEqual({ kind: "ignore" });
  });

  it("MultichannelConfig: channel count recorded (native flags, custom mapping, unspecified); truncation is malformed", () => {
    expect(parseAudioTag(exAudio(4, "mp4a", Buffer.from([1, 6, 0, 0, 0x06, 0x3f])))).toEqual({ kind: "ignore", channelCount: 6 }); // Native + UI32 flags
    expect(parseAudioTag(exAudio(4, "mp4a", Buffer.from([2, 3, 0, 1, 2])))).toEqual({ kind: "ignore", channelCount: 3 }); // Custom + mapping[3]
    expect(parseAudioTag(exAudio(4, "mp4a", Buffer.from([0, 2])))).toEqual({ kind: "ignore", channelCount: 2 });
    expect(detail(() => parseAudioTag(exAudio(4, "mp4a", Buffer.from([2, 3, 0, 1]))))).toBe("malformed_tag");
    expect(detail(() => parseAudioTag(exAudio(4, "mp4a", Buffer.from([1, 6, 0, 0]))))).toBe("malformed_tag");
    expect(detail(() => parseAudioTag(exAudio(4, "mp4a", Buffer.from([1]))))).toBe("malformed_tag");
  });

  it("legacy AAC is unchanged", () => {
    expect(cfgChannels(parseAudioTag(Buffer.concat([Buffer.from([0xaf, 0]), asc])))).toBe(2);
    expect(parseAudioTag(Buffer.from([0xaf, 1, 0x21]))).toMatchObject({ kind: "frame" });
  });
});

describe("V1: controlled failures (every violation is a MediaError, closing as protocol_error through ctl.fail)", () => {
  it("video FourCCs other than avc1 / hvc1 / av01: vp09, vp08, vvc1, unknown -> unsupported_video_codec", () => {
    for (const cc of ["vp09", "vp08", "vvc1", "xxxx"]) {
      for (const pt of [0, 1, 2, 3]) expect(detail(() => parseVideoTag(exVideo(1, pt, cc, Buffer.alloc(8))))).toBe("unsupported_video_codec");
    }
  });

  it("audio FourCCs other than mp4a, Opus, fLaC and ac-3: ec-3, .mp3, unknown -> unsupported_audio_codec", () => {
    for (const cc of ["ec-3", ".mp3", "xxxx"]) {
      for (const pt of [0, 1, 2, 4]) expect(detail(() => parseAudioTag(exAudio(pt, cc, Buffer.alloc(8))))).toBe("unsupported_audio_codec");
    }
  });

  it("unknown / unsupported video packet types (MPEG2TSSequenceStart 5, reserved 8..15 incl. 15) -> unsupported_packet_type", () => {
    for (const pt of [5, 8, 9, 12, 15]) expect(detail(() => parseVideoTag(exVideo(1, pt, "hvc1", Buffer.alloc(8))))).toBe("unsupported_packet_type");
    // an unknown ModEx-wrapped packet type too
    expect(detail(() => parseVideoTag(modEx(0x80 | (1 << 4), Buffer.from([0, 0, 1]), 9, Buffer.alloc(8))))).toBe("unsupported_packet_type");
  });

  it("unknown / unsupported audio packet types (3, 6, 8..15) -> unsupported_packet_type", () => {
    for (const pt of [3, 6, 8, 9, 14, 15]) expect(detail(() => parseAudioTag(exAudio(pt, "mp4a", Buffer.alloc(8))))).toBe("unsupported_packet_type");
  });

  it("video frame types: 0 and 6, 7 with coded frames are malformed; legacy codec ids other than 7 and 12 are unsupported", () => {
    for (const ft of [0, 6, 7]) expect(detail(() => parseVideoTag(exVideo(ft, 3, "hvc1", hevcNals)))).toBe("malformed_tag");
    expect(detail(() => parseVideoTag(Buffer.from([0x1d, 0, 0, 0, 0])))).toBe("unsupported_video_codec");
    expect(detail(() => parseVideoTag(Buffer.from([0x14, 0, 0, 0, 0])))).toBe("unsupported_video_codec");
  });

  it("the single-tag parsers (parseVideoTag / parseAudioTag) reject a Multitrack packet: the pipeline uses parseVideoMessage / parseAudioMessage", () => {
    for (const mt of [0, 1, 2]) {
      expect(detail(() => parseVideoTag(Buffer.from([0x80 | (1 << 4) | 6, (mt << 4) | 1, ...Buffer.from("hvc1"), 0, 0, 0, 0])))).toBe("unsupported_multitrack");
      expect(detail(() => parseAudioTag(Buffer.from([0x90 | 5, (mt << 4) | 1, ...Buffer.from("mp4a"), 0, 0, 0, 0])))).toBe("unsupported_multitrack");
    }
    expect(detail(() => parseVideoTag(modEx(0x80 | (1 << 4), Buffer.from([0, 0, 1]), 6, Buffer.from([0x01]))))).toBe("unsupported_multitrack");
    expect(detail(() => parseAudioTag(modEx(0x90, Buffer.from([0, 0, 1]), 5, Buffer.from([0x01]))))).toBe("unsupported_multitrack");
  });

  it("through the pipeline each of them calls ctl.fail exactly once (the connection closes as protocol_error)", () => {
    const bad: { video?: Buffer; audio?: Buffer; detail: string }[] = [
      { video: exVideo(1, 0, "vp09", Buffer.alloc(8)), detail: "unsupported_video_codec" },
      { video: exVideo(1, 1, "vvc1", Buffer.alloc(8)), detail: "unsupported_video_codec" },
      { video: exVideo(1, 9, "hvc1"), detail: "unsupported_packet_type" },
      { video: Buffer.from([0x80 | (1 << 4) | 6, 1, ...Buffer.from("hvc1"), 0, 0, 0, 0]), detail: "malformed_tag" }, // P9b: a Multitrack packet is split; OneTrack track 0 holds a frame without data
      { audio: exAudio(1, "ec-3", Buffer.alloc(8)), detail: "unsupported_audio_codec" },
      { audio: exAudio(0, ".mp3", Buffer.alloc(8)), detail: "unsupported_audio_codec" },
      // no transcode dependency (encoder none): Opus, FLAC and AC-3 close as protocol_error (R3.18, D18)
      { audio: exAudio(1, "Opus", Buffer.alloc(8)), detail: "unsupported_audio_codec" },
      { audio: exAudio(1, "fLaC", Buffer.alloc(8)), detail: "unsupported_audio_codec" },
      { audio: exAudio(0, "ac-3", Buffer.alloc(8)), detail: "unsupported_audio_codec" },
      { audio: exAudio(3, "mp4a", Buffer.alloc(8)), detail: "unsupported_packet_type" },
      { audio: Buffer.from([0x90 | 5, 1, ...Buffer.from("mp4a"), 0, 0, 0, 0]), detail: "malformed_tag" }, // P9b: OneTrack track 0 holds a frame without data
    ];
    for (const b of bad) {
      const rec = recorder();
      const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output }, rec.ctl);
      if (b.video) sink.onVideo(0, b.video);
      if (b.audio) sink.onAudio(0, b.audio);
      sink.onVideo(1, b.video ?? Buffer.alloc(0)); // input after fail() is ignored
      expect(rec.of("fail")).toEqual([{ e: "fail", detail: b.detail }]);
    }
  });

  it("through the pipeline the enhanced and legacy paths mix: enhanced hvc1 video + enhanced mp4a audio publish an HEVC stream", () => {
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => 1_700_000_000_000 }, rec.ctl);
    sink.onAudio(0, exAudio(0, "mp4a", Buffer.from([0x12, 0x10])));
    sink.onVideo(0, exVideo(1, 0, "hvc1", hvcC));
    sink.onVideo(0, Buffer.from([0x80 | (5 << 4) | 1, 0])); // Command frame: ignored
    sink.onVideo(0, exVideo(0, 4, "hvc1", encode("colorInfo", {}))); // Metadata: ignored
    sink.onVideo(0, exVideo(1, 1, "hvc1", Buffer.concat([si24(0), hevcNals])));
    sink.onAudio(10, exAudio(2, "mp4a")); // SequenceEnd of the audio: ignored
    sink.onAudio(10, exAudio(1, "mp4a", Buffer.from([0x21, 0x00])));
    sink.onVideo(600, exVideo(2, 3, "hvc1", hevcNals));
    sink.close("unpublished");
    expect(rec.of("fail")).toEqual([]);
    expect(rec.of("init")[0]!.info).toMatchObject({ codecs: "hvc1.1.6.L120.90,mp4a.40.2", width: 1920, height: 1080 });
    expect(rec.of("part").length).toBeGreaterThan(0);
  });
});

describe("V4: multitrack packets (design P9 D11, R3.19)", () => {
  const asc = Buffer.from([0x12, 0x10]);
  const kinds: MultitrackKind[] = ["one", "many", "manycodecs"];
  const ns = Buffer.from([0x00, 0x03, 0xe7]);
  const track = (trackId: number, cc: string, data: Buffer) => ({ trackId, cc, data });
  const ids = (m: { tracks: { trackId: number }[] }): number[] => m.tracks.map((t) => t.trackId);
  const tagOf = <T>(m: { tracks: { tag?: T; error?: MediaError }[] }, i: number): T => {
    const t = m.tracks[i]!;
    if (t.error) throw t.error;
    return t.tag!;
  };
  /** Tracks of a kind: "one" carries the first only. */
  const some = <T>(kind: MultitrackKind, all: T[]): T[] => (kind === "one" ? all.slice(0, 1) : all);

  it("a message without Multitrack gives one entry, track 0 (legacy and enhanced)", () => {
    const m = parseVideoMessage(Buffer.concat([Buffer.from([0x17, 0x00, 0, 0, 0]), avcC]));
    expect(m.multitrack).toBe(false);
    expect(ids(m)).toEqual([0]);
    expect(cfgOf(tagOf(m, 0))).toMatchObject({ codec: "avc1" });
    const e = parseVideoMessage(exVideo(1, 0, "hvc1", hvcC));
    expect(e.multitrack).toBe(false);
    expect(ids(e)).toEqual([0]);
    const a = parseAudioMessage(exAudio(0, "mp4a", asc));
    expect(a.multitrack).toBe(false);
    expect(ids(a)).toEqual([0]);
    expect(parseAudioMessage(Buffer.from([0xaf, 1, 0x21])).tracks[0]).toMatchObject({ trackId: 0, tag: { kind: "frame" } });
  });

  for (const kind of kinds) {
    it(`video ${kind}: SequenceStart, then CodedFrames per track (SI24 composition time, keyframe flag of the message), contexts per track`, () => {
      const cfgs = some(kind, [track(0, "avc1", avcC), track(2, "avc1", avcC), track(7, "avc1", avcC)]);
      const cm = parseVideoMessage(exVideoMultitrack(1, 0, kind, cfgs));
      expect(cm.multitrack).toBe(true);
      expect(ids(cm)).toEqual(cfgs.map((t) => t.trackId));
      for (let i = 0; i < cfgs.length; i++) expect(cfgOf(tagOf(cm, i))).toMatchObject({ codec: "avc1", width: 854, height: 480 });
      const ctx = cfgOf(tagOf(cm, 0)) as never;
      const asked: number[] = [];
      const frames = some(kind, [track(0, "avc1", Buffer.concat([si24(66), avcNals])), track(2, "avc1", Buffer.concat([si24(-33 & 0xffffff), avcNals])), track(7, "avc1", Buffer.concat([si24(0), avcNals]))]);
      const fm = parseVideoMessage(exVideoMultitrack(2, 1, kind, frames), (id) => (asked.push(id), ctx));
      expect(asked).toEqual(frames.map((t) => t.trackId));
      const expectedCts = [66, -33, 0];
      for (let i = 0; i < frames.length; i++) {
        const t = tagOf(fm, i);
        expect(t).toMatchObject({ kind: "frame", keyframe: false, cts: expectedCts[i] });
        expect((t as { data: Buffer }).data.equals(avcNals)).toBe(true);
      }
      expect(tagOf(parseVideoMessage(exVideoMultitrack(1, 3, kind, some(kind, [track(1, "avc1", avcNals), track(2, "avc1", avcNals)])), () => ctx), 0)).toMatchObject({ kind: "frame", keyframe: true, cts: 0 }); // CodedFramesX
    });

    it(`audio ${kind}: SequenceStart, CodedFrames, MultichannelConfig and SequenceEnd per track`, () => {
      const cfg = parseAudioMessage(exAudioMultitrack(0, kind, some(kind, [track(0, "mp4a", asc), track(1, "mp4a", asc)])));
      expect(cfg.multitrack).toBe(true);
      expect(ids(cfg)).toEqual(kind === "one" ? [0] : [0, 1]);
      expect(tagOf(cfg, 0)).toMatchObject({ kind: "config", config: { channels: 2 } });
      const fr = parseAudioMessage(exAudioMultitrack(1, kind, some(kind, [track(1, "mp4a", Buffer.from([0x21, 0x22])), track(0, "mp4a", Buffer.from([0x23]))])));
      expect(ids(fr)).toEqual(kind === "one" ? [1] : [1, 0]);
      expect([...(tagOf(fr, 0) as { data: Buffer }).data]).toEqual([0x21, 0x22]);
      if (kind !== "one") expect([...(tagOf(fr, 1) as { data: Buffer }).data]).toEqual([0x23]);
      expect(tagOf(parseAudioMessage(exAudioMultitrack(4, kind, some(kind, [track(0, "mp4a", Buffer.from([1, 6, 0, 0, 0x06, 0x3f]))]))), 0)).toEqual({ kind: "ignore", channelCount: 6 });
      expect(tagOf(parseAudioMessage(exAudioMultitrack(2, kind, some(kind, [track(0, "mp4a", Buffer.alloc(0))]))), 0)).toEqual({ kind: "ignore" });
    });

    it(`${kind}: ModEx (TimestampOffsetNano) wrapping the Multitrack packet is skipped, video and audio`, () => {
      const v = parseVideoMessage(exVideoMultitrack(1, 0, kind, some(kind, [track(0, "avc1", avcC), track(1, "avc1", avcC)]), ns));
      expect(v.multitrack).toBe(true);
      expect(ids(v)).toEqual(kind === "one" ? [0] : [0, 1]);
      expect(tagOf(v, 0)).toMatchObject({ kind: "config" });
      const a = parseAudioMessage(exAudioMultitrack(1, kind, some(kind, [track(1, "mp4a", Buffer.from([0x21]))]), ns));
      expect(ids(a)).toEqual([1]);
      expect(tagOf(a, 0)).toMatchObject({ kind: "frame" });
    });
  }

  it("ManyTracksManyCodecs: the FourCC is per track; a track with another codec is parsed on its own, an unsupported one is that track's error", () => {
    const m = parseVideoMessage(exVideoMultitrack(1, 0, "manycodecs", [track(0, "avc1", avcC), track(1, "hvc1", hvcC), track(2, "vp09", Buffer.alloc(8)), track(3, "av01", av1C)]));
    expect(ids(m)).toEqual([0, 1, 2, 3]);
    expect(cfgOf(tagOf(m, 0))).toMatchObject({ codec: "avc1" });
    expect(cfgOf(tagOf(m, 1))).toMatchObject({ codec: "hvc1" });
    expect(m.tracks[2]!.error?.detail).toBe("unsupported_video_codec");
    expect(cfgOf(tagOf(m, 3))).toMatchObject({ codec: "av01" });
    const a = parseAudioMessage(exAudioMultitrack(1, "manycodecs", [track(0, "mp4a", Buffer.from([0x21])), track(1, "ec-3", Buffer.from([1, 2])), track(2, "mp4a", Buffer.from([0x22]))]));
    expect(a.tracks[0]).toMatchObject({ trackId: 0, tag: { kind: "frame" } });
    expect(a.tracks[1]!.error?.detail).toBe("unsupported_audio_codec");
    expect(a.tracks[2]).toMatchObject({ trackId: 2, tag: { kind: "frame" } });
  });

  it("an error inside one track (framing, unsupported shared codec, HDR metadata) is that track's error; the others parse", () => {
    const cfg = cfgOf(parseVideoTag(exVideo(1, 0, "hvc1", hvcC))) as never;
    const m = parseVideoMessage(exVideoMultitrack(1, 3, "many", [track(0, "hvc1", hevcNals), track(1, "hvc1", hevcNals.subarray(0, hevcNals.length - 1)), track(2, "hvc1", Buffer.alloc(0))]), () => cfg);
    expect(m.tracks[0]).toMatchObject({ trackId: 0, tag: { kind: "frame" } });
    expect(m.tracks[1]!.error?.detail).toBe("malformed_tag");
    expect(m.tracks[2]!.error?.detail).toBe("malformed_tag");
    expect(parseVideoMessage(exVideoMultitrack(1, 0, "one", [track(3, "vp09", Buffer.alloc(8))])).tracks[0]!.error?.detail).toBe("unsupported_video_codec");
    // Metadata inside Multitrack: AMF0 body per track; an HDR transfer is that track's error
    const sdr = encode("colorInfo", { colorConfig: { transferCharacteristics: 1 } });
    const hdr = encode("colorInfo", { colorConfig: { transferCharacteristics: 16 } });
    const md = parseVideoMessage(exVideoMultitrack(0, 4, "many", [track(0, "hvc1", sdr), track(1, "hvc1", hdr)]));
    expect(md.tracks[0]).toMatchObject({ trackId: 0, tag: { kind: "ignore" } });
    expect(md.tracks[1]!.error?.detail).toBe("hdr_unsupported");
  });

  it("a Command frame with the Multitrack packet type is a command (no tracks to split)", () => {
    const m = parseVideoMessage(Buffer.from([0x80 | (5 << 4) | 6, 0x00]));
    expect(m.multitrack).toBe(false);
    expect(m.tracks).toEqual([{ trackId: 0, tag: { kind: "ignore" } }]);
  });

  it("malformed structure is malformed_tag (video and audio): truncated header, FourCC, trackId, size; a size past the message; stray bytes after the last track; no track at all", () => {
    const v = (...b: number[]): Buffer => Buffer.from([0x80 | (1 << 4) | 6, ...b]);
    const a = (...b: number[]): Buffer => Buffer.from([0x90 | 5, ...b]);
    const cc = (s: string): number[] => [...Buffer.from(s)];
    const cases: [string, number[]][] = [
      ["no multitrack byte", []],
      ["OneTrack: FourCC cut", [0x01, ...cc("hv")]],
      ["OneTrack: no trackId", [0x01, ...cc("hvc1")]],
      ["ManyTracks: no trackId", [0x11, ...cc("hvc1")]],
      ["ManyTracks: size cut", [0x11, ...cc("hvc1"), 0, 0, 0]],
      ["ManyTracks: size past the message", [0x11, ...cc("hvc1"), 0, 0, 0, 5, 1, 2, 3, 4]],
      ["ManyTracks: second track's size past the message", [0x11, ...cc("hvc1"), 0, 0, 0, 1, 0x61, 1, 0, 0, 9, 1]],
      ["ManyTracks: stray byte after the last track", [0x11, ...cc("hvc1"), 0, 0, 0, 1, 0x61, 0x7f]],
      ["ManyTracks: nothing after the shared FourCC", [0x11, ...cc("hvc1")]],
      ["ManyTracksManyCodecs: nothing after the type byte", [0x21]],
      ["ManyTracksManyCodecs: FourCC cut", [0x21, ...cc("hv")]],
      ["ManyTracksManyCodecs: no trackId", [0x21, ...cc("hvc1")]],
      ["ManyTracksManyCodecs: size past the message", [0x21, ...cc("hvc1"), 0, 0, 0, 9, 1]],
    ];
    for (const [name, bytes] of cases) {
      expect(detail(() => parseVideoMessage(v(...bytes))), `video ${name}`).toBe("malformed_tag");
      // the audio packet type nibble is the same position; FourCC "mp4a" in place of "hvc1"
      const audioBytes = Buffer.from(bytes).toString("latin1").replace("hvc1", "mp4a");
      if (bytes.length > 0) expect(detail(() => parseAudioMessage(a(...Buffer.from(audioBytes, "latin1")))), `audio ${name}`).toBe("malformed_tag");
    }
    expect(detail(() => parseAudioMessage(a()))).toBe("malformed_tag");
    expect(detail(() => parseVideoMessage(Buffer.from([0x80 | (1 << 4) | 6])))).toBe("malformed_tag");
    // a size that is exactly the rest is fine (including 0 for a track without data: SequenceEnd)
    expect(tagOf(parseVideoMessage(v(0x12, ...cc("hvc1"), 0, 0, 0, 0)), 0)).toEqual({ kind: "ignore" });
    expect(detail(() => parseVideoMessage(Buffer.from([0x80 | (1 << 4) | 7, 0, 0, 0, 1])))).toBe("malformed_tag"); // ModEx data cut
  });

  it("the packet type inside Multitrack: Multitrack is malformed, ModEx / reserved are unsupported; a reserved multitrack type is unsupported_multitrack", () => {
    const tr = [track(0, "hvc1", Buffer.alloc(4))];
    expect(detail(() => parseVideoMessage(exVideoMultitrack(1, 6, "one", tr)))).toBe("malformed_tag");
    expect(detail(() => parseVideoMessage(exVideoMultitrack(1, 7, "one", tr)))).toBe("unsupported_packet_type");
    expect(detail(() => parseVideoMessage(exVideoMultitrack(1, 5, "one", tr)))).toBe("unsupported_packet_type");
    expect(detail(() => parseVideoMessage(exVideoMultitrack(1, 9, "one", tr)))).toBe("unsupported_packet_type");
    const atr = [track(0, "mp4a", Buffer.alloc(4))];
    expect(detail(() => parseAudioMessage(exAudioMultitrack(5, "one", atr)))).toBe("malformed_tag");
    expect(detail(() => parseAudioMessage(exAudioMultitrack(7, "one", atr)))).toBe("unsupported_packet_type");
    for (const mt of [3, 4, 15]) {
      expect(detail(() => parseVideoMessage(Buffer.from([0x80 | (1 << 4) | 6, (mt << 4) | 1, ...Buffer.from("hvc1"), 0, 0, 0, 0])))).toBe("unsupported_multitrack");
      expect(detail(() => parseAudioMessage(Buffer.from([0x90 | 5, (mt << 4) | 1, ...Buffer.from("mp4a"), 0, 0, 0, 0])))).toBe("unsupported_multitrack");
    }
    // an unsupported inner packet type of audio is the track's error (the caller ignores tracks but 0)
    expect(parseAudioMessage(exAudioMultitrack(3, "one", atr)).tracks[0]!.error?.detail).toBe("unsupported_packet_type");
  });
});
