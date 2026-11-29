import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Config } from "../src/config/index.js";
import { createMediaPipeline } from "../src/media/pipeline.js";
import { digest, ffmpegFlv, readFlv, recorder, type Ev, type FlvTag, type Recorder } from "./helpers/media.js";
import { parseMoof, sampleDts, type TrafInfo } from "./helpers/moof.js";

// P6 V3: the pipeline with a fake clock and NON-default thresholds (R3.11, R3.12, R3.13, D9).

const NOW = 1_700_000_000_000;
/** Non-default: tolerance 40 (default 100), jump 1500 (derived default for maxSegmentDurationSec 4 would be 2000). */
const H: Config["hls"] = { partTargetMs: 400, segmentTargetMs: 1000, maxSegmentDurationSec: 4, extraWindowSegments: 0, retentionMs: 60000 };
const TOL = 40;
const JUMP = 1500;
const VSTEP = 20; // 50 fps: one video frame is shorter than one 44.1 kHz AAC frame (23.2 ms)
const KEY_EVERY = 50; // keyframe every 1000 ms
const AUDIO_FRAME_MS = (1024 * 1000) / 44100;
const WRAP = 2 ** 32;
/** Allowed A/V alignment error per jump event: integer-ms rounding of the source times (floor of the audio frame time + step). */
const ALIGN_TOL_MS = 2;

let dir: string;
let a: FlvTag[]; // 320x240, 44.1 kHz
let b: FlvTag[]; // 640x360, 48 kHz
let vcfgA: Buffer;
let acfgA: Buffer;
let vcfgB: Buffer;
let acfgB: Buffer;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "media-timeline-pipeline-"));
  ffmpegFlv(join(dir, "a.flv"), { size: "320x240", fps: 30, rate: 44100, seconds: 1, gop: 30 });
  ffmpegFlv(join(dir, "b.flv"), { size: "640x360", fps: 30, rate: 48000, seconds: 1, gop: 30 });
  a = readFlv(join(dir, "a.flv"));
  b = readFlv(join(dir, "b.flv"));
  const cfg = (t: FlvTag[], type: number): Buffer => t.find((x) => x.type === type && x.body[1] === 0)!.body;
  vcfgA = cfg(a, 9);
  acfgA = cfg(a, 8);
  vcfgB = cfg(b, 9);
  acfgB = cfg(b, 8);
}, 60_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/**
 * FLV video frame body: one NAL with a 4-byte length prefix (the avcC of the ffmpeg configs uses 4) carrying the frame
 * index, so that a sample read back from a part can be traced to its source time.
 */
const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const vFrame = (key: boolean, cts = 0, idx = 0): Buffer =>
  Buffer.from([key ? 0x17 : 0x27, 1, (cts >> 16) & 0xff, (cts >> 8) & 0xff, cts & 0xff, 0, 0, 0, 5, key ? 0x65 : 0x41, ...u32(idx)]);
const aFrame = (idx: number): Buffer => Buffer.from([0xaf, 0x01, ...u32(idx)]);

/** A track clock: raw = base + t, plus `delta` for every jump whose time is <= t (mod 2^32). */
interface Clock {
  base: number;
  jumps?: { at: number; delta: number }[];
}
const rawOf = (c: Clock, t: number): number => {
  let v = c.base + t;
  for (const j of c.jumps ?? []) if (t >= j.at) v += j.delta;
  return ((v % WRAP) + WRAP) % WRAP;
};

interface Harness {
  rec: Recorder;
  sink: ReturnType<typeof createMediaPipeline>;
  wall: { now: number };
  /** Sends the frames of source time [from, to): video every 20 ms, audio every 23.2 ms; video first on ties. */
  drive(o: { from: number; to: number; v: Clock; a: Clock; keyframes?: (i: number) => boolean; cts?: number; videoOnly?: (i: number) => boolean }): void;
}

function harness(deps: { thresholds?: boolean } = {}): Harness {
  const rec = recorder();
  const wall = { now: NOW };
  const sink = createMediaPipeline(
    {
      hls: H,
      logger: rec.logger,
      output: rec.output,
      now: () => wall.now,
      ...(deps.thresholds === false ? {} : { timestampToleranceMs: TOL, timestampJumpMs: JUMP }),
    },
    rec.ctl,
  );
  return {
    rec,
    sink,
    wall,
    drive(o) {
      const frames: { t: number; video: boolean; i: number }[] = [];
      for (let i = Math.ceil(o.from / VSTEP); i * VSTEP < o.to; i++) frames.push({ t: i * VSTEP, video: true, i });
      for (let k = Math.ceil((o.from * 44100) / 1024000); Math.floor((k * 1024000) / 44100) < o.to; k++) {
        const t = Math.floor((k * 1024000) / 44100);
        if (t >= o.from) frames.push({ t, video: false, i: k });
      }
      frames.sort((x, y) => x.t - y.t || (x.video ? -1 : 1));
      const isKey = o.keyframes ?? ((i: number) => i % KEY_EVERY === 0);
      for (const f of frames) {
        if (f.video) sink.onVideo(rawOf(o.v, f.t), vFrame(isKey(f.i), o.cts ?? 0, f.i));
        else sink.onAudio(rawOf(o.a, f.t), aFrame(f.i));
      }
    },
  };
}

function configs(h: Harness, which: "a" | "b" = "a"): void {
  h.sink.onVideo(0, which === "a" ? vcfgA : vcfgB);
  h.sink.onAudio(0, which === "a" ? acfgA : acfgB);
}

interface PartInfo {
  msn: number;
  index: number;
  v?: TrafInfo;
  a?: TrafInfo;
  /** Source time (ms) of every video / audio sample, from the frame index in its payload. */
  vSrc: number[];
  aSrc: number[];
}
const parts = (rec: Recorder): PartInfo[] =>
  rec.of("part").map((p) => {
    const t = parseMoof(p.bytes);
    const v = t.find((x) => x.trackId === 1);
    const au = t.find((x) => x.trackId === 2);
    // mdat: video samples, then audio samples (fmp4.ts buildPart)
    let pos = p.bytes.readUInt32BE(0) + 8;
    const vSrc = (v?.samples ?? []).map((s) => {
      const idx = p.bytes.readUInt32BE(pos + s.size - 4);
      pos += s.size;
      return idx * VSTEP;
    });
    const aSrc = (au?.samples ?? []).map((s) => {
      const idx = p.bytes.readUInt32BE(pos + s.size - 4);
      pos += s.size;
      return Math.floor((idx * 1024000) / 44100);
    });
    return { msn: p.msn, index: p.index, v, a: au, vSrc, aSrc };
  });

const discontinuities = (rec: Recorder): Extract<Ev, { e: "segmentStart" }>[] => rec.of("segmentStart").filter((s) => s.discontinuity);

/** Per track: every sample DTS strictly increases over the whole output, and every tfdt is non-decreasing. */
function expectTfdtMonotonic(ps: PartInfo[]): void {
  for (const key of ["v", "a"] as const) {
    let lastBase = -1;
    let lastDts = -1;
    for (const p of ps) {
      const t = p[key];
      if (!t) continue;
      expect(t.baseDts, `${key} tfdt msn ${p.msn}.${p.index}`).toBeGreaterThanOrEqual(lastBase);
      lastBase = t.baseDts;
      for (const d of sampleDts(t)) {
        expect(d, `${key} sample msn ${p.msn}.${p.index}`).toBeGreaterThan(lastDts);
        lastDts = d;
      }
    }
  }
}

/**
 * A/V alignment at the new range, measured per sample against the source time (read from the payloads):
 * skew = output time - source time. For every audio sample of the segments from `fromMsn` on, its skew differs from the
 * skew of the video sample nearest in source time by at most ALIGN_TOL_MS per jump event (RTMP timestamps are integer ms,
 * the 44.1 kHz audio interval is 23.2 ms; D6 moves the track that keeps its clock by S - (lastOut + step)).
 */
function expectAligned(ps: PartInfo[], fromMsn: number, events = 1): void {
  const vs: { src: number; skew: number }[] = [];
  const as: { src: number; skew: number }[] = [];
  for (const p of ps) {
    if (p.msn < fromMsn) continue;
    if (p.v) sampleDts(p.v).forEach((d, k) => vs.push({ src: p.vSrc[k]!, skew: d / 90 - p.vSrc[k]! }));
    if (p.a) sampleDts(p.a).forEach((d, k) => as.push({ src: p.aSrc[k]!, skew: (d * 1000) / 44100 - p.aSrc[k]! }));
  }
  expect(vs.length).toBeGreaterThan(20);
  expect(as.length).toBeGreaterThan(20);
  const lo = Math.min(...vs.map((x) => x.src));
  const hi = Math.max(...vs.map((x) => x.src));
  let checked = 0;
  for (const x of as) {
    if (x.src < lo || x.src > hi) continue;
    const nearest = vs.reduce((m, y) => (Math.abs(y.src - x.src) < Math.abs(m.src - x.src) ? y : m));
    expect(Math.abs(x.skew - nearest.skew), `audio src ${x.src}`).toBeLessThanOrEqual(ALIGN_TOL_MS * events);
    checked++;
  }
  expect(checked).toBeGreaterThan(20);
}

/** First video sample of the first part of segment `msn`: DTS in ms. */
const segStartMs = (ps: PartInfo[], msn: number): number => ps.find((p) => p.msn === msn && p.index === 0)!.v!.baseDts / 90;

describe("V3: configuration and ignored tags are not timestamp events (R3.11)", () => {
  /** Baseline stream vs the same stream with config / ignored tags re-sent with timestamp 0 every 7th frame. */
  function resent(base: number): { baseline: Harness; noisy: Harness } {
    const baseline = harness();
    configs(baseline);
    baseline.drive({ from: 0, to: 4000, v: { base }, a: { base } });
    baseline.sink.close("unpublished");

    const noisy = harness();
    configs(noisy);
    for (let t = 0; t < 4000; t += 400) {
      noisy.drive({ from: t, to: t + 400, v: { base }, a: { base } });
      noisy.sink.onVideo(0, vcfgA); // unchanged configs with timestamp 0
      noisy.sink.onAudio(0, acfgA);
      noisy.sink.onVideo(0, Buffer.from([0x57, 0, 0, 0, 0])); // video info / command frame (ignored)
      noisy.sink.onVideo(0, Buffer.from([0x27, 0x02, 0, 0, 0])); // end of sequence (ignored)
    }
    noisy.sink.close("unpublished");
    return { baseline, noisy };
  }

  it("unchanged configs and ignored tags re-sent with timestamp 0: no new init, no new segment, output identical", () => {
    const { baseline, noisy } = resent(1000);
    expect(noisy.rec.of("fail")).toEqual([]);
    expect(noisy.rec.of("init")).toHaveLength(1);
    expect(noisy.rec.of("segmentStart").every((s) => !s.discontinuity)).toBe(true);
    expect(digest(noisy.rec.events)).toEqual(digest(baseline.rec.events));
    expect(noisy.rec.of("segmentEnd").length).toBeGreaterThanOrEqual(3);
  });

  it("also with timestamps above 2^31: the re-sent timestamp 0 neither wraps nor jumps", () => {
    const base = 2 ** 31 + 12345;
    const { baseline, noisy } = resent(base);
    expect(noisy.rec.of("fail")).toEqual([]);
    expect(noisy.rec.of("init")).toHaveLength(1);
    expect(discontinuities(noisy.rec)).toHaveLength(0);
    expect(digest(noisy.rec.events)).toEqual(digest(baseline.rec.events));
    // output keeps the input timestamps (offset 0)
    expect(segStartMs(parts(noisy.rec), 0)).toBe(base);
  });

  it("a CHANGED config re-sent with timestamp 0 follows R3.4 (new init + discontinuity) and does not disturb the timeline", () => {
    const h = harness();
    configs(h);
    h.drive({ from: 0, to: 2000, v: { base: 1000 }, a: { base: 1000 } });
    h.sink.onVideo(0, vcfgB);
    h.sink.onAudio(0, acfgB);
    h.drive({ from: 2000, to: 5000, v: { base: 1000 }, a: { base: 1000 } });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    expect(h.rec.of("init").map((i) => i.version)).toEqual([0, 1]);
    expect(discontinuities(h.rec)).toHaveLength(1);
    expect(discontinuities(h.rec)[0]!.initVersion).toBe(1);
    expectTfdtMonotonic(parts(h.rec));
  });
});

describe("V3: small backward video step keeps the PTS (R3.12)", () => {
  it("a 16 ms backward step: trun DTS strictly increases, DTS + CTS stays the source PTS", () => {
    const h = harness();
    configs(h);
    const CTS = 80;
    // raw video timestamps: 20 ms steps, with frame 10 at -16 ms behind its predecessor (within tolerance 40)
    const raws: number[] = [];
    for (let i = 0; i < 120; i++) raws.push(1000 + i * VSTEP);
    raws[10] = raws[9]! - 16;
    raws[11] = raws[9]! + VSTEP; // back on the grid
    for (let i = 0; i < raws.length; i++) h.sink.onVideo(raws[i]!, vFrame(i % KEY_EVERY === 0, CTS));
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    expect(discontinuities(h.rec)).toHaveLength(0);

    const samples: { dts: number; cts: number }[] = [];
    for (const p of parts(h.rec)) {
      const dts = sampleDts(p.v!);
      p.v!.samples.forEach((s, k) => samples.push({ dts: dts[k]!, cts: s.cts! }));
    }
    expect(samples).toHaveLength(raws.length);
    for (let i = 0; i < raws.length; i++) {
      expect(samples[i]!.dts + samples[i]!.cts, `PTS of frame ${i}`).toBe((raws[i]! + CTS) * 90);
      if (i > 0) expect(samples[i]!.dts).toBeGreaterThan(samples[i - 1]!.dts);
    }
    // frame 10 was moved forward to lastOut + 1 and its composition offset reduced by the same amount
    expect(samples[10]!.dts).toBe((raws[9]! + 1) * 90);
    expect(samples[10]!.cts).toBe((CTS - 17) * 90);
    expect(samples[9]!.dts).toBe(raws[9]! * 90);
  });

  it("the thresholds come from PipelineDeps: -60 ms is beyond tolerance 40 (a jump), +1800 ms is beyond jump 1500", () => {
    const run = (raw: (i: number) => number, thresholds: boolean): number => {
      const h = harness({ thresholds });
      configs(h);
      for (let i = 0; i < 200; i++) h.sink.onVideo(raw(i), vFrame(i % KEY_EVERY === 0));
      h.sink.close("unpublished");
      return discontinuities(h.rec).length;
    };
    const back60 = (i: number): number => (i < 60 ? 1000 + i * VSTEP : 1000 + i * VSTEP - 60 - VSTEP); // -60 ms at i = 60
    expect(run(back60, true)).toBe(1); // |d| = 60 > 40
    expect(run(back60, false)).toBe(0); // defaults: tolerance 100
    const fwd = (i: number): number => (i < 60 ? 1000 + i * VSTEP : 1000 + i * VSTEP + 1800);
    expect(run(fwd, true)).toBe(1); // 1820 > jump 1500
    expect(run(fwd, false)).toBe(0); // derived default for maxSegmentDurationSec 4: 2000
  });
});

describe("V3: timestamp jump after ready (R3.13)", () => {
  const T = 3000; // a keyframe (index 150)

  it("jump on the keyframe: exactly one discontinuity segment, same initVersion, programDateTime = fake now, the keyframe starts it", () => {
    const h = harness();
    configs(h);
    const v: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
    const a2: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
    h.drive({ from: 0, to: T, v, a: a2 });
    const before = h.rec.of("segmentStart").length;
    h.wall.now = NOW + 777_000; // the wall clock when the jumping keyframe arrives
    h.drive({ from: T, to: T + 3000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);

    const d = discontinuities(h.rec);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ initVersion: 0, programDateTime: NOW + 777_000, msn: before });
    expect(h.rec.of("init")).toHaveLength(1);
    // the flushed segment ended, a hint announced part 0 of the new one, then the segment started
    const iStart = h.rec.events.indexOf(d[0]!);
    expect(h.rec.events[iStart - 1]).toMatchObject({ e: "hint", msn: d[0]!.msn, index: 0 });
    expect(h.rec.events[iStart - 2]).toMatchObject({ e: "segmentEnd", msn: d[0]!.msn - 1 });

    const ps = parts(h.rec);
    const first = ps.find((p) => p.msn === d[0]!.msn && p.index === 0)!;
    // the keyframe itself is the first sample (sync flag), starting at the range start = last output + part target
    expect(first.v!.samples[0]!.flags).toBe(0x02000000);
    const oldEnd = Math.max(...ps.filter((p) => p.msn < d[0]!.msn).map((p) => (sampleDts(p.v!).at(-1)! + p.v!.samples.at(-1)!.duration) / 90));
    expect(first.v!.baseDts / 90).toBeGreaterThanOrEqual(oldEnd);
    expect(first.v!.baseDts / 90).toBeLessThanOrEqual(oldEnd + H.partTargetMs + VSTEP);
    expectTfdtMonotonic(ps);
    expectAligned(ps, d[0]!.msn);
    // msn is continuous
    const starts = h.rec.of("segmentStart");
    expect(starts.map((s) => s.msn)).toEqual(starts.map((_, i) => i));
  });

  it("jump on a non-keyframe: waits for the next keyframe of the new range; frames in between are dropped", () => {
    const h = harness();
    configs(h);
    const J = 3200; // not a keyframe
    const v: Clock = { base: 5000, jumps: [{ at: J, delta: 60000 }] };
    const a2: Clock = { base: 5000, jumps: [{ at: J, delta: 60000 }] };
    h.drive({ from: 0, to: 4000, v, a: a2 });
    h.wall.now = NOW + 555_000;
    h.drive({ from: 4000, to: 7000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    const d = discontinuities(h.rec);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ initVersion: 0, programDateTime: NOW + 555_000 });
    const ps = parts(h.rec);
    expectTfdtMonotonic(ps);
    expectAligned(ps, d[0]!.msn);
  });

  it("video-only jump (audio keeps its clock): audio is present in part 0 of the new segment, aligned within one audio frame", () => {
    const h = harness();
    configs(h);
    const v: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
    const a2: Clock = { base: 5000 };
    h.drive({ from: 0, to: T, v, a: a2 });
    h.wall.now = NOW + 321_000;
    h.drive({ from: T, to: T + 3000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    const d = discontinuities(h.rec);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ initVersion: 0, programDateTime: NOW + 321_000 });
    const ps = parts(h.rec);
    const p0 = ps.find((p) => p.msn === d[0]!.msn && p.index === 0)!;
    expect(p0.a, "part 0 of the new segment has audio").toBeDefined();
    expect(p0.a!.samples.length).toBeGreaterThan(0);
    expectTfdtMonotonic(ps);
    expectAligned(ps, d[0]!.msn);
  });

  it("audio-only jump (video keeps its clock): no discontinuity from the video side, one jump, still aligned", () => {
    const h = harness();
    configs(h);
    const v: Clock = { base: 5000 };
    const a2: Clock = { base: 5000, jumps: [{ at: T + 5, delta: 60000 }] };
    h.drive({ from: 0, to: T + 3000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    const d = discontinuities(h.rec);
    expect(d).toHaveLength(1);
    const ps = parts(h.rec);
    expectTfdtMonotonic(ps);
    expectAligned(ps, d[0]!.msn);
  });

  it("both tracks jump, video first, with old-clock audio frames interleaved: one discontinuity, aligned", () => {
    const h = harness();
    configs(h);
    const v: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
    const a2: Clock = { base: 5000, jumps: [{ at: T + 60, delta: 60000 }] }; // 2-3 old-clock audio frames after the video jump
    h.drive({ from: 0, to: T + 3000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    const d = discontinuities(h.rec);
    expect(d).toHaveLength(1);
    expect(d[0]!.initVersion).toBe(0);
    const ps = parts(h.rec);
    expectTfdtMonotonic(ps);
    expectAligned(ps, d[0]!.msn);
    // the audio of part 0 of the new segment starts within one frame of the video (old-clock frames dropped or aligned)
    const p0 = ps.find((p) => p.msn === d[0]!.msn && p.index === 0)!;
    expect(p0.a).toBeDefined();
  });

  it("stale-audio drop: with audio 100 ms behind video, the first segment after the jump has no audio more than one frame before its start", () => {
    const h = harness();
    configs(h);
    const v: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
    const a2: Clock = { base: 4900, jumps: [{ at: T + 60, delta: 60000 }] }; // audio timestamps 100 ms behind, old-clock frames after the jump
    h.drive({ from: 0, to: T + 3000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    const d = discontinuities(h.rec);
    expect(d).toHaveLength(1);
    const ps = parts(h.rec);
    const start = segStartMs(ps, d[0]!.msn);
    const first = ps.filter((p) => p.msn === d[0]!.msn).flatMap((p) => (p.a ? sampleDts(p.a) : []));
    expect(first.length).toBeGreaterThan(10);
    for (const dts of first) expect((dts * 1000) / 44100, "audio dts in the first segment after the jump").toBeGreaterThanOrEqual(start - AUDIO_FRAME_MS - 1);
    expectTfdtMonotonic(ps);
    // the segments after it are not subject to the drop: audio there is complete (one frame per 23.2 ms)
    const later = ps.filter((p) => p.msn === d[0]!.msn + 1).flatMap((p) => p.aSrc);
    for (let i = 1; i < later.length; i++) expect(later[i]! - later[i - 1]!).toBeLessThanOrEqual(24);
  });

  it("both tracks jump, audio first: one discontinuity, aligned", () => {
    const h = harness();
    configs(h);
    const v: Clock = { base: 5000, jumps: [{ at: T + 80, delta: 60000 }] };
    const a2: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
    h.drive({ from: 0, to: T + 4000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    const d = discontinuities(h.rec);
    expect(d).toHaveLength(1);
    const ps = parts(h.rec);
    expectTfdtMonotonic(ps);
    expectAligned(ps, d[0]!.msn);
  });

  it("both tracks jump back to 0, video first, old-clock audio interleaved: one discontinuity, output never decreases", () => {
    const h = harness();
    configs(h);
    const back = -(5000 + T);
    const v: Clock = { base: 5000, jumps: [{ at: T, delta: back }] };
    const a2: Clock = { base: 5000, jumps: [{ at: T + 60, delta: back }] };
    h.drive({ from: 0, to: T + 3000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    const d = discontinuities(h.rec);
    expect(d).toHaveLength(1);
    const ps = parts(h.rec);
    expectTfdtMonotonic(ps);
    expectAligned(ps, d[0]!.msn);
  });

  it("a second jump while the first is pending still gives one discontinuity segment", () => {
    const h = harness();
    configs(h);
    const J = 3200; // non-keyframe: pending until 4000
    const v: Clock = { base: 5000, jumps: [{ at: J, delta: 60000 }, { at: J + 300, delta: 60000 }] };
    const a2: Clock = { base: 5000, jumps: [{ at: J + 360, delta: 120000 }] };
    h.drive({ from: 0, to: 7000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    const d = discontinuities(h.rec);
    expect(d).toHaveLength(1);
    const ps = parts(h.rec);
    expectTfdtMonotonic(ps);
    expectAligned(ps, d[0]!.msn);
  });
});

describe("V3: jump combined with configuration changes", () => {
  const T = 3000;

  it("jump, then a changed config while pending: one discontinuity segment with the new initVersion and a re-anchored programDateTime", () => {
    const h = harness();
    configs(h);
    const J = 3200; // non-keyframe, so the segment stays pending until the keyframe at 4000
    const v: Clock = { base: 5000, jumps: [{ at: J, delta: 60000 }] };
    const a2: Clock = { base: 5000, jumps: [{ at: J, delta: 60000 }] };
    h.drive({ from: 0, to: 3600, v, a: a2 });
    expect(h.rec.of("segmentEnd").length).toBeGreaterThan(0);
    const startsBefore = h.rec.of("segmentStart").length;
    h.sink.onVideo(rawOf(v, 3600), vcfgB); // changed configuration while pending (cutter closed)
    h.sink.onAudio(rawOf(a2, 3600), acfgB);
    h.wall.now = NOW + 888_000;
    h.drive({ from: 3600, to: 7000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    expect(h.rec.of("segmentStart").length).toBeGreaterThan(startsBefore);
    const d = discontinuities(h.rec);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ initVersion: 1, programDateTime: NOW + 888_000 });
    const inits = h.rec.of("init");
    expect(inits.map((i) => i.version)).toEqual([0, 1]);
    expect(inits[1]!.info).toMatchObject({ width: 640, height: 360, sampleRate: 48000 });
    // audio is on the 48 kHz tick grid after the rate change
    const ps = parts(h.rec);
    const p0 = ps.find((p) => p.msn === d[0]!.msn && p.index === 0)!;
    expect(p0.a).toBeDefined();
    expect(Math.abs((p0.a!.baseDts * 1000) / 48000 - p0.v!.baseDts / 90)).toBeLessThanOrEqual((1024 * 1000) / 48000);
    for (const p of ps.filter((x) => x.msn >= d[0]!.msn && x.v && x.a)) {
      expect(Math.abs((p.a!.baseDts * 1000) / 48000 - p.v!.baseDts / 90), `msn ${p.msn}.${p.index}`).toBeLessThanOrEqual((1024 * 1000) / 48000);
    }
  });

  it("a later config-change-only discontinuity does not re-anchor programDateTime", () => {
    const h = harness();
    configs(h);
    const v: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
    const a2: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
    h.drive({ from: 0, to: T, v, a: a2 });
    h.wall.now = NOW + 100_000;
    h.drive({ from: T, to: T + 3000, v, a: a2 }); // jump segment anchored at NOW + 100000
    h.wall.now = NOW + 9_999_000; // a config change must not read the clock again
    h.sink.onVideo(rawOf(v, T + 3000), vcfgB);
    h.sink.onAudio(rawOf(a2, T + 3000), acfgB);
    h.drive({ from: T + 3000, to: T + 6000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    const d = discontinuities(h.rec);
    expect(d).toHaveLength(2);
    expect(d[0]).toMatchObject({ initVersion: 0, programDateTime: NOW + 100_000 });
    expect(d[1]!.initVersion).toBe(1);
    const ps = parts(h.rec);
    const expected = NOW + 100_000 + (segStartMs(ps, d[1]!.msn) - segStartMs(ps, d[0]!.msn));
    expect(d[1]!.programDateTime).toBe(Math.round(expected));
    expect(d[1]!.programDateTime).not.toBe(NOW + 9_999_000);
  });
});

describe("V3: jump before ready (R3.13, D8)", () => {
  it("a jump before the first part: no discontinuity, one init, the first segment restarts at the next keyframe", () => {
    const h = harness();
    configs(h);
    const J = 200; // the first part (400 ms) is not out yet
    const v: Clock = { base: 5000, jumps: [{ at: J, delta: 60000 }] };
    const a2: Clock = { base: 5000, jumps: [{ at: J, delta: 60000 }] };
    h.drive({ from: 0, to: J, v, a: a2 });
    expect(h.rec.of("ready")).toHaveLength(0);
    h.wall.now = NOW + 444_000;
    h.drive({ from: J, to: 4000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    expect(h.rec.of("init")).toHaveLength(1);
    const starts = h.rec.of("segmentStart");
    expect(starts[0]).toMatchObject({ msn: 0, initVersion: 0, discontinuity: false });
    expect(starts.every((s) => !s.discontinuity)).toBe(true);
    // the unpublished segment was discarded: the stream (re)starts at the keyframe at t = 1000 (anchor cleared)
    expect(starts[0]!.programDateTime).toBe(NOW + 444_000);
    const ps = parts(h.rec);
    expect(ps[0]!.msn).toBe(0);
    expectTfdtMonotonic(ps);
  });

  it("a jump before ready, then a CHANGED video config before the next keyframe: the init built for the first segment reflects config B (R3.4), version 0, no discontinuity", () => {
    const h = harness();
    configs(h); // config A (320x240)
    const J = 200; // non-keyframe; the cutter is open (keyframe at 0) but no part is out yet
    const v: Clock = { base: 5000, jumps: [{ at: J, delta: 60000 }] };
    const a2: Clock = { base: 5000, jumps: [{ at: J, delta: 60000 }] };
    h.drive({ from: 0, to: 400, v, a: a2 }); // the jump at 200 discards the unpublished segment
    expect(h.rec.of("ready")).toHaveLength(0);
    expect(h.rec.of("part")).toHaveLength(0);
    h.sink.onVideo(rawOf(v, 400), vcfgB); // changed config (640x360) while no segment is open, before the next keyframe
    h.drive({ from: 400, to: 4000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    expect(h.rec.of("ready")).toHaveLength(1);
    const inits = h.rec.of("init");
    expect(inits).toHaveLength(1);
    expect(inits[0]!.version).toBe(0);
    expect(inits[0]!.info).toMatchObject({ width: 640, height: 360 });
    expect(inits[0]!.bytes.includes(vcfgB.subarray(5))).toBe(true); // the avcC of config B
    expect(inits[0]!.bytes.includes(vcfgA.subarray(5))).toBe(false);
    const starts = h.rec.of("segmentStart");
    expect(starts[0]).toMatchObject({ msn: 0, initVersion: 0, discontinuity: false });
    expect(discontinuities(h.rec)).toHaveLength(0);
  });

  it("an audio-only jump before ready is also silent", () => {
    const h = harness();
    configs(h);
    const v: Clock = { base: 5000 };
    const a2: Clock = { base: 5000, jumps: [{ at: 150, delta: 60000 }] };
    h.drive({ from: 0, to: 4000, v, a: a2 });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    expect(discontinuities(h.rec)).toHaveLength(0);
    expect(h.rec.of("init")).toHaveLength(1);
    expectTfdtMonotonic(parts(h.rec));
  });
});

describe("V3: waiting for the first keyframe after a discontinuity is bounded (D9, R5.1)", () => {
  const T = 3000;
  const noKeys = (i: number): boolean => i < T / VSTEP && i % KEY_EVERY === 0; // no keyframe after the event

  it("after a jump: segment_too_long once a video frame is more than 4 s after the last flushed frame", () => {
    const h = harness();
    configs(h);
    const v: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
    const a2: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
    h.drive({ from: 0, to: T, v, a: a2 });
    expect(h.rec.of("fail")).toEqual([]);
    h.drive({ from: T, to: T + 10000, v, a: a2, keyframes: noKeys });
    expect(h.rec.of("fail")).toEqual([{ e: "fail", detail: "segment_too_long" }]);
  });

  it("after a config change: segment_too_long as well", () => {
    const h = harness();
    configs(h);
    const v: Clock = { base: 5000 };
    h.drive({ from: 0, to: T, v, a: v });
    h.sink.onVideo(rawOf(v, T), vcfgB);
    h.sink.onAudio(rawOf(v, T), acfgB);
    h.drive({ from: T, to: T + 10000, v, a: v, keyframes: noKeys });
    expect(h.rec.of("fail")).toEqual([{ e: "fail", detail: "segment_too_long" }]);
  });

  it("the bound is exact: 4000 ms after the last flushed video frame is the limit", () => {
    // Last video frame flushed: source 2980 -> out 7980. Last audio before the jump: source 2995 -> out 7995. The jump
    // frame (source 3000) starts the new range at S = 7995 + partTarget 400 = 8395; a frame at source 3000 + x has out
    // 8395 + x, i.e. 415 + x after the last flushed frame. x = 3580 -> 3995 ms (accepted), x = 3600 -> 4015 ms (fails).
    const failures = (keyAt: number): string[] => {
      const h = harness();
      configs(h);
      const v: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
      const a2: Clock = { base: 5000, jumps: [{ at: T, delta: 60000 }] };
      h.drive({ from: 0, to: T, v, a: a2 });
      h.drive({ from: T, to: T + 6000, v, a: a2, keyframes: (i) => i * VSTEP === keyAt });
      return h.rec.of("fail").map((f) => f.detail);
    };
    expect(failures(T + 3580)).toEqual([]);
    expect(failures(T + 3600)).toEqual(["segment_too_long"]);
  });
});

describe("V3: a normal stream is unchanged", () => {
  it("a stream with continuous timestamps never reports a discontinuity or a fail, and keeps its timestamps", () => {
    const h = harness();
    configs(h);
    h.drive({ from: 0, to: 6000, v: { base: 1234 }, a: { base: 1234 } });
    h.sink.close("unpublished");
    expect(h.rec.of("fail")).toEqual([]);
    expect(discontinuities(h.rec)).toHaveLength(0);
    expect(segStartMs(parts(h.rec), 0)).toBe(1234);
  });
});
