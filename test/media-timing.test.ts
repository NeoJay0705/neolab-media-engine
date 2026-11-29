import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseAudioSpecificConfig } from "../src/media/aac.js";
import { parseVideoTag } from "../src/media/flv.js";
import { buildPart } from "../src/media/fmp4.js";
import { createMediaPipeline } from "../src/media/pipeline.js";
import { feed, ffmpegDecode, ffmpegFlv, HLS, readFlv, recorder, type FlvTag } from "./helpers/media.js";

const NOW = 1_700_000_000_000;

interface TrafInfo {
  trackId: number;
  baseDts: number;
  samples: { duration: number; size: number; flags: number; cts?: number }[];
}

/** Minimal moof reader: one entry per traf (tfhd track id, tfdt v1 base time, trun v1 samples). */
function parseMoof(buf: Buffer): TrafInfo[] {
  const children = (b: Buffer, start: number, end: number): { type: string; start: number; end: number }[] => {
    const out: { type: string; start: number; end: number }[] = [];
    for (let p = start; p + 8 <= end; ) {
      const size = b.readUInt32BE(p);
      out.push({ type: b.toString("latin1", p + 4, p + 8), start: p + 8, end: p + size });
      p += size;
    }
    return out;
  };
  const moof = children(buf, 0, buf.length).find((x) => x.type === "moof")!;
  return children(buf, moof.start, moof.end)
    .filter((x) => x.type === "traf")
    .map((traf) => {
      const kids = children(buf, traf.start, traf.end);
      const tfhd = kids.find((k) => k.type === "tfhd")!;
      const tfdt = kids.find((k) => k.type === "tfdt")!;
      const trun = kids.find((k) => k.type === "trun")!;
      expect(buf[tfdt.start]).toBe(1);
      expect(buf[trun.start]).toBe(1); // trun v1: signed composition offsets
      const flags = buf.readUIntBE(trun.start + 1, 3);
      const count = buf.readUInt32BE(trun.start + 4);
      let p = trun.start + 12; // version/flags, count, data_offset
      const samples: TrafInfo["samples"] = [];
      for (let i = 0; i < count; i++) {
        const s = { duration: buf.readUInt32BE(p), size: buf.readUInt32BE(p + 4), flags: buf.readUInt32BE(p + 8) } as TrafInfo["samples"][number];
        p += 12;
        if (flags & 0x800) {
          s.cts = buf.readInt32BE(p);
          p += 4;
        }
        samples.push(s);
      }
      return { trackId: buf.readUInt32BE(tfhd.start + 4), baseDts: Number(buf.readBigUInt64BE(tfdt.start + 4)), samples };
    });
}

const audioDts = (t: TrafInfo): number[] => {
  let d = t.baseDts;
  return t.samples.map((s) => {
    const v = d;
    d += s.duration;
    return v;
  });
};

let dir: string;
let a: FlvTag[];
let bframes: FlvTag[];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "media-timing-"));
  ffmpegFlv(join(dir, "a.flv"), { size: "320x240", fps: 30, rate: 44100, seconds: 3, gop: 60 });
  a = readFlv(join(dir, "a.flv"));
  const r = spawnSync(
    "ffmpeg",
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
      "-t", "5",
      "-c:v", "libx264", "-preset", "veryfast", "-bf", "2", "-pix_fmt", "yuv420p", "-g", "60", "-sc_threshold", "0",
      "-c:a", "aac", "-f", "flv", join(dir, "bf.flv"),
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
  bframes = readFlv(join(dir, "bf.flv"));
}, 120_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("audio DTS resync (RTMP clock vs AAC frame grid)", () => {
  const AAC = Buffer.from([0xaf, 0x01, 0x21, 0x20, 0x00]);

  it("an RTMP audio timestamp jump of more than one frame moves DTS forward; slight backward drift never moves it back", () => {
    const videoCfg = a.find((t) => t.type === 9 && t.body[1] === 0)!;
    const audioCfg = a.find((t) => t.type === 8 && t.body[1] === 0)!;
    const video = a.filter((t) => t.type === 9 && t.body[1] === 1 && t.ts <= 700);
    // 44.1 kHz AAC: 23.2 ms per frame; the first video keyframe is at 23 ms, audio before it is dropped. Jump 100 -> 330 ms
    // (> 1 frame ahead), then a clock that runs slightly behind the frame grid.
    const audioTs = [30, 53, 76, 100, 330, 353, 370, 393, 416, 440, 463];
    const audio = audioTs.map((ts): FlvTag => ({ type: 8, ts, body: AAC }));
    const merged = [...video, ...audio].sort((x, y) => x.ts - y.ts || (x.type === 9 ? -1 : 1));

    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, rec.ctl);
    sink.onVideo(0, videoCfg.body);
    sink.onAudio(0, audioCfg.body);
    feed(sink, merged);
    sink.close("unpublished");
    expect(rec.of("fail")).toEqual([]);

    const part0 = rec.of("part")[0]!;
    const aud = parseMoof(part0.bytes).find((t) => t.trackId === 2)!;
    const dts = audioDts(aud);
    const tick = (ms: number): number => Math.round((ms * 44100) / 1000);
    expect(dts.slice(0, 4)).toEqual([0, 1, 2, 3].map((k) => tick(30) + k * 1024)); // within one frame of the grid: grid kept
    expect(dts[4]).toBe(tick(330)); // jumped forward to the RTMP clock
    // afterwards the grid continues in 1024 steps even though the RTMP clock (ts 353 -> 15567 < 15577) is behind
    for (let i = 5; i < dts.length; i++) expect(dts[i]! - dts[i - 1]!, `step ${i}`).toBe(1024);
    expect(dts.length).toBe(audioTs.length);
    for (let i = 1; i < dts.length; i++) expect(dts[i]!).toBeGreaterThan(dts[i - 1]!); // never backward
    // the sample that arrived 'behind' (ts 353) was placed after the previous sample, not at its own earlier time
    expect(dts[5]).toBe(tick(330) + 1024);
    expect(tick(353)).toBeLessThan(dts[5]!);
  });
});

describe("signed composition time", () => {
  it("parseVideoTag decodes positive and negative 24-bit CTS", () => {
    const body = (c: number[]): Buffer => Buffer.from([0x27, 0x01, ...c, 0, 0, 0, 1, 0x41]);
    expect(parseVideoTag(body([0x00, 0x00, 0x21]))).toMatchObject({ kind: "frame", cts: 33 });
    expect(parseVideoTag(body([0xff, 0xff, 0xdf]))).toMatchObject({ kind: "frame", cts: -33 });
    expect(parseVideoTag(body([0x00, 0x00, 0x00]))).toMatchObject({ kind: "frame", cts: 0 });
    expect(parseVideoTag(body([0x7f, 0xff, 0xff]))).toMatchObject({ kind: "frame", cts: 8388607 });
    expect(parseVideoTag(body([0x80, 0x00, 0x00]))).toMatchObject({ kind: "frame", cts: -8388608 });
  });

  it("trun v1 writes composition offsets as signed int32", () => {
    const sample = (dts: number, cts: number) => ({ dts, cts, duration: 3000, data: Buffer.from([1, 2, 3]), keyframe: dts === 0 });
    const part = buildPart(1, [sample(0, 0x21 * 90), sample(3000, -0x21 * 90), sample(6000, -1)], []);
    const v = parseMoof(part).find((t) => t.trackId === 1)!;
    expect(v.samples.map((s) => s.cts)).toEqual([2970, -2970, -1]);
    // raw bytes: -2970 = 0xFFFFF466 as int32
    expect(part.includes(Buffer.from([0xff, 0xff, 0xf4, 0x66]))).toBe(true);
  });

  it("an FFmpeg clip with B-frames (-bf 2) goes through the pipeline; init + segment decode cleanly", () => {
    // the clip does carry composition offsets
    const cts = bframes
      .filter((t) => t.type === 9 && t.body[1] === 1)
      .map((t) => (t.body.readUIntBE(2, 3) << 8) >> 8);
    expect(cts.some((c) => c > 0)).toBe(true);

    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, rec.ctl);
    feed(sink, bframes);
    sink.close("unpublished");
    expect(rec.of("fail")).toEqual([]);
    const init = rec.of("init")[0]!.bytes;
    const seg0 = Buffer.concat(rec.of("part").filter((p) => p.msn === 0).map((p) => p.bytes));
    const parsed = parseMoof(seg0).find((t) => t.trackId === 1)!;
    expect(parsed.samples.some((s) => s.cts !== undefined && s.cts > 0)).toBe(true);
    for (const msn of [0, 1]) {
      const f = join(dir, `bf-${msn}.mp4`);
      writeFileSync(f, Buffer.concat([init, ...rec.of("part").filter((p) => p.msn === msn).map((p) => p.bytes)]));
      expect(ffmpegDecode(f), `segment ${msn}`).toEqual({ status: 0, stderr: "" });
    }
  });
});

describe("V4: AAC frame length and HE-AAC metadata in the pipeline (R3.15)", () => {
  const AAC = Buffer.from([0xaf, 0x01, 0x21, 0x20, 0x00]);
  const cfgTag = (asc: number[]): Buffer => Buffer.from([0xaf, 0x00, ...asc]);
  // 00010 0011 0010 1 0 0: AAC-LC, 48 kHz, stereo, frameLengthFlag = 1 (960 samples)
  const ASC_960 = [0x11, 0x94];
  // 11101 0110 0001 0011 00010 000: type 29 (PS), core 24 kHz, mono core, output 48 kHz, core AAC-LC, 1024 samples
  const ASC_PS = [0xeb, 0x09, 0x88, 0x00];

  function run(asc: number[], audioStepMs: number, seconds: number) {
    const videoCfg = a.find((t) => t.type === 9 && t.body[1] === 0)!;
    const video = a.filter((t) => t.type === 9 && t.body[1] === 1 && t.ts <= seconds * 1000);
    const audio: FlvTag[] = [];
    for (let ts = 0; ts <= seconds * 1000; ts += audioStepMs) audio.push({ type: 8, ts, body: AAC });
    const merged = [...video, ...audio].sort((x, y) => x.ts - y.ts || (x.type === 9 ? -1 : 1));
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, rec.ctl);
    sink.onVideo(0, videoCfg.body);
    sink.onAudio(0, cfgTag(asc));
    feed(sink, merged);
    return { rec, sink };
  }

  it("960-sample config: audio sample durations are 960 ticks at non-final part cuts and at the final flush", () => {
    expect(parseAudioSpecificConfig(Buffer.from(ASC_960)).samplesPerFrame).toBe(960);
    // 48 kHz, 960 samples = 20 ms exactly, so the audio clock and the RTMP clock agree
    const { rec, sink } = run(ASC_960, 20, 1.2);
    sink.close("unpublished");
    expect(rec.of("fail")).toEqual([]);
    const parts = rec.of("part");
    expect(parts.length).toBeGreaterThanOrEqual(3); // several non-final cuts plus the final flush
    let prevEnd: number | null = null;
    parts.forEach((p, i) => {
      const aud = parseMoof(p.bytes).find((t) => t.trackId === 2)!;
      expect(aud.samples.length, `part ${i}`).toBeGreaterThan(0);
      for (const s of aud.samples) expect(s.duration, `part ${i}`).toBe(960);
      if (prevEnd !== null) expect(aud.baseDts, `part ${i} continuous`).toBe(prevEnd);
      prevEnd = aud.baseDts + aud.samples.length * 960;
    });
  });

  it("960-sample config: the 'RTMP clock moved forward by more than one frame' rule uses 960", () => {
    const videoCfg = a.find((t) => t.type === 9 && t.body[1] === 0)!;
    const video = a.filter((t) => t.type === 9 && t.body[1] === 1 && t.ts <= 700);
    // 48 kHz, 960 samples. Frame 3 (ts 101 ms = 4848 ticks) is 1008 ticks ahead of the grid (3840): more than 960 but
    // not more than 1024, so only the 960-sample rule moves it forward.
    const audioTs = [40, 60, 101, 120];
    const audio = audioTs.map((ts): FlvTag => ({ type: 8, ts, body: AAC }));
    const merged = [...video, ...audio].sort((x, y) => x.ts - y.ts || (x.type === 9 ? -1 : 1));
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, rec.ctl);
    sink.onVideo(0, videoCfg.body);
    sink.onAudio(0, cfgTag(ASC_960));
    feed(sink, merged);
    sink.close("unpublished");
    const dts = audioDts(parseMoof(rec.of("part")[0]!.bytes).find((t) => t.trackId === 2)!);
    // 40 ms = 1920 ticks, grid +960; 101 ms moves forward to 4848; then the grid continues in 960 steps (120 ms = 5760 < 5808)
    expect(dts).toEqual([1920, 2880, 4848, 5808]);
  });

  it("InitInfo carries the output sample rate and channels: HE-AAC v2 (core 24 kHz) -> 48000 Hz, 2 channels, mp4a.40.29", () => {
    const { rec, sink } = run(ASC_PS, 43, 1);
    sink.close("unpublished");
    expect(rec.of("fail")).toEqual([]);
    const init = rec.of("init")[0]!;
    expect(init.info).toMatchObject({ channels: 2, sampleRate: 48000 });
    expect(init.info.codecs.endsWith(",mp4a.40.29")).toBe(true);
    // 24 kHz core: 1024 ticks per frame in the part, core-rate timescale
    const aud = parseMoof(rec.of("part")[0]!.bytes).find((t) => t.trackId === 2)!;
    for (const s of aud.samples.slice(0, -1)) expect(s.duration).toBe(1024);
  });

  it("AAC-LC 44.1 kHz stays mp4a.40.2 with the core rate in InitInfo", () => {
    const { rec, sink } = run([0x12, 0x10], 23, 1);
    sink.close("unpublished");
    expect(rec.of("init")[0]!.info).toMatchObject({ channels: 2, sampleRate: 44100 });
    expect(rec.of("init")[0]!.info.codecs.endsWith(",mp4a.40.2")).toBe(true);
  });
});
