import { describe, expect, it } from "vitest";
import { Timeline, type Track, type TimelineResult } from "../src/media/timeline.js";

// P6 V2: deterministic coverage of every Timeline branch.

const WRAP = 2 ** 32;
const VIDEO_STEP = 33;
const AUDIO_STEP = 23;
/** Allowed A/V alignment error per jump event (integer-ms rounding for constant-interval sources). */
const ALIGN_TOL_MS = 2;

interface Cfg {
  name: string;
  toleranceMs: number;
  jumpMs: number;
  rangeGapMs: number;
}
const VARIANTS: Cfg[] = [
  { name: "tol100 jump5000 gap500", toleranceMs: 100, jumpMs: 5000, rangeGapMs: 500 },
  { name: "tol100 jump1000 gap1000 (partTarget >= jump)", toleranceMs: 100, jumpMs: 1000, rangeGapMs: 1000 },
  { name: "tol100 jump5000 gap5000 (partTarget >= jump)", toleranceMs: 100, jumpMs: 5000, rangeGapMs: 5000 },
];
const mk = (c: Cfg): Timeline => new Timeline({ toleranceMs: c.toleranceMs, jumpMs: c.jumpMs, rangeGapMs: c.rangeGapMs });

interface Rec {
  track: Track;
  /** True (source) time in ms. */
  t: number;
  raw: number;
  res: TimelineResult;
}

/** A track clock: raw = base + t, plus `delta` for every jump whose time is <= t. */
interface Clock {
  base: number;
  jumps?: { at: number; delta: number }[];
}
const rawOf = (c: Clock, t: number): number => {
  let v = c.base + t;
  for (const j of c.jumps ?? []) if (t >= j.at) v += j.delta;
  return v >>> 0 === v ? v : ((v % WRAP) + WRAP) % WRAP;
};

/** Frames of both tracks in source-time order (video every 33 ms from t=0, audio every 23 ms from t=7). */
function simulate(tl: Timeline, clocks: { video: Clock; audio: Clock }, endT: number, startT = { video: 0, audio: 7 }): Rec[] {
  const frames: { track: Track; t: number }[] = [];
  for (let t = startT.video; t < endT; t += VIDEO_STEP) frames.push({ track: "video", t });
  for (let t = startT.audio; t < endT; t += AUDIO_STEP) frames.push({ track: "audio", t });
  frames.sort((a, b) => a.t - b.t);
  return frames.map((f) => {
    const raw = rawOf(clocks[f.track], f.t);
    return { track: f.track, t: f.t, raw, res: tl.map(f.track, raw) };
  });
}

const of = (recs: Rec[], track: Track): Rec[] => recs.filter((r) => r.track === track);
const jumps = (recs: Rec[]): Rec[] => recs.filter((r) => r.res.kind === "jump");

function expectMonotonicNonNegative(recs: Rec[]): void {
  for (const track of ["video", "audio"] as const) {
    let last = -1;
    for (const r of of(recs, track)) {
      expect(r.res.outMs).toBeGreaterThanOrEqual(0);
      expect(r.res.outMs).toBeGreaterThanOrEqual(last);
      last = r.res.outMs;
    }
  }
}

/**
 * A/V alignment after an event: skew(frame) = outMs - t (constant while a track is on one clock). For every frame
 * from the first jump frame on the skew difference to the NEXT frame of the other track (which has already had the jump's delta applied) equals the
 * pre-event skew difference `preDiff` (audio minus video) within ALIGN_TOL_MS per jump event (constant-interval
 * sources: only integer-ms rounding; D6 advances the other track by S - (lastOut + step)).
 */
function expectAligned(recs: Rec[], _fromT: number, preDiff: number, events = 1): void {
  const firstJump = recs.findIndex((r) => r.res.kind === "jump");
  expect(firstJump).toBeGreaterThanOrEqual(0);
  const skew = (r: Rec): number => r.res.outMs - r.t;
  let checked = 0;
  for (let i = 0; i < recs.length; i++) {
    const a = recs[i]!;
    if (i < firstJump) continue;
    const bi = recs.findIndex((r, j) => j > i && r.track !== a.track);
    if (bi < 0) continue;
    const b = recs[bi]!;
    // a further jump between a and b changes the skew of a's track only after b: not comparable
    if (recs.slice(i + 1, bi + 1).some((r) => r.res.kind === "jump")) continue;
    const diff = a.track === "audio" ? skew(a) - skew(b) : skew(b) - skew(a);
    expect(Math.abs(diff - preDiff), `t=${a.t} ${a.track}`).toBeLessThanOrEqual(ALIGN_TOL_MS * events);
    checked++;
  }
  expect(checked).toBeGreaterThan(10);
}

const T = 3000; // event time (source ms)
const END = 7000;
const BASE = 5000;

describe("Timeline walk-throughs (V2)", () => {
  for (const cfg of VARIANTS) {
    describe(cfg.name, () => {
      it("(1) both tracks jump +60 s, video first, 2-3 old-clock audio frames interleaved", () => {
        const recs = simulate(mk(cfg), {
          video: { base: BASE, jumps: [{ at: T, delta: 60000 }] },
          audio: { base: BASE, jumps: [{ at: T + 60, delta: 60000 }] },
        }, END);
        expect(jumps(recs)).toHaveLength(1);
        expect(jumps(recs)[0]!.track).toBe("video");
        // old-clock audio frames really were interleaved
        const old = of(recs, "audio").filter((r) => r.t >= T && r.t < T + 60);
        expect(old.length).toBeGreaterThanOrEqual(2);
        expect(old.length).toBeLessThanOrEqual(3);
        expectMonotonicNonNegative(recs);
        expectAligned(recs, T, 0);
      });

      it("(2) both tracks jump +60 s, audio first", () => {
        const recs = simulate(mk(cfg), {
          video: { base: BASE, jumps: [{ at: T + 70, delta: 60000 }] },
          audio: { base: BASE, jumps: [{ at: T, delta: 60000 }] },
        }, END);
        expect(jumps(recs)).toHaveLength(1);
        expect(jumps(recs)[0]!.track).toBe("audio");
        expectMonotonicNonNegative(recs);
        expectAligned(recs, T, 0);
      });

      it("(3) both tracks jump back to 0, video first, old-clock audio interleaved", () => {
        const back = -(BASE + T); // new raw clock = t - T: starts at 0
        const recs = simulate(mk(cfg), {
          video: { base: BASE, jumps: [{ at: T, delta: back }] },
          audio: { base: BASE, jumps: [{ at: T + 60, delta: back }] },
        }, END);
        expect(jumps(recs)).toHaveLength(1);
        expect(jumps(recs)[0]!.track).toBe("video");
        expect(of(recs, "video").find((r) => r.t >= T)!.raw).toBeLessThan(VIDEO_STEP);
        expectMonotonicNonNegative(recs);
        expectAligned(recs, T, 0);
      });

      it("(4) only video jumps: audio continues advanced by the delta", () => {
        const recs = simulate(mk(cfg), {
          video: { base: BASE, jumps: [{ at: T, delta: 60000 }] },
          audio: { base: BASE },
        }, END);
        expect(jumps(recs)).toHaveLength(1);
        expect(jumps(recs)[0]!.track).toBe("video");
        expect(of(recs, "audio").every((r) => r.res.kind === "ok")).toBe(true);
        expectMonotonicNonNegative(recs);
        expectAligned(recs, T, 0);
        // new range starts at max(lastOut) + gap
        const before = Math.max(...recs.filter((r) => r.t < T).map((r) => r.res.outMs));
        expect(jumps(recs)[0]!.res.outMs).toBe(before + cfg.rangeGapMs);
      });

      it("(5) only audio jumps: video continues advanced by the delta", () => {
        const recs = simulate(mk(cfg), {
          video: { base: BASE },
          audio: { base: BASE, jumps: [{ at: T, delta: 60000 }] },
        }, END);
        expect(jumps(recs)).toHaveLength(1);
        expect(jumps(recs)[0]!.track).toBe("audio");
        expect(of(recs, "video").every((r) => r.res.kind === "ok")).toBe(true);
        expectMonotonicNonNegative(recs);
        expectAligned(recs, T, 0);
      });

      it("(7a) a second video jump before audio shows the first; audio keeps its own clock", () => {
        const recs = simulate(mk(cfg), {
          video: { base: BASE, jumps: [{ at: T, delta: 60000 }, { at: T + 200, delta: 60000 }] },
          audio: { base: BASE },
        }, END);
        expect(jumps(recs)).toHaveLength(2);
        expect(jumps(recs).every((r) => r.track === "video")).toBe(true);
        expectMonotonicNonNegative(recs);
        expectAligned(recs, T, 0, 2);
      });

      it("(7b) a second video jump before audio shows the first; audio then shows the second", () => {
        const recs = simulate(mk(cfg), {
          video: { base: BASE, jumps: [{ at: T, delta: 60000 }, { at: T + 200, delta: 60000 }] },
          audio: { base: BASE, jumps: [{ at: T + 260, delta: 120000 }] },
        }, END);
        expect(jumps(recs)).toHaveLength(2);
        expect(jumps(recs).every((r) => r.track === "video")).toBe(true);
        expectMonotonicNonNegative(recs);
        expectAligned(recs, T, 0, 2);
      });

      it("(8) 30 fps video-only jump repeated 5 times: audio-minus-video skew after the 5th jump equals the pre-jump skew (no accumulation)", () => {
        const at = [3000, 3500, 4000, 4500, 5000].map((x) => x - (x % VIDEO_STEP)); // each on a video frame (33 ms interval)
        const recs = simulate(mk(cfg), {
          video: { base: BASE, jumps: at.map((x) => ({ at: x, delta: 60000 })) },
          audio: { base: BASE },
        }, 8000);
        expect(jumps(recs)).toHaveLength(5);
        expect(jumps(recs).every((r) => r.track === "video")).toBe(true);
        expect(of(recs, "audio").every((r) => r.res.kind === "ok")).toBe(true);
        expectMonotonicNonNegative(recs);
        const skew = (r: Rec): number => r.res.outMs - r.t;
        // audio-minus-video skew, measured on the audio frame and the next video frame
        const diffAt = (from: number, to: number): number[] => {
          const out: number[] = [];
          recs.forEach((r, i) => {
            if (r.track !== "audio" || r.t < from || r.t >= to) return;
            const v = recs.slice(i + 1).find((x) => x.track === "video");
            if (v && !recs.slice(i + 1, recs.indexOf(v) + 1).some((x) => x.res.kind === "jump")) out.push(skew(r) - skew(v));
          });
          return out;
        };
        const pre = diffAt(1000, 2900);
        expect(new Set(pre).size).toBe(1); // constant before any jump
        const post = diffAt(at[4]! + 100, 8000);
        expect(post.length).toBeGreaterThan(10);
        for (const d of post) expect(Math.abs(d - pre[0]!)).toBeLessThanOrEqual(ALIGN_TOL_MS);
      });
    });
  }

  for (const cfg of VARIANTS.filter((c) => c.jumpMs === 5000)) {
    describe(`${cfg.name}, audio 200 ms ahead`, () => {
      it("(6) video jumps 5.1 s while audio is 200 ms ahead in the same range: still a jump", () => {
        const recs = simulate(mk(cfg), {
          video: { base: BASE, jumps: [{ at: T, delta: 5100 }] },
          audio: { base: BASE + 200 },
        }, END);
        expect(jumps(recs)).toHaveLength(1);
        expect(jumps(recs)[0]!.track).toBe("video");
        expect(of(recs, "audio").every((r) => r.res.kind === "ok")).toBe(true);
        expectMonotonicNonNegative(recs);
        expectAligned(recs, T, 200);
      });

      it("(6b) same, and audio then shows the same 5.1 s jump (one source clock): still one jump", () => {
        const recs = simulate(mk(cfg), {
          video: { base: BASE, jumps: [{ at: T, delta: 5100 }] },
          audio: { base: BASE + 200, jumps: [{ at: T + 60, delta: 5100 }] },
        }, END);
        expect(jumps(recs)).toHaveLength(1);
        expectMonotonicNonNegative(recs);
        expectAligned(recs, T, 200);
      });
    });
  }
});

describe("Timeline wrap (V2, R3.14)", () => {
  it("a single track continues across 2^32 without a jump", () => {
    const tl = new Timeline({ toleranceMs: 100, jumpMs: 5000, rangeGapMs: 500 });
    const outs: number[] = [];
    for (let i = 0; i < 400; i++) {
      const r = tl.map("video", (WRAP - 5000 + i * VIDEO_STEP) % WRAP);
      expect(r.kind).toBe("ok");
      outs.push(r.outMs);
    }
    expect(outs[0]).toBe(WRAP - 5000);
    for (let i = 1; i < outs.length; i++) expect(outs[i]! - outs[i - 1]!).toBe(VIDEO_STEP);
    expect(outs[outs.length - 1]!).toBeGreaterThan(WRAP);
  });

  for (const cfg of VARIANTS) {
    it(`both tracks starting near 2^32 - 5000 stay continuous across the wrap (${cfg.name})`, () => {
      const recs = simulate(mk(cfg), { video: { base: WRAP - 5000 }, audio: { base: WRAP - 5000 } }, 9000);
      expect(jumps(recs)).toHaveLength(0);
      expect(recs.every((r) => r.res.shiftMs === 0)).toBe(true);
      expectMonotonicNonNegative(recs);
      // out = true time + 2^32 - 5000 for both tracks (shared offset, no rebasing)
      for (const r of recs) expect(r.res.outMs).toBe(WRAP - 5000 + r.t);
      expect(recs.some((r) => r.res.outMs > WRAP)).toBe(true);
    });
  }

  it("a wrapping timestamp with a small backward step on top is still a small step", () => {
    const tl = new Timeline({ toleranceMs: 100, jumpMs: 5000, rangeGapMs: 500 });
    tl.map("video", WRAP - 10);
    const r = tl.map("video", 5); // +15 ms across the wrap
    expect(r).toEqual({ kind: "ok", outMs: WRAP + 5, shiftMs: 0 });
    const s = tl.map("video", 0); // -5 ms
    expect(s).toEqual({ kind: "ok", outMs: WRAP + 6, shiftMs: 6 });
  });
});

describe("Timeline small steps (V2, R3.12)", () => {
  const mkDefault = () => new Timeline({ toleranceMs: 100, jumpMs: 5000, rangeGapMs: 500 });

  it("small video step -> out = lastOut + 1 with shiftMs keeping the PTS", () => {
    const tl = mkDefault();
    expect(tl.map("video", 1000)).toEqual({ kind: "ok", outMs: 1000, shiftMs: 0 });
    expect(tl.map("video", 1033)).toEqual({ kind: "ok", outMs: 1033, shiftMs: 0 });
    expect(tl.map("video", 1016)).toEqual({ kind: "ok", outMs: 1034, shiftMs: 18 });
    // the next frame continues from its own raw timestamp
    expect(tl.map("video", 1050)).toEqual({ kind: "ok", outMs: 1050, shiftMs: 0 });
  });

  it("equal video timestamp -> lastOut + 1, shiftMs 1", () => {
    const tl = mkDefault();
    tl.map("video", 2000);
    expect(tl.map("video", 2000)).toEqual({ kind: "ok", outMs: 2001, shiftMs: 1 });
  });

  it("small audio step is clamped to lastOut and reported", () => {
    const tl = mkDefault();
    tl.map("audio", 1000);
    tl.map("audio", 1023);
    expect(tl.map("audio", 1003)).toEqual({ kind: "ok", outMs: 1023, shiftMs: 20 });
    expect(tl.map("audio", 1046)).toEqual({ kind: "ok", outMs: 1046, shiftMs: 0 });
  });

  it("small audio step just after a start near 0 is never negative", () => {
    const tl = mkDefault();
    expect(tl.map("audio", 5).outMs).toBe(5);
    const r = tl.map("audio", 0);
    expect(r).toEqual({ kind: "ok", outMs: 5, shiftMs: 5 });
    // video start near 0 as well
    const v = mkDefault();
    v.map("video", 3);
    expect(v.map("video", 0)).toEqual({ kind: "ok", outMs: 4, shiftMs: 4 });
  });

  it("audio starting at 0 while video is at 10: shared offset, output 0 (not negative)", () => {
    const tl = mkDefault();
    tl.map("video", 10);
    expect(tl.map("audio", 0)).toEqual({ kind: "ok", outMs: 0, shiftMs: 0 });
    expect(tl.map("audio", 23).outMs).toBe(23);
  });

  it("repeated small steps cannot walk backward: they end in a jump", () => {
    const tl = new Timeline({ toleranceMs: 60, jumpMs: 5000, rangeGapMs: 500 });
    const outs: number[] = [];
    const kinds: string[] = [];
    for (const raw of [1000, 960, 920, 880, 840]) {
      const r = tl.map("video", raw);
      outs.push(r.outMs);
      kinds.push(r.kind);
    }
    expect(kinds[1]).toBe("ok");
    expect(kinds[2]).toBe("jump"); // d = 920 - 1001 = -81 < -60
    for (let i = 1; i < outs.length; i++) expect(outs[i]!).toBeGreaterThanOrEqual(outs[i - 1]!);
  });

  it("repeated audio steps back: clamped while within tolerance of lastOut, then a jump", () => {
    const tl = new Timeline({ toleranceMs: 60, jumpMs: 5000, rangeGapMs: 500 });
    tl.map("audio", 1000);
    expect(tl.map("audio", 950)).toMatchObject({ kind: "ok", outMs: 1000, shiftMs: 50 });
    expect(tl.map("audio", 900).kind).toBe("jump"); // 900 - 1000 = -100 < -60
  });

  it("a backward step beyond the tolerance is a jump; within it is not", () => {
    const tl = mkDefault();
    tl.map("video", 10000);
    expect(tl.map("video", 9900).kind).toBe("ok"); // exactly -tolerance
    const tl2 = mkDefault();
    tl2.map("video", 10000);
    expect(tl2.map("video", 9899).kind).toBe("jump");
  });

  it("a forward step up to jumpMs is normal, beyond it a jump", () => {
    const tl = mkDefault();
    tl.map("audio", 10000);
    expect(tl.map("audio", 15000).kind).toBe("ok");
    expect(tl.map("audio", 20001).kind).toBe("jump");
  });
});

describe("Timeline jump rules (V2, R3.13)", () => {
  const cfg = { toleranceMs: 100, jumpMs: 5000, rangeGapMs: 500 };

  it("forward jump: new start = max(lastOut over tracks) + gap; output never decreases", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 10000);
    tl.map("audio", 10150);
    const r = tl.map("video", 100000);
    expect(r).toEqual({ kind: "jump", outMs: 10150 + 500, shiftMs: 0 });
    expect(tl.map("video", 100033)).toEqual({ kind: "ok", outMs: 10683, shiftMs: 0 });
  });

  it("backward jump: new start = max + gap", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 50000);
    const r = tl.map("video", 100);
    expect(r).toEqual({ kind: "jump", outMs: 50500, shiftMs: 0 });
    expect(tl.map("video", 133).outMs).toBe(50533);
  });

  it("the other track is advanced by the delta (video jump, audio keeps its clock)", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 10000);
    tl.map("audio", 10010);
    // video jumps: S = 10010 + 500; delta = S - 10000 = 510
    expect(tl.map("video", 70000)).toEqual({ kind: "jump", outMs: 10510, shiftMs: 0 });
    expect(tl.map("audio", 10033)).toEqual({ kind: "ok", outMs: 10033 + 510, shiftMs: 0 });
    expect(tl.map("audio", 10056)).toEqual({ kind: "ok", outMs: 10056 + 510, shiftMs: 0 });
  });

  it("the other track adopts the new offset and range when it shows the same jump", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 10000);
    tl.map("audio", 10010);
    expect(tl.map("video", 70000).kind).toBe("jump");
    const a = tl.map("audio", 70010); // same source clock: audio 10 ms ahead of video, as before
    expect(a.kind).toBe("ok");
    expect(a.outMs).toBe(10510 + 10);
    expect(tl.map("video", 70033).outMs).toBe(10510 + 33);
  });

  it("the retry is refused when the result would be far from the other track (new jump)", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 10000);
    tl.map("audio", 10010);
    tl.map("video", 70000); // jump 1
    expect(tl.map("audio", 200000).kind).toBe("jump"); // matches neither clock
  });

  it("a jump while the other track is ahead in the same range is still a jump (no retry in the same range)", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 10000);
    tl.map("audio", 10200);
    expect(tl.map("video", 15100).kind).toBe("jump"); // d = 5100 > 5000; audio is only 4900 behind the retry result
  });

  it("the pending shift is excluded from the step check only once", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 10000);
    tl.map("audio", 10000);
    tl.map("video", 70000); // jump: delta 500
    expect(tl.map("audio", 10023).kind).toBe("ok");
    // pendingShift is consumed: a real +1000 step in the audio clock is a normal step again (not hidden)
    expect(tl.map("audio", 11023)).toMatchObject({ kind: "ok", outMs: 10023 + 500 + 1000 });
  });

  it("a track that never had a position is not advanced; it aligns by D7 when it starts", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 10000);
    tl.map("video", 90000); // jump with no audio yet: S = 10500
    expect(tl.map("audio", 90010)).toEqual({ kind: "ok", outMs: 10510, shiftMs: 0 });
  });
});

describe("Timeline track start (V2, D7)", () => {
  const cfg = { toleranceMs: 100, jumpMs: 5000, rangeGapMs: 500 };

  it("same clock, second track several hundred ms earlier -> shared offset", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 100000);
    expect(tl.map("audio", 99600)).toEqual({ kind: "ok", outMs: 99600, shiftMs: 0 });
    expect(tl.map("video", 100033).outMs).toBe(100033);
    expect(tl.map("audio", 99623).outMs).toBe(99623);
  });

  it("same clock, second track hundreds of ms later -> shared offset", () => {
    const tl = new Timeline(cfg);
    tl.map("audio", 40000);
    expect(tl.map("video", 40700).outMs).toBe(40700);
  });

  it("different start clocks are aligned by arrival", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 1000000);
    const a = tl.map("audio", 3);
    expect(a).toEqual({ kind: "ok", outMs: 1000000, shiftMs: 0 });
    expect(tl.map("audio", 26).outMs).toBe(1000023);
    expect(tl.map("video", 1000033).outMs).toBe(1000033);
  });

  it("a first frame that would be negative with the shared offset is aligned by arrival", () => {
    const tl = new Timeline(cfg);
    tl.map("video", 10000);
    expect(tl.map("video", 90000)).toMatchObject({ kind: "jump", outMs: 10500 }); // video offset = -79500
    // audio raw 5 would map to -79495: arrival alignment instead, never negative
    expect(tl.map("audio", 5)).toEqual({ kind: "ok", outMs: 10500, shiftMs: 0 });
  });

  it("the first frame of the first track keeps its timestamp (offset 0)", () => {
    expect(new Timeline(cfg).map("video", 123456)).toEqual({ kind: "ok", outMs: 123456, shiftMs: 0 });
  });
});
