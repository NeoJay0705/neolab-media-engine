import { describe, expect, it } from "vitest";
import { Scheduler, type SchedulerCommand } from "../src/media/scheduler.js";

/** P9 D7: the Scheduler's command stream (start / progress / end), discontinuities, the PDT anchor and the closing rules. */

const PART = 500 * 90;
const SEG = 2000 * 90;
const MAX = 12 * 90000;
const NOW = 1_700_000_000_000;

function make(o: { canStart?: () => boolean; now?: () => number } = {}) {
  const cmds: SchedulerCommand[] = [];
  const s = new Scheduler({ partTargetTicks: PART, segmentTargetTicks: SEG, maxSegmentTicks: MAX, now: o.now ?? (() => NOW), canStart: o.canStart ?? (() => true) });
  s.subscribe((c) => cmds.push(c));
  return { s, cmds };
}

/** 25 fps frames from `fromMs` (exclusive end `toMs`), a keyframe at every multiple of `keyEvery` ms (from the first frame). */
function feed(s: Scheduler, fromMs: number, toMs: number, keyEvery = 1000, ptsOffsetMs = 0): void {
  for (let t = fromMs; t < toMs; t += 40) s.frame({ dts: t * 90, pts: (t + ptsOffsetMs) * 90, keyframe: (t - fromMs) % keyEvery === 0 });
}


describe("scheduler: command stream (D7)", () => {
  it("start { msn, keyDts, keyPts, discontinuity, programDateTime, discBefore }, progress per frame, end { endPts } before the next start", () => {
    const { s, cmds } = make();
    feed(s, 1000, 5000, 1000, 80); // PTS = DTS + 80 ms (B-frame delay)
    const starts = cmds.flatMap((c) => (c.type === "start" ? [c] : []));
    expect(starts).toEqual([
      { type: "start", msn: 0, keyDts: 1000 * 90, keyPts: 1080 * 90, discontinuity: false, programDateTime: NOW, discBefore: 0 },
      { type: "start", msn: 1, keyDts: 3000 * 90, keyPts: 3080 * 90, discontinuity: false, programDateTime: NOW + 2000, discBefore: 0 },
    ]);
    // the keyframe at 2000 ms is 1000 ms after the start: no closing; at 3000 ms the segment reached its 2 s target
    const i = cmds.findIndex((c) => c.type === "end");
    expect(cmds[i]).toEqual({ type: "end", msn: 0, endPts: 3080 * 90, reason: "keyframe", hintNext: true });
    expect(cmds[i + 1]).toBe(starts[1]);
    // progress: monotonic running maximum of the PTS accepted into the segment
    const prog = cmds.flatMap((c) => (c.type === "progress" && c.msn === 0 ? [c.pts] : []));
    expect(prog.length).toBe(49); // frames 1040..2960
    expect(prog[0]).toBe(1120 * 90);
    for (let k = 1; k < prog.length; k++) expect(prog[k]!).toBeGreaterThanOrEqual(prog[k - 1]!);
    expect(prog.at(-1)).toBe(3040 * 90);
  });

  it("a keyframe within half a frame below the target closes the segment; further below it does not (ms rounding)", () => {
    const { s, cmds } = make();
    for (let t = 0; t <= 1940; t += 40) s.frame({ dts: t * 90, pts: t * 90, keyframe: t === 0 });
    s.frame({ dts: 1980 * 90, pts: 1980 * 90, keyframe: true }); // 20 ms early = half of the 40 ms frame gap: closes
    expect(cmds.filter((c) => c.type === "start").map((c) => c.msn)).toEqual([0, 1]);
    const b = make();
    for (let t = 0; t <= 1940; t += 40) b.s.frame({ dts: t * 90, pts: t * 90, keyframe: t === 0 });
    b.s.frame({ dts: 1960 * 90, pts: 1960 * 90, keyframe: true }); // 40 ms early, 20 ms frame gap (threshold 10 ms): does not
    expect(b.cmds.filter((c) => c.type === "start")).toHaveLength(1);
  });

  it("no segment starts before a keyframe, nor while canStart is false; the first keyframe after it starts msn 0", () => {
    let ok = false;
    const { s, cmds } = make({ canStart: () => ok });
    s.frame({ dts: 0, pts: 0, keyframe: false });
    s.frame({ dts: 3600, pts: 3600, keyframe: true }); // keyframe, but not startable
    expect(cmds).toEqual([]);
    expect(s.open).toBe(false);
    ok = true;
    s.frame({ dts: 7200, pts: 7200, keyframe: false });
    expect(cmds).toEqual([]);
    s.frame({ dts: 10800, pts: 10800, keyframe: true });
    expect(cmds.map((c) => [c.type, c.msn])).toEqual([["start", 0]]);
  });

  it("segment_too_long: an open segment that would pass the maximum, and a wait for a keyframe after a discontinuity", () => {
    const { s } = make();
    s.markPublished();
    s.frame({ dts: 0, pts: 0, keyframe: true });
    let r: string | undefined;
    let t = 0;
    while (!r) r = s.frame({ dts: (t += 40 * 90), pts: t, keyframe: false });
    expect(r).toBe("segment_too_long");
    expect(t).toBeGreaterThan(MAX - 3600); // the frame that would end the segment past the maximum
    const p = make();
    p.s.markPublished();
    p.s.frame({ dts: 0, pts: 0, keyframe: true });
    p.s.frame({ dts: 3600, pts: 3600, keyframe: false });
    p.s.sourceDiscontinuity("config"); // pending: waits for a keyframe, bounded by the maximum since the last pushed frame
    expect(p.s.frame({ dts: 3600 + MAX, pts: 3600 + MAX, keyframe: false })).toBeUndefined();
    expect(p.s.frame({ dts: 3600 + MAX + 1, pts: 3600 + MAX + 1, keyframe: false })).toBe("segment_too_long");
  });
});

describe("scheduler: discontinuities (D7, D17)", () => {
  it("a published source discontinuity ends the open segment (flush, hint due) and the next keyframe starts a discontinuity segment; discBefore counts it afterwards", () => {
    const { s, cmds } = make();
    feed(s, 0, 2500);
    s.markPublished();
    s.sourceDiscontinuity("config");
    expect(s.open).toBe(false);
    expect(cmds.at(-1)).toEqual({ type: "end", msn: 1, endPts: expect.any(Number), reason: "flush", hintNext: true });
    s.sourceDiscontinuity("config"); // already pending: nothing more
    expect(cmds.filter((c) => c.type === "end" && c.reason === "flush")).toHaveLength(1);
    s.frame({ dts: 4000 * 90, pts: 4000 * 90, keyframe: false }); // dropped until a keyframe
    s.frame({ dts: 4040 * 90, pts: 4040 * 90, keyframe: true });
    const starts = cmds.flatMap((c) => (c.type === "start" ? [c] : []));
    expect(starts.map((c) => [c.msn, c.discontinuity, c.discBefore])).toEqual([[0, false, 0], [1, false, 0], [2, true, 0]]);
    feed(s, 4080, 8200);
    expect(cmds.flatMap((c) => (c.type === "start" ? [c.discBefore] : []))).toEqual([0, 0, 0, 1, 1]);
  });

  it("the end of the flushed segment is the last frame plus its duration", () => {
    const { s, cmds } = make();
    feed(s, 0, 1000);
    s.markPublished();
    s.sourceDiscontinuity("config");
    expect(cmds.at(-1)).toMatchObject({ type: "end", reason: "flush", endPts: 1000 * 90 });
  });

  it("a jump re-anchors PROGRAM-DATE-TIME at the next start; a config change does not", () => {
    let wall = NOW;
    const { s, cmds } = make({ now: () => wall });
    feed(s, 0, 1000);
    s.markPublished();
    wall = NOW + 777;
    s.sourceDiscontinuity("config");
    s.frame({ dts: 5000 * 90, pts: 5000 * 90, keyframe: true }); // same anchor: PDT follows the DTS
    expect(cmds.flatMap((c) => (c.type === "start" ? [c.programDateTime] : []))).toEqual([NOW, NOW + 5000]);
    wall = NOW + 9999;
    s.sourceDiscontinuity("jump");
    s.frame({ dts: 5500 * 90, pts: 5500 * 90, keyframe: true });
    expect(cmds.flatMap((c) => (c.type === "start" ? [c.programDateTime] : []))).toEqual([NOW, NOW + 5000, NOW + 9999]);
  });

  it("before the first part was published a discontinuity discards the open segment: the next start reuses its msn and re-anchors", () => {
    let wall = NOW;
    const { s, cmds } = make({ now: () => wall });
    feed(s, 0, 600);
    expect(cmds[0]).toMatchObject({ type: "start", msn: 0, programDateTime: NOW });
    wall = NOW + 50;
    s.sourceDiscontinuity("config");
    expect(cmds.at(-1)).toMatchObject({ type: "end", msn: 0, reason: "discard" });
    expect(s.open).toBe(false);
    s.frame({ dts: 700 * 90, pts: 700 * 90, keyframe: true });
    const starts = cmds.flatMap((c) => (c.type === "start" ? [c] : []));
    expect(starts.map((c) => [c.msn, c.discontinuity, c.discBefore, c.programDateTime])).toEqual([[0, false, 0, NOW], [0, false, 0, NOW + 50]]);
    // not open: nothing to discard
    const n = cmds.length;
    s.sourceDiscontinuity("jump");
    expect(cmds.length).toBeGreaterThan(n); // the open one (msn 0, again) is discarded
    const m = cmds.length;
    s.sourceDiscontinuity("jump");
    expect(cmds.length).toBe(m);
  });

  it("close: a published open segment is flushed (no hint), an unpublished one discarded; closed twice emits nothing more", () => {
    const a = make();
    feed(a.s, 0, 500);
    a.s.markPublished();
    a.s.close();
    expect(a.cmds.at(-1)).toMatchObject({ type: "end", reason: "flush", hintNext: false });
    const n = a.cmds.length;
    a.s.close();
    expect(a.cmds.length).toBe(n);
    const b = make();
    feed(b.s, 0, 500);
    b.s.close();
    expect(b.cmds.at(-1)).toMatchObject({ type: "end", reason: "discard" });
  });

  it("D17: requestDiscontinuity marks the next start not yet emitted, including a keyframe closing start; once", () => {
    const { s, cmds } = make();
    feed(s, 0, 1500);
    s.requestDiscontinuity();
    feed(s, 1500, 7500, 1000);
    const starts = cmds.flatMap((c) => (c.type === "start" ? [c] : []));
    expect(starts.map((c) => [c.msn, c.discontinuity, c.discBefore])).toEqual([[0, false, 0], [1, true, 0], [2, false, 1], [3, false, 1]]);
  });

  it("D17: a request while pending marks that pending start only once (not twice counted)", () => {
    const { s, cmds } = make();
    feed(s, 0, 1000);
    s.markPublished();
    s.sourceDiscontinuity("config");
    s.requestDiscontinuity();
    feed(s, 3000, 6200, 1000);
    expect(cmds.flatMap((c) => (c.type === "start" ? [[c.msn, c.discontinuity, c.discBefore]] : []))).toEqual([[0, false, 0], [1, true, 0], [2, false, 1]]);
  });

  it("subscribe returns an unsubscribe; commands reach every listener in order", () => {
    const s = new Scheduler({ partTargetTicks: PART, segmentTargetTicks: SEG, maxSegmentTicks: MAX, now: () => NOW, canStart: () => true });
    const a: string[] = [];
    const b: string[] = [];
    const un = s.subscribe((c) => a.push(c.type));
    s.subscribe((c) => b.push(c.type));
    s.frame({ dts: 0, pts: 0, keyframe: true });
    un();
    s.frame({ dts: 3600, pts: 3600, keyframe: false });
    expect(a).toEqual(["start"]);
    expect(b).toEqual(["start", "progress"]);
  });
});
