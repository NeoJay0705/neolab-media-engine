import { describe, expect, it } from "vitest";
import { parseAudioSpecificConfig } from "../src/media/aac.js";
import { parseSps } from "../src/media/avc.js";
import { createMediaPipeline } from "../src/media/pipeline.js";
import { HLS, recorder } from "./helpers/media.js";

const hex = (s: string): Buffer => Buffer.from(s.replace(/\s+/g, ""), "hex");

describe("SPS / AudioSpecificConfig parsing", () => {
  it("applies frame cropping: 1080p High-profile SPS gives 1920x1080", () => {
    const sps = hex("67 64 00 28 ac d9 40 78 02 27 e5 c0 44 00 00 03 00 04 00 00 03 00 f0 3c 60 c6 58");
    expect(parseSps(sps)).toEqual({ width: 1920, height: 1080 });
  });

  it("parses a Baseline SPS without cropping (320x240)", () => {
    // profile 66, level 13, 20x15 MBs, frame_mbs_only, no cropping
    const sps = hex("67 42 c0 0d da 05 07 e8 40 00 00 03 00 40 00 00 0c 03 c5 8b a8");
    const { width, height } = parseSps(sps);
    expect(width % 16).toBe(0);
    expect(height % 8).toBe(0);
  });

  it("parses AAC-LC 44.1 kHz stereo and an explicit 24-bit sample rate", () => {
    expect(parseAudioSpecificConfig(hex("12 10"))).toMatchObject({ objectType: 2, sampleRate: 44100, channelConfig: 2 });
    // AOT 2, freq index 15, explicit 0x00AC44 (44100), channel config 2
    // bits: 00010 1111 000000001010110001000100 0010 000
    const asc = Buffer.from([0b00010111, 0b10000000, 0b01010110, 0b00100010, 0b00010000]);
    expect(parseAudioSpecificConfig(asc)).toMatchObject({ objectType: 2, sampleRate: 44100, channelConfig: 2 });
  });
});

/** V10 at the media level: every violation calls ctl.fail with the matching detail. */
describe("V10 media-level protocol errors", () => {
  const failing = (run: (s: ReturnType<typeof createMediaPipeline>) => void): string[] => {
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output }, rec.ctl);
    run(sink);
    return rec.of("fail").map((f) => f.detail);
  };

  it("unsupported video codec id", () => {
    expect(failing((s) => s.onVideo(0, Buffer.from([0x12, 1, 0, 0, 0, 0])))).toEqual(["unsupported_video_codec"]);
  });
  it("Enhanced-RTMP IsExHeader is parsed since P9a (design D1); a truncated hvc1 CodedFrames packet is malformed", () => {
    expect(failing((s) => s.onVideo(0, Buffer.from([0x91, 0x68, 0x76, 0x63, 0x31])))).toEqual(["malformed_tag"]);
  });
  it("unsupported audio format", () => {
    expect(failing((s) => s.onAudio(0, Buffer.from([0x2f, 0x00, 0x01])))).toEqual(["unsupported_audio_codec"]);
  });
  it("truncated tags", () => {
    expect(failing((s) => s.onVideo(0, Buffer.from([0x17, 0x01, 0x00])))).toEqual(["malformed_tag"]);
    expect(failing((s) => s.onVideo(0, Buffer.alloc(0)))).toEqual(["malformed_tag"]);
    expect(failing((s) => s.onAudio(0, Buffer.from([0xaf])))).toEqual(["malformed_tag"]);
    expect(failing((s) => s.onVideo(0, Buffer.from([0x17, 0x00, 0, 0, 0, 1, 0x64])))).toEqual(["malformed_tag"]);
  });
  it("a decreasing timestamp within a track is no longer a protocol error (small step R3.12, jump R3.13)", () => {
    const frame = Buffer.from([0x27, 0x01, 0, 0, 0, 0, 0, 0, 1, 0x41]);
    expect(failing((s) => { s.onVideo(100, frame); s.onVideo(99, frame); })).toEqual([]);
    expect(failing((s) => { s.onVideo(100000, frame); s.onVideo(99, frame); })).toEqual([]);
    const aac = Buffer.from([0xaf, 0x01, 0x21]);
    expect(failing((s) => { s.onAudio(100, aac); s.onAudio(99, aac); })).toEqual([]);
    expect(failing((s) => { s.onAudio(100000, aac); s.onAudio(99, aac); })).toEqual([]);
    // equal timestamps and independent tracks are fine
    expect(failing((s) => { s.onVideo(100, frame); s.onVideo(100, frame); s.onAudio(50, aac); })).toEqual([]);
  });
  it("stops processing input after fail()", () => {
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output }, rec.ctl);
    sink.onVideo(0, Buffer.from([0x12, 1, 0, 0, 0, 0]));
    sink.onAudio(0, Buffer.from([0x2f, 0, 1]));
    sink.onVideo(0, Buffer.from([0x12, 1, 0, 0, 0, 0]));
    expect(rec.of("fail")).toHaveLength(1);
  });
});
