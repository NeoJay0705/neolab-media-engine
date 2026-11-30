import { describe, expect, it } from "vitest";
import { createEngineMetrics } from "../src/metrics/engine.js";
import { measureFrameRate } from "../src/transcode/transcoder.js";
import { parseProm } from "./helpers/prom.js";
import { segments, type Rec } from "./helpers/renditions.js";
import { clipConfig, E, TcRig } from "./helpers/transcoder-rig.js";

/**
 * P9c T8a: the per-connection transcoder (D16 lifecycle and failure, D17, D19), in process with fake sessions that loop the
 * source frames back as encoder output. The source is 25 fps with a keyframe every second; segments are 2 s.
 */

const msns = (r: ReturnType<typeof segments>): number[] => r.map((s) => s.msn);
/** The finished segments (the last one may still be open). */
const done = (r: Rec): ReturnType<typeof segments> => segments(r).filter((s) => s.durationSec !== undefined);

describe("frame rate measurement (D15)", () => {
  const dts = (fps: number, n: number, round = true): number[] => Array.from({ length: n }, (_, i) => (round ? Math.round((i * 1000) / fps) : (i * 1000) / fps) * 90);
  it("snaps to a standard rate when the ms-rounded timestamps are within 1.5 %", () => {
    expect(measureFrameRate(dts(30, 31))).toBe(30);
    expect(measureFrameRate(dts(60, 31))).toBe(60);
    expect(measureFrameRate(dts(25, 8))).toBe(25);
    expect(measureFrameRate(dts(30000 / 1001, 31))).toBeCloseTo(30000 / 1001, 5);
    expect(measureFrameRate(dts(60000 / 1001, 31))).toBeCloseTo(60000 / 1001, 5);
    expect(measureFrameRate(dts(24, 25))).toBe(24);
    expect(Math.abs(measureFrameRate(dts(30, 9)) - 30)).toBeLessThan(0.05); // 8 frames: 30 or 29.97, both fine
  });
  it("keeps an unusual rate (2 decimals) and defaults to 30 without a span", () => {
    expect(measureFrameRate(dts(17, 12, false))).toBeCloseTo(17, 1);
    expect(measureFrameRate([0])).toBe(30);
    expect(measureFrameRate([90, 90])).toBe(30);
  });
});

describe("session start and feed (D15, D16)", () => {
  it("the first session starts at the first scheduler start once the source rate is measured; it gets the keyframe first, the base is its PTS, and one output per planned rendition", () => {
    const t = new TcRig();
    t.feed(5);
    expect(t.sessions).toHaveLength(0); // measuring: fewer than 8 frames
    t.feed(5);
    expect(t.sessions).toHaveLength(1);
    const s = t.sessions[0]!;
    expect(s.written.map((f) => f.dts / 90).slice(0, 3)).toEqual([0, 40, 80]);
    expect(s.written[0]!.keyframe).toBe(true);
    expect(s.written).toHaveLength(10); // the buffered frames, then live
    expect(s.opts.baseTicks).toBe(0);
    expect(s.opts.outputs.map((o) => o.fd)).toEqual([3, 4]);
    expect(s.opts.args).toContain("fps=25");
    expect(s.opts.tracks[0]).toMatchObject({ kind: "video", codec: "avc1", width: 1280, height: 720, defaultDurationNs: 40_000_000 });
    expect(t.renditions.map((r) => [r.spec.role, r.spec.targetBitrate])).toEqual([["transcode", 1_000_000], ["transcode", 1_000_000]]);
    expect(t.logs.find((l) => l.msg === "transcoder session start")).toMatchObject({ connectionId: "conn-tc", restart: false, sourceFps: 25 });
  });

  it("every rendition's segments follow the primary's: same msn and segment start PTS", () => {
    const t = new TcRig();
    t.feedTo(7000);
    t.rig.close();
    t.tc.close();
    const prim = segments(t.rig.primary.rec);
    expect(msns(prim)).toEqual([0, 1, 2, 3]);
    for (const r of t.renditions) {
      const segs = segments(r.rec);
      expect(msns(segs).slice(0, 3)).toEqual([0, 1, 2]);
      expect(segs.slice(0, 3).map((s) => s.startPts)).toEqual(prim.slice(0, 3).map((s) => s.startPts));
      expect(segs.every((s) => !s.gap)).toBe(true);
    }
  });

  it("close(): the session is closed, every rendition's output ends, and later input is ignored", () => {
    const t = new TcRig();
    t.feedTo(3000);
    t.tc.close();
    expect(t.last.closed).toBe(true);
    for (const r of t.renditions) expect(r.rec.events.at(-1)).toEqual({ e: "end" });
    const n = t.last.written.length;
    t.feed(10);
    expect(t.last.written).toHaveLength(n);
    t.tc.close(); // idempotent
    expect(t.logs.filter((l) => l.msg === "transcoder session stop")).toHaveLength(1);
  });
});

describe("failure, outage and restart (D16, V9 failure / restart metrics)", () => {
  it("a failure puts every follower in outage (gap parts), counts the failure, logs a warning with the cause and the stderr tail, and requests one probe", () => {
    const t = new TcRig();
    t.feedTo(2500); // msn 0 complete, msn 1 open
    t.last.fail("stall", "no frame on output 1");
    expect(t.counters).toEqual({ failures: 1, restarts: 0, probes: 1 });
    const w = t.logs.find((l) => l.msg === "transcoder session failed")!;
    expect(w).toMatchObject({ level: "warn", connectionId: "conn-tc", cause: "stall", detail: "no frame on output 1", restartDelayMs: 1000, stderr: ["fake ffmpeg: last line"] });
    t.feedTo(4500);
    for (const r of t.renditions) {
      const segs = done(r.rec);
      expect(segs.map((s) => [s.msn, s.gap])).toEqual([[0, false], [1, true]]);
      expect(r.rec.of("part").some((p) => p.gap === true)).toBe(true);
    }
    // the primary has no gap
    expect(segments(t.rig.primary.rec).every((s) => !s.gap)).toBe(true);
    expect(t.rig.primary.rec.of("part").every((p) => p.gap !== true)).toBe(true);
  });

  it("no restart before the delay has passed; at the first start after it the session restarts (restart counted), the renditions recover at that segment start without a discontinuity", () => {
    const t = new TcRig();
    t.feedTo(2500);
    t.last.fail(); // at 2500: restart not before 3500
    t.feedTo(4000); // the start at 4000 is after the delay
    expect(t.sessions).toHaveLength(1);
    t.feedTo(4400); // 8+ frames after the start: the session starts
    t.feedTo(4800);
    expect(t.sessions).toHaveLength(2);
    expect(t.counters.restarts).toBe(1);
    expect(t.logs.filter((l) => l.msg === "transcoder session start").map((l) => l.restart)).toEqual([false, true]);
    t.feedTo(8500);
    const prim = segments(t.rig.primary.rec);
    for (const r of t.renditions) {
      const segs = done(r.rec);
      expect(segs.map((s) => [s.msn, s.gap])).toEqual([[0, false], [1, true], [2, false], [3, false]]);
      expect(segs.every((s) => !s.discontinuity)).toBe(true);
      expect(segs.filter((s) => !s.gap && s.msn >= 2).map((s) => s.startPts)).toEqual(prim.filter((s) => s.msn >= 2).map((s) => s.startPts).slice(0, 2));
      expect(segs.find((s) => s.msn === 2)!.programDateTime).toBe(prim[2]!.programDateTime);
    }
  });

  it("the restart delay is 1 s, doubles on repeated failures up to restartMaxDelayMs, and resets after a session completed a segment on every output", () => {
    const t = new TcRig({ restartMaxDelayMs: 4000 });
    const failTimes: number[] = [];
    const startTimes: number[] = [];
    /** Feeds until the next session exists; returns the source time of its first frame. */
    const runUntilSession = (n: number): void => {
      for (let i = 0; i < 1000 && t.sessions.length < n; i++) t.feed(1);
      expect(t.sessions).toHaveLength(n);
      startTimes.push(t.last.written[0]!.dts / 90);
    };
    runUntilSession(1);
    for (let n = 2; n <= 5; n++) {
      t.feed(2); // fails right after its start: no segment completed
      failTimes.push(t.clock);
      t.last.fail();
      runUntilSession(n);
    }
    expect(t.failureDelays()).toEqual([1000, 2000, 4000, 4000]);
    const waits = failTimes.map((f, i) => startTimes[i + 1]! - f);
    expect(waits[0]).toBeGreaterThanOrEqual(1000);
    expect(waits[1]).toBeGreaterThanOrEqual(2000);
    expect(waits[2]).toBeGreaterThanOrEqual(4000);
    expect(waits[3]).toBeGreaterThanOrEqual(4000);
    expect(waits[3]).toBeLessThan(4000 + 2000 + 400); // not 8 s: capped, and the next start comes at most one segment later
    // this session now completes segments on every output (two matched key frames each), then fails: the delay is back to 1 s
    t.feedTo(t.clock + 6000);
    t.last.fail();
    expect(t.failureDelays()).toEqual([1000, 2000, 4000, 4000, 1000]);
    expect(t.counters).toEqual({ failures: 5, restarts: 4, probes: 5 });
  });

  it("the §5 metrics change on their triggers: engine_transcoder_failures_total on a failure, engine_transcoder_restarts_total on the restart", () => {
    const m = createEngineMetrics({ connections: () => 0, drainMode: () => null, subscriptions: () => [] });
    const t = new TcRig({ hooks: { failure: () => m.transcoderFailure(), restart: () => m.transcoderRestart() } });
    const scrape = (): { f: number; r: number } => {
      const p = parseProm(m.registry.render());
      return { f: p.get("engine_transcoder_failures_total") ?? 0, r: p.get("engine_transcoder_restarts_total") ?? 0 };
    };
    expect(scrape()).toEqual({ f: 0, r: 0 });
    t.feedTo(2500);
    expect(scrape()).toEqual({ f: 0, r: 0 });
    t.last.fail();
    expect(scrape()).toEqual({ f: 1, r: 0 });
    t.feedTo(5000);
    expect(scrape()).toEqual({ f: 1, r: 1 });
  });

  it("a spawn failure is a session failure like any other", () => {
    const t = new TcRig();
    t.feedTo(1000);
    t.last.fail("spawn_error", "spawn ffmpeg ENOENT");
    expect(t.counters.failures).toBe(1);
    expect(t.logs.find((l) => l.msg === "transcoder session failed")).toMatchObject({ cause: "spawn_error" });
  });

  it("a misaligned follower (not a key frame at the segment start's PTS) is a session failure, not a removal: every rendition enters outage, the store outputs stay open", () => {
    const t = new TcRig();
    t.feedTo(1500);
    t.last.auto = false;
    t.feedTo(2200); // the start at 2000 is in the followers' queues
    // the encoder's output 0 delivers a non-key frame at the start's PTS
    for (const f of t.frames.filter((x) => x.t >= 1500 && x.t <= 2000)) t.last.output({ dts: f.t * 90, cts: 0, keyframe: f.t === 2000 ? false : f.key }, 0);
    expect(t.misaligned.map((m) => m.kind)).toEqual(["not_keyframe"]);
    expect(t.counters.failures).toBe(1);
    expect(t.logs.find((l) => l.msg === "transcoder session failed")).toMatchObject({ cause: "misaligned" });
    expect(t.last.closed).toBe(true);
    for (const r of t.renditions) expect(r.rec.events.some((e) => e.e === "end")).toBe(false);
  });
});

describe("D17: a restarted session's changed configuration", () => {
  it("keeps the session, keeps the follower in outage, discards that output until the next start, which becomes a discontinuity for every rendition (primary included); no further restart", () => {
    const t = new TcRig({ outputConfig: (session) => (session === 0 ? clipConfig("640x360") : clipConfig("320x180")) });
    t.feedTo(2500);
    t.last.fail();
    t.feedTo(5000); // restart at the start 4000 (after 3500): the new session's config differs from the last init
    expect(t.sessions).toHaveLength(2);
    expect(t.logs.some((l) => l.level === "warn" && String(l.msg).startsWith("transcoder output configuration changed"))).toBe(true);
    t.feedTo(10500);
    // no restart loop, the session was neither ended nor closed
    expect(t.sessions).toHaveLength(2);
    expect(t.last.closed).toBe(false);
    expect(t.counters.failures).toBe(1);
    // the forced discontinuity: the first start after the change is a discontinuity for the primary too, and only that one
    const starts = t.rig.commands.filter((c) => c.type === "start");
    expect(starts.map((s) => [s.msn, s.discontinuity])).toEqual([[0, false], [1, false], [2, false], [3, true], [4, false], [5, false]]);
    for (const r of t.renditions) {
      const segs = done(r.rec);
      expect(segs.map((s) => [s.msn, s.gap, s.discontinuity])).toEqual([[0, false, false], [1, true, false], [2, true, false], [3, false, true], [4, false, false]]);
      expect(r.rec.of("init").map((i) => i.version)).toEqual([0, 1]); // the new configuration is a new init version
      expect(segs.find((s) => s.msn === 3)!.discBefore).toBe(0);
      expect(segs.find((s) => s.msn === 4)!.discBefore).toBe(1);
    }
    const prim = segments(t.rig.primary.rec);
    expect(prim.find((s) => s.msn === 3)!.discontinuity).toBe(true);
    expect(segments(t.renditions[0]!.rec).find((s) => s.msn === 3)!.startPts).toBe(prim.find((s) => s.msn === 3)!.startPts);
  });
});

describe("D17 after a failed recovery", () => {
  it("restart -> D17 with raw1 -> the session fails before the first output frame -> restart producing raw1: the configuration is compared with the last emitted init first; the recovery is a discontinuity or consistent with the emitted init, never raw1 frames under an older init", () => {
    const c0 = clipConfig("640x360");
    const c1 = clipConfig("320x180");
    const t = new TcRig({ outputConfig: (session) => (session === 0 ? c0 : c1) });
    t.feedTo(2500);
    t.last.fail(); // session 0 fails: the restart waits until 3500
    t.feedTo(5100); // session 1 starts at the keyframe 4000 (+ the measuring frames) and reports raw1: held, a discontinuity is requested
    expect(t.sessions).toHaveLength(2);
    t.last.auto = false; // the encoder's output is late
    t.feedTo(6100); // the discontinuity start at 6000 resumes the outputs with raw1; no output frame arrived
    t.last.fail(); // fails before the first output frame of the discontinuity segment
    expect(t.counters.failures).toBe(2);
    t.feedTo(14500); // the restart (delay 2 s) at the start 10000: session 2 reports raw1 again
    expect(t.sessions).toHaveLength(3);
    expect(t.last.closed).toBe(false);
    for (const r of t.renditions) {
      const segs = segments(r.rec);
      const inits = r.rec.of("init");
      // every media segment's init carries the configuration of its frames: raw1 frames only under the init of raw1
      const mediaAfter = segs.filter((x) => !x.gap && x.msn >= 3);
      expect(mediaAfter.length).toBeGreaterThan(0);
      for (const m of mediaAfter) {
        const start = r.rec.of("segmentStart").find((e) => e.msn === m.msn)!;
        expect(start.initVersion, `segment ${m.msn}`).toBe(inits[inits.length - 1]!.version);
      }
      expect(inits.map((i) => i.version)).toEqual([0, 1]);
      expect(segs.filter((x) => x.msn >= 3).every((x) => x.discontinuity === (x.msn === 3))).toBe(true); // one discontinuity, the one the change asked for
      expect(segs.filter((x) => !x.gap && x.msn >= 3 && x.msn < 5)).toEqual([]);
    }
    expect(t.counters.failures).toBe(2);
  });
});

describe("a pending start that waited too long for the ending session (D16)", () => {
  /** A source discontinuity at `at`; the ending session never exits. Returns the rig fed up to `to`. */
  function stalled(o: { keyEvery: number; at: number; to: number }): TcRig {
    const t = new TcRig({ keyEvery: o.keyEvery });
    t.feedTo(o.at);
    t.last.hangOnEnd = true; // the session does not exit after the end of its input
    t.rig.scheduler.sourceDiscontinuity("config"); // the session ends; the next keyframe starts a new range
    expect(t.last.ended).toBe(true);
    t.feedTo(o.to);
    return t;
  }

  /** What the followers must show after the stall: gap segments for the range, then media at a later start; no misalignment. */
  function expectRecovered(t: TcRig, firstStart: number): void {
    expect(t.sessions).toHaveLength(2);
    expect(t.sessions[0]!.closed).toBe(true); // the stalled process was terminated
    expect(t.last.closed).toBe(false);
    expect(t.counters).toEqual({ failures: 1, restarts: 1, probes: 1 });
    expect(t.logs.find((l) => l.msg === "transcoder session failed")).toMatchObject({ cause: "end_timeout", restartDelayMs: 1000 });
    expect(t.misaligned).toEqual([]); // no missing_keyframe
    expect(t.logs.some((l) => l.msg === "transcoder session failed" && l.cause === "misaligned")).toBe(false);
    const prim = segments(t.rig.primary.rec);
    const next = t.sessions[1]!.written[0]!.dts; // the new session starts at a keyframe, a later start
    expect(next / 90).toBeGreaterThan(firstStart);
    for (const r of t.renditions) {
      const segs = segments(r.rec);
      const range = segs.filter((x) => x.msn >= 2 && x.startPts === undefined);
      // the range of the stranded start: gap parts only, every segment from it up to the new session's start is a gap
      expect(range.length).toBeGreaterThan(0);
      expect(range.every((x) => x.gap && x.parts.length > 0 && x.parts.every((p) => p.gap === true))).toBe(true);
      expect(range[0]!.discontinuity).toBe(true);
      expect(prim.find((x) => x.msn === range[0]!.msn)!.startPts).toBe(firstStart * 90);
      const resume = segs.find((x) => x.msn >= 2 && x.startPts !== undefined)!;
      expect(resume.startPts).toBe(next);
      expect(resume.startPts).toBe(prim.find((x) => x.msn === resume.msn)!.startPts);
      expect(resume.gap).toBe(false);
      expect(segs.filter((x) => x.msn > range[0]!.msn && x.msn < resume.msn).every((x) => x.gap)).toBe(true);
    }
  }

  it("the pending input span passes maxInputBufferMs (3 s keyframes): the stalled session is terminated as a failure, every follower is in outage (gap parts) so the start is consumed, the next session starts at a later start", () => {
    const t = stalled({ keyEvery: 75, at: 4000, to: 8000 }); // the discontinuity start is 6000; its pending input reaches 2000 ms at 8040
    expect(t.sessions[0]!.closed).toBe(false);
    t.feedTo(8100);
    expect(t.sessions[0]!.closed).toBe(true);
    expect(t.sessions).toHaveLength(1);
    expect(t.counters).toEqual({ failures: 1, restarts: 0, probes: 1 });
    t.feedTo(14000); // the delay (1 s) ends at 9040: the next start is 12000
    expectRecovered(t, 6000);
    expect(t.sessions[1]!.written[0]!.dts).toBe(12000 * 90);
  });

  it("a new start arrives while the previous one is still waiting for the ending session (2 s segments): the same, the earlier start is not stranded", () => {
    const t = stalled({ keyEvery: 25, at: 2500, to: 4900 }); // discontinuity start 3000, still pending
    expect(t.sessions[0]!.closed).toBe(false);
    t.feedTo(9500); // start 5000 comes: terminate; the delay ends at 6000: the next start is 7000
    expectRecovered(t, 3000);
    expect(t.sessions[1]!.written[0]!.dts).toBe(7000 * 90);
  });
});

describe("D19: source resolution change", () => {
  it("compat retargets, renditions no longer below the source are removed (output ended, units released); the session ends at the discontinuity and a new one starts with the new plan", () => {
    const t = new TcRig({ source: { videoCodec: "hvc1" }, ladder: [E(480), E(360)] });
    expect(t.plan.renditions.map((r) => r.key)).toEqual(["compat", "t0", "t1"]);
    expect(t.lease.units).toBe(3);
    t.feedTo(4500);
    expect(t.sessions).toHaveLength(1);
    expect(t.renditions.map((r) => r.spec.role)).toEqual(["compat", "transcode", "transcode"]);
    // the source becomes 640x360: the primary's config change, then its discontinuity (what the pipeline does)
    const next = clipConfig("640x360");
    t.tc.sourceConfig?.(next, t.configs.aac);
    expect(t.lease.units).toBe(1); // 480 and 360 are no longer below 360
    expect(t.renditions[1]!.rec.events.at(-1)).toEqual({ e: "end" });
    expect(t.renditions[2]!.rec.events.at(-1)).toEqual({ e: "end" });
    expect(t.renditions[0]!.rec.events.some((e) => e.e === "end")).toBe(false);
    t.rig.primary.r.setConfigs(next, t.configs.aac);
    t.rig.scheduler.sourceDiscontinuity("config");
    expect(t.sessions[0]!.ended).toBe(true);
    expect(t.logs.some((l) => l.msg === "rendition_removed" && l.level === "warn")).toBe(true);
    t.feedTo(8000);
    expect(t.sessions).toHaveLength(2);
    const s2 = t.sessions[1]!;
    expect(s2.opts.outputs).toHaveLength(1);
    expect(s2.opts.args).toContain("scale=640:360");
    expect(s2.opts.tracks[0]).toMatchObject({ width: 640, height: 360 });
    const disc = t.rig.commands.filter((c) => c.type === "start" && c.discontinuity);
    expect(disc).toHaveLength(1);
    const msn = disc[0]!.type === "start" ? disc[0]!.msn : -1;
    const compat = segments(t.renditions[0]!.rec);
    expect(compat.find((s) => s.msn === msn)).toMatchObject({ discontinuity: true });
    expect(compat.filter((s) => s.msn < msn).every((s) => !s.gap)).toBe(true);
    expect(t.counters.failures).toBe(0);
  });
});
