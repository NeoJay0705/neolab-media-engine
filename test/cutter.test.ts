import { describe, expect, it } from "vitest";
import { Cutter, type CutterOutput, type CutterPart } from "../src/media/cutter.js";
import type { AudioSample, VideoSample } from "../src/media/fmp4.js";
import { Scheduler, type SchedulerCommand } from "../src/media/scheduler.js";
import { createLogger } from "../src/log/index.js";
import { goldenTrack } from "./helpers/golden.js";

const PART = 500 * 90;
const SEG = 2000 * 90;
const MAX = 12 * 90000;
const SEED_V1 = 11;

type CEv =
  | { e: "segmentStart"; msn: number; startDts: number }
  | { e: "part"; p: CutterPart }
  | { e: "hint"; msn: number; index: number }
  | { e: "segmentEnd"; msn: number; durationTicks: number; videoFrames: number; firstVideoDts: number; lastVideoDts: number };

/**
 * P9 follow mode: the segment decisions are the Scheduler's, the Cutter follows them. This is the synchronous primary wiring
 * (what RenditionPipeline does for the primary) reduced to the cutter's own events: the scheduler sees each frame first, its
 * `start` command makes the frame the cutter's segment start (`begin`, or the `boundary` that closes the open segment) and an
 * `end{flush}` flushes the cutter.
 */
class Follow {
  private start: Extract<SchedulerCommand, { type: "start" }> | undefined;
  private fmt = { audioRate: 48000, audioFrameSamples: 1024 };
  readonly scheduler = new Scheduler({ partTargetTicks: PART, segmentTargetTicks: SEG, maxSegmentTicks: MAX, now: () => 0, canStart: () => true });

  constructor(private readonly cutter: Cutter) {
    this.scheduler.markPublished();
    this.scheduler.subscribe((c) => {
      if (c.type === "start") this.start = c;
      else if (c.type === "end" && c.reason === "flush") this.cutter.flush({ hintNext: c.hintNext });
    });
  }

  /** Starts the stream at keyframe `first` (the scheduler decides; the audio parameters are the segment's). */
  begin(first: VideoSample, opts: { discontinuity: boolean; audioRate: number; audioFrameSamples: number }): void {
    this.fmt = { audioRate: opts.audioRate, audioFrameSamples: opts.audioFrameSamples };
    expect(this.pushVideo(first)).toBeUndefined();
    expect(this.cutter.open).toBe(true);
  }

  pushVideo(f: VideoSample): "segment_too_long" | undefined {
    const r = this.scheduler.frame({ dts: f.dts, pts: f.dts + f.cts, keyframe: f.keyframe });
    if (r) return r;
    const s = this.start;
    this.start = undefined;
    if (!s) {
      if (this.cutter.open) this.cutter.pushVideo(f);
    } else if (this.cutter.open) {
      this.cutter.pushVideo(f, { msn: s.msn, discontinuity: s.discontinuity });
    } else {
      this.cutter.begin(f, { msn: s.msn, discontinuity: s.discontinuity, ...this.fmt });
    }
    return undefined;
  }

  pushAudio(a: AudioSample): void {
    this.cutter.pushAudio(a);
  }

  /** End of the stream: the scheduler's `end{flush}` closes the open part and segment. */
  flush(): void {
    this.scheduler.close();
  }
}

function setup() {
  const events = goldenTrack<CEv[]>([]);
  const logs: Record<string, unknown>[] = [];
  const out: CutterOutput = {
    segmentStart: (s) => events.push({ e: "segmentStart", msn: s.msn, startDts: s.startDts }),
    part: (p) => events.push({ e: "part", p }),
    hint: (h) => events.push({ e: "hint", ...h }),
    segmentEnd: (s) => events.push({ e: "segmentEnd", ...s }),
  };
  const logger = createLogger((l) => logs.push(JSON.parse(l) as Record<string, unknown>));
  const cutter = new Follow(new Cutter({ partTargetTicks: PART, segmentTargetTicks: SEG, maxSegmentTicks: MAX }, out, logger));
  return { cutter, events, logs };
}

const vs = (tsMs: number, keyframe: boolean): VideoSample => ({ dts: tsMs * 90, cts: 0, duration: 0, data: Buffer.alloc(1), keyframe });

interface Frame { tsMs: number; key: boolean }

function frames(fps: number, seconds: number, gopFrames: number): Frame[] {
  const out: Frame[] = [];
  for (let i = 0; i < seconds * fps; i++) out.push({ tsMs: Math.round((i * 1000) / fps), key: i % gopFrames === 0 });
  return out;
}

const parts = (events: CEv[]): CutterPart[] => events.flatMap((e) => (e.e === "part" ? [e.p] : []));

describe("cutter", () => {
  const cases: [string, number, number][] = [
    ["25 fps", 25, 50],
    ["29.97 fps", 30000 / 1001, 60],
    ["30 fps", 30, 60],
    ["60 fps", 60, 120],
  ];
  for (const [name, fps, gop] of cases) {
    it(`${name}, 2 s GOP: part bounds, keyframe segmentation, hint == next part`, () => {
      const { cutter, events } = setup();
      const input = frames(fps, 10, gop);
      const audioRate = 44100;
      let audioDts = 0;
      let audioCount = 0;
      input.forEach((f, i) => {
        if (i === 0) cutter.begin(vs(f.tsMs, true), { discontinuity: false, audioRate, audioFrameSamples: 1024 });
        else cutter.pushVideo(vs(f.tsMs, f.key));
        // audio with DTS up to this video timestamp
        while ((audioDts * 1000) / audioRate <= f.tsMs) {
          cutter.pushAudio({ dts: audioDts, duration: 0, data: Buffer.alloc(1) });
          audioDts += 1024;
          audioCount++;
        }
      });
      cutter.flush();

      const ps = parts(events);
      expect(ps.length).toBeGreaterThan(10);
      ps.forEach((p, i) => {
        const finalOfSegment = i === ps.length - 1 || ps[i + 1]!.msn !== p.msn;
        expect(p.durationTicks, `part ${p.msn}.${p.index}`).toBeLessThanOrEqual(PART);
        if (!p.independent && !finalOfSegment) expect(p.durationTicks, `part ${p.msn}.${p.index}`).toBeGreaterThanOrEqual(0.85 * PART);
        // INDEPENDENT iff the part starts with a keyframe
        expect(p.video[0]!.keyframe).toBe(p.independent);
        // video sample durations are contiguous
        for (let k = 1; k < p.video.length; k++) expect(p.video[k]!.dts).toBe(p.video[k - 1]!.dts + p.video[k - 1]!.duration);
      });

      // segments: start with keyframes, close at the first keyframe at/after the target
      const keyframes = input.filter((f) => f.key).map((f) => f.tsMs * 90);
      const expectedStarts = [keyframes[0]!];
      for (const k of keyframes) if (k - expectedStarts[expectedStarts.length - 1]! >= SEG) expectedStarts.push(k);
      const starts = events.flatMap((e) => (e.e === "segmentStart" ? [e.startDts] : []));
      expect(starts).toEqual(expectedStarts);
      const ends = events.flatMap((e) => (e.e === "segmentEnd" ? [e] : []));
      expect(ends).toHaveLength(starts.length);
      for (const end of ends) {
        const sum = ps.filter((p) => p.msn === end.msn).reduce((n, p) => n + p.durationTicks, 0);
        expect(end.durationTicks).toBe(sum);
      }
      // parts of one segment tile the segment without gaps; part indices restart per segment
      for (const p of ps) expect(p.index).toBe(ps.filter((q) => q.msn === p.msn).indexOf(p));

      // hint == the part actually produced next (also across segment boundaries); none after the final part
      const flat = events.filter((e) => e.e === "part" || e.e === "hint");
      let hints = 0;
      flat.forEach((e, i) => {
        if (e.e !== "hint") return;
        hints++;
        const prev = flat[i - 1]!;
        const next = flat[i + 1];
        expect(prev.e).toBe("part");
        expect(next?.e).toBe("part");
        if (next?.e === "part") expect({ msn: e.msn, index: e.index }).toEqual({ msn: next.p.msn, index: next.p.index });
      });
      expect(hints).toBe(ps.length - 1);
      expect(flat[flat.length - 1]!.e).toBe("part");

      // every audio sample is emitted exactly once, in order
      const audio = ps.flatMap((p) => p.audio);
      expect(audio).toHaveLength(audioCount);
      audio.forEach((a, i) => expect(a.dts).toBe(i * 1024));
      audio.slice(0, -1).forEach((a) => expect(a.duration).toBe(1024));
    });
  }

  it("a part holds audio with DTS before the cut; audio arriving after the cut goes to the next part", () => {
    const { cutter, events } = setup();
    cutter.begin(vs(0, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: 1024 });
    const a = (n: number): AudioSample => ({ dts: n * 1024, duration: 0, data: Buffer.alloc(1) });
    for (let i = 0; i < 20; i++) cutter.pushAudio(a(i)); // up to ~405 ms
    for (let k = 1; k <= 12; k++) cutter.pushVideo(vs(k * 33, false));
    for (let i = 20; i <= 22; i++) cutter.pushAudio(a(i)); // a22 = 469 ms
    cutter.pushVideo(vs(13 * 33, false));
    cutter.pushVideo(vs(14 * 33, false));
    cutter.pushVideo(vs(15 * 33, false)); // 495+33+1 > 500: cut at 495 ms
    cutter.pushAudio(a(23)); // 490 ms: before the cut DTS but arrived after it -> next part
    cutter.pushAudio(a(24));
    cutter.pushVideo(vs(16 * 33, false));
    cutter.flush();
    const ps = parts(events);
    expect(ps).toHaveLength(2);
    expect(ps[0]!.audio.map((x) => x.dts / 1024)).toEqual(Array.from({ length: 23 }, (_, i) => i)); // arrived before the cut
    expect(ps[1]!.audio.map((x) => x.dts / 1024)).toEqual([23, 24]);
    expect(ps[0]!.audio.at(-1)!.duration).toBe(1024);
  });

  it("a 0.8 s inter-frame gap yields one over-target part and a part_exceeds_target warning", () => {
    const { cutter, events, logs } = setup();
    let t = 0;
    cutter.begin(vs(0, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: 1024 });
    for (let i = 1; i < 60; i++) {
      t = Math.round((i * 1000) / 30) + (i >= 15 ? 800 : 0);
      cutter.pushVideo(vs(t, false));
    }
    cutter.flush();
    const ps = parts(events);
    const over = ps.filter((p) => p.durationTicks > PART);
    expect(over).toHaveLength(1);
    expect(over[0]!.durationTicks).toBeGreaterThanOrEqual(800 * 90);
    const warns = logs.filter((l) => l.level === "warn" && l.msg === "part_exceeds_target");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ msn: over[0]!.msn, index: over[0]!.index });
    // timestamps stay true: parts tile the timeline from the first to the last frame plus its duration
    expect(ps.reduce((n, p) => n + p.durationTicks, 0)).toBe(t * 90 + ps.at(-1)!.video.at(-1)!.duration);
    ps.forEach((p) => expect(p.durationTicks).toBeGreaterThan(0));
  });

  it("segment_too_long is reported as soon as the open segment plus the last frame duration passes the maximum, before any keyframe", () => {
    const { cutter } = setup();
    cutter.begin(vs(0, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: 1024 });
    let result: string | undefined;
    let t = 0;
    while (!result) {
      t += 33;
      result = cutter.pushVideo(vs(t, false));
    }
    expect(result).toBe("segment_too_long");
    expect((t + 33) * 90).toBeGreaterThan(MAX); // a flush after this frame would end the segment past the maximum
    expect(t * 90).toBeLessThanOrEqual(MAX);
    expect((t - 33 + 33) * 90).toBeLessThanOrEqual(MAX);
  });

  it("no segment's rounded EXTINF exceeds TARGETDURATION, also at low fps: the last frame's duration counts", () => {
    // 2 fps: the segment would end at 12.5 s when flushed after the frame at 12 s (EXTINF rounds to 13 > 12)
    const { cutter, events } = setup();
    cutter.begin(vs(0, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: 1024 });
    let failedAt = -1;
    for (let t = 500; t <= 14000; t += 500) {
      if (cutter.pushVideo(vs(t, false)) === "segment_too_long") {
        failedAt = t;
        break;
      }
    }
    expect(failedAt).toBe(12000); // frame at 11.5 s still fits (ends at 12.0 s)
    cutter.flush();
    const end = events.flatMap((e) => (e.e === "segmentEnd" ? [e] : []))[0]!;
    expect(end.durationTicks).toBe(MAX);
    expect(Math.round(end.durationTicks / 90000)).toBeLessThanOrEqual(12);
  });

  it("a congestion gap does not widen the keyframe tolerance: a keyframe 233 ms before the target after a 0.8 s gap does not close the segment", () => {
    const { cutter, events } = setup();
    cutter.begin(vs(0, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: 1024 });
    const starts = (): number[] => events.flatMap((e) => (e.e === "segmentStart" ? [e.startDts / 90] : []));
    let t = 0;
    for (let i = 1; i <= 28; i++) {
      t = Math.round((i * 1000) / 30) + (i >= 15 ? 800 : 0); // 0.8 s gap before frame 15
      cutter.pushVideo(vs(t, false));
    }
    // frame 29: 1767 ms
    t = Math.round((29 * 1000) / 30) + 800;
    expect(t).toBe(1767);
    cutter.pushVideo(vs(t, true)); // 233 ms below the 2000 ms target: with tolerance 400 ms (gap) it would have closed
    expect(starts()).toEqual([0]);
    cutter.pushVideo(vs(1800, false));
    cutter.pushVideo(vs(2133, true)); // past the target: closes
    expect(starts()).toEqual([0, 2133]);
    // and a keyframe within half a normal frame below the target still closes (ms rounding tolerance kept)
    const b = setup();
    b.cutter.begin(vs(0, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: 1024 });
    for (let i = 1; i <= 14; i++) b.cutter.pushVideo(vs(Math.round((i * 1000) / 30), false));
    b.cutter.pushVideo(vs(1300, false)); // 0.8 s gap
    for (let i = 1; i <= 21; i++) b.cutter.pushVideo(vs(1300 + Math.round((i * 1000) / 30), false));
    b.cutter.pushVideo(vs(1999, true)); // 1999 ms: within 16.7 ms of the target
    expect(b.events.filter((e) => e.e === "segmentStart")).toHaveLength(2);
  });

  it("a keyframe within half a frame below the segment target (ms rounding) closes the segment", () => {
    const { cutter, events } = setup();
    cutter.begin(vs(0, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: 1024 });
    for (let i = 1; i <= 59; i++) cutter.pushVideo(vs(Math.round((i * 1000) / 30), false));
    cutter.pushVideo(vs(1999, true)); // 1999 ms < 2000 ms target, but within half of a 33 ms frame
    const starts = events.flatMap((e) => (e.e === "segmentStart" ? [e.startDts / 90] : []));
    expect(starts).toEqual([0, 1999]);
  });

  it("a keyframe more than half a frame below the segment target does not close the segment", () => {
    const { cutter, events } = setup();
    cutter.begin(vs(0, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: 1024 });
    for (let i = 1; i <= 59; i++) cutter.pushVideo(vs(Math.round((i * 1000) / 30), false));
    cutter.pushVideo(vs(1980, true)); // 20 ms early > 16.7 ms
    expect(events.filter((e) => e.e === "segmentStart")).toHaveLength(1);
  });

  it("segmentEnd reports videoFrames and the real DTS of the segment's first and last video sample (P5 D4)", () => {
    const { cutter, events } = setup();
    const all = frames(30, 4, 60); // keyframes at 0 and 2000 ms
    cutter.begin(vs(all[0]!.tsMs, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: 1024 });
    for (const f of all.slice(1)) cutter.pushVideo(vs(f.tsMs, f.key));
    cutter.flush();
    const ends = events.flatMap((e) => (e.e === "segmentEnd" ? [e] : []));
    expect(ends).toHaveLength(2);
    // segment 0: frames 0..59 (the keyframe of frame 60 closes it); segment 1 (flushed): frames 60..119
    expect(ends[0]).toMatchObject({ msn: 0, videoFrames: 60, firstVideoDts: all[0]!.tsMs * 90, lastVideoDts: all[59]!.tsMs * 90 });
    expect(ends[1]).toMatchObject({ msn: 1, videoFrames: 60, firstVideoDts: all[60]!.tsMs * 90, lastVideoDts: all[119]!.tsMs * 90 });
  });

  it("a flush right after the start reports the one frame (first == last DTS)", () => {
    const { cutter, events } = setup();
    cutter.begin(vs(1000, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: 1024 });
    cutter.flush();
    const end = events.flatMap((e) => (e.e === "segmentEnd" ? [e] : []))[0]!;
    expect(end).toMatchObject({ videoFrames: 1, firstVideoDts: 1000 * 90, lastVideoDts: 1000 * 90 });
  });

  it("audioFrameSamples is the duration of the held audio sample at a non-final cut and at the final flush (R3.15)", () => {
    for (const n of [960, 1024]) {
      const { cutter, events } = setup();
      cutter.begin(vs(0, true), { discontinuity: false, audioRate: 48000, audioFrameSamples: n });
      for (let i = 0; i < 20; i++) cutter.pushAudio({ dts: i * n, duration: 0, data: Buffer.alloc(1) }); // last (held) one before the cut
      for (let k = 1; k <= 16; k++) cutter.pushVideo(vs(k * 33, false)); // 495 + 33 + 1 > 500: cut, no audio after it
      cutter.pushAudio({ dts: 20 * n, duration: 0, data: Buffer.alloc(1) });
      cutter.flush(); // final flush: holds one audio sample
      const ps = parts(events);
      expect(ps).toHaveLength(2);
      // non-final cut: the held sample (index 19) is flushed with the configured frame length
      expect(ps[0]!.audio).toHaveLength(20);
      expect(ps[0]!.audio.map((x) => x.duration)).toEqual(Array.from({ length: 20 }, () => n));
      // final flush: the last held sample too
      expect(ps[1]!.audio.map((x) => x.duration)).toEqual([n]);
    }
  });

  // P8: variable frame gaps must not push a part past PART-TARGET (D1).
  /**
   * 30 fps with 33/34 ms gaps and an occasional 35-40 ms gap (VFR encoder), a keyframe every 60 frames (~2 s): four
   * pseudo-random segments, then two explicit segments:
   *  - a mid-segment split of a NON-independent part: part 0 is cut at 495 ms, part 1 (non-independent) starts there; the
   *    frame at 957 ms (part 1 lasts 462 ms so far, no normal cut) is followed by a 40 ms gap (997 ms), so adding it would end
   *    part 1 at 502 ms: D1 closes part 1 at 957 ms (462 ms >= 85 %) and the segment continues (no closing keyframe);
   *  - a segment whose last part is split by D1 at frame 1947 ms (a 40 ms gap to the closing keyframe at 1987 ms; the part
   *    started at 1485 ms and would have ended at 502 ms).
   */
  function vfrStream(seed: number): Frame[] {
    let x = seed;
    const rnd = (n: number): number => {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      return (x >>> 8) % n;
    };
    const out: Frame[] = [];
    let t = 0;
    for (let i = 0; i < 60 * 4; i++) {
      out.push({ tsMs: t, key: i % 60 === 0 });
      t += rnd(4) === 0 ? 35 + rnd(6) : 33 + (rnd(3) === 0 ? 1 : 0);
    }
    // mid-segment split of the non-independent part 1: 33 ms steps to 957 ms, 40 ms gap, 33 ms steps to 1987 ms, key at 2020 ms
    const mid = [...Array.from({ length: 30 }, (_, k) => 33 * k), ...Array.from({ length: 32 }, (_, j) => 997 + 33 * j)];
    mid.forEach((o, k) => out.push({ tsMs: t + o, key: k === 0 }));
    t += 997 + 33 * 31; // 2020 ms: the keyframe that closes the segment starts the next one
    for (let k = 0; k < 60; k++) out.push({ tsMs: t + 33 * k, key: k === 0 });
    out.push({ tsMs: t + 33 * 59 + 40, key: true });
    out.push({ tsMs: t + 33 * 60 + 40, key: false });
    return out;
  }

  const A_RATE = 48000;
  const aTicks = (a: AudioSample): number => (a.dts * VIDEO_HZ) / A_RATE;
  const VIDEO_HZ = 90000;

  /** Feeds a stream with audio (1024-sample frames) pushed up to each video frame's time before that frame. */
  function run(input: Frame[]) {
    const { cutter, events, logs } = setup();
    let audioDts = 0;
    let audioCount = 0;
    input.forEach((f, i) => {
      if (i === 0) cutter.begin(vs(f.tsMs, true), { discontinuity: false, audioRate: A_RATE, audioFrameSamples: 1024 });
      while ((audioDts * VIDEO_HZ) / A_RATE <= f.tsMs * 90) {
        cutter.pushAudio({ dts: audioDts, duration: 0, data: Buffer.alloc(1) });
        audioDts += 1024;
        audioCount++;
      }
      if (i > 0) cutter.pushVideo(vs(f.tsMs, f.key));
    });
    cutter.flush();
    return { events, logs, ps: parts(events), audioCount };
  }

  /** Number of parts that D1 closed before the held frame, and of those immediately followed by a closing keyframe. */
  function d1Splits(ps: CutterPart[]): { splits: number; splitThenClose: number } {
    let splits = 0;
    let splitThenClose = 0;
    ps.forEach((p, i) => {
      const next = ps[i + 1];
      if (!next || next.msn !== p.msn) return;
      // the normal cut is predicted when the next part's first frame arrived as `f`: p's last duration is the gap before it
      const last = p.video[p.video.length - 1]!;
      const startDts = p.video[0]!.dts;
      const predicted = next.video[0]!.dts + last.duration + 90 - startDts > PART;
      if (predicted) return;
      splits++;
      const afterNext = ps[i + 2];
      if (next.video.length === 1 && (!afterNext || afterNext.msn !== next.msn)) splitThenClose++;
    });
    return { splits, splitThenClose };
  }

  function checkVfr(ps: CutterPart[], events: CEv[], audioCount: number): void {
    expect(ps.length).toBeGreaterThan(20);
    ps.forEach((p, i) => {
      const finalOfSegment = i === ps.length - 1 || ps[i + 1]!.msn !== p.msn;
      const id = `part ${p.msn}.${p.index}`;
      expect(p.durationTicks, id).toBeLessThanOrEqual(PART);
      if (!p.independent && !finalOfSegment) expect(p.durationTicks, id).toBeGreaterThanOrEqual(0.85 * PART);
      expect(p.independent, id).toBe(p.video[0]!.keyframe);
      // every audio sample lies in the part whose time range covers its DTS
      const start = p.video[0]!.dts;
      const end = start + p.durationTicks;
      for (const a of p.audio) {
        expect(aTicks(a), `${id} audio`).toBeGreaterThanOrEqual(start);
        expect(aTicks(a), `${id} audio`).toBeLessThan(end);
      }
    });
    expect(ps.flatMap((p) => p.audio)).toHaveLength(audioCount);
    // each hint equals the (msn, index) of the next emitted part
    const flat = events.filter((e) => e.e === "part" || e.e === "hint");
    let hints = 0;
    flat.forEach((e, i) => {
      if (e.e !== "hint") return;
      hints++;
      const next = flat[i + 1];
      expect(flat[i - 1]!.e).toBe("part");
      expect(next?.e).toBe("part");
      if (next?.e === "part") expect({ msn: e.msn, index: e.index }).toEqual({ msn: next.p.msn, index: next.p.index });
    });
    expect(hints).toBe(ps.length - 1);
  }

  it("V1: variable frame gaps (33/34 ms with 35-40 ms gaps): every part <= PART-TARGET, non-exempt parts >= 85 %, audio and hints consistent", () => {
    const { events, logs, ps, audioCount } = run(vfrStream(SEED_V1));
    checkVfr(ps, events, audioCount);
    expect(logs.filter((l) => l.msg === "part_exceeds_target")).toHaveLength(0);
    expect(new Set(ps.map((p) => p.msn)).size).toBe(7);
    const { splits, splitThenClose } = d1Splits(ps);
    // the crafted mid-segment split (non-independent part, not followed by a closing keyframe) and the split-then-close one
    expect(splits - splitThenClose).toBeGreaterThanOrEqual(1);
    expect(splitThenClose).toBeGreaterThanOrEqual(1);
    // explicitly: segment 4 (the crafted mid-segment one) has a non-independent, non-final part closed by D1 at 957 ms
    const seg4 = ps.filter((p) => p.msn === 4);
    expect(seg4[1]).toMatchObject({ independent: false });
    expect(seg4[1]!.durationTicks).toBe(462 * 90);
    expect(seg4.length).toBeGreaterThan(3);
  });

  /** Frames at the given timestamps; the first is a keyframe, the others are not unless listed. */
  const plain = (ts: number[]): Frame[] => ts.map((tsMs, i) => ({ tsMs, key: i === 0 }));
  const steps = (from: number, to: number): number[] => {
    const out: number[] = [];
    for (let t = from; t <= to; t += 33) out.push(t);
    return out;
  };

  it("V2a: a 100 ms gap after a non-independent part reached 410 ms: the part exceeds the target, is logged, no part < 85 %", () => {
    // part 0 is cut at 495 ms; part 1 (non-independent) starts there and reaches 410 ms at the frame at 905 ms
    const input = plain([...steps(0, 495), ...steps(528, 891), 905, 1005, ...steps(1038, 1900)]);
    const { events, logs, ps, audioCount } = run(input);
    const over = ps.filter((p) => p.durationTicks > PART);
    expect(over).toHaveLength(1);
    expect(over[0]).toMatchObject({ msn: 0, index: 1, independent: false, durationTicks: 510 * 90 });
    const warns = logs.filter((l) => l.msg === "part_exceeds_target");
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ msn: 0, index: 1, durationMs: 510 });
    ps.forEach((p, i) => {
      if (!p.independent && i < ps.length - 1) expect(p.durationTicks, `part ${p.msn}.${p.index}`).toBeGreaterThanOrEqual(0.85 * PART);
    });
    expect(ps.length).toBeGreaterThanOrEqual(4);
    expect(ps.flatMap((p) => p.audio)).toHaveLength(audioCount);
    expect(events.filter((e) => e.e === "hint")).toHaveLength(ps.length - 1);
  });

  it("V2b: the same gap after an independent part that reached 410 ms: split at p.dts, no log, every part <= PART-TARGET", () => {
    const input = plain([...steps(0, 396), 410, 510, ...steps(543, 1500)]);
    const { events, logs, ps, audioCount } = run(input);
    expect(ps[0]).toMatchObject({ msn: 0, index: 0, independent: true, durationTicks: 410 * 90 });
    expect(ps[1]!.video[0]!.dts).toBe(410 * 90); // the held frame p starts the next part
    expect(ps[1]!.independent).toBe(false);
    expect(logs.filter((l) => l.msg === "part_exceeds_target")).toHaveLength(0);
    ps.forEach((p) => expect(p.durationTicks, `part ${p.msn}.${p.index}`).toBeLessThanOrEqual(PART));
    expect(ps.flatMap((p) => p.audio)).toHaveLength(audioCount);
    const flat = events.filter((e) => e.e === "part" || e.e === "hint");
    flat.forEach((e, i) => {
      if (e.e !== "hint") return;
      const next = flat[i + 1];
      expect(next?.e).toBe("part");
      if (next?.e === "part") expect({ msn: e.msn, index: e.index }).toEqual({ msn: next.p.msn, index: next.p.index });
    });
  });
});
