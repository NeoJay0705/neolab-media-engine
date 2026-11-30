import { beforeAll, describe, expect, it } from "vitest";
import type { VideoSample } from "../src/media/fmp4.js";
import { parseMoof } from "./helpers/moof.js";
import {
  audioAt, FRAME_MS, makeConfigs, makeFrames, partVideoDts, PART, Rig, segments, type Configs, type Ev, type Frame, type Node, type Rec,
} from "./helpers/renditions.js";

/**
 * P9 V6 (follower part): delayed followers follow the scheduler's commands (D8), audio (D9), gaps (D13) and the
 * scheduler side of D17. Everything runs on recording fake outputs; the store is not involved.
 */

let configs: Configs;
beforeAll(() => {
  configs = makeConfigs();
}, 60_000);

const TICKS_PER_MS = 90;
const noDiscBefore = (e: Ev): Ev => {
  if (e.e !== "segmentStart") return e;
  const { discBefore: _d, ...rest } = e;
  return rest;
};
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const parts = (r: Rec) => r.of("part");
const hintsAfter = (r: Rec, mark: number): Ev[] => r.events.slice(mark).filter((e) => e.e === "hint");

/** Facts that must match between the primary and a follower for the segments both produced (msn, start PTS, discontinuity, PDT). */
function expectAligned(primary: Rec, follower: Rec, fromMsn = 0): void {
  const p = segments(primary);
  const f = segments(follower).filter((s) => s.msn >= fromMsn && s.startPts !== undefined);
  expect(f.length).toBeGreaterThan(0);
  for (const s of f) {
    const q = p.find((x) => x.msn === s.msn)!;
    expect(q, `primary has segment ${s.msn}`).toBeDefined();
    expect({ msn: s.msn, startPts: s.startPts, discontinuity: s.discontinuity, pdt: s.programDateTime }).toEqual({
      msn: q.msn, startPts: q.startPts, discontinuity: q.discontinuity, pdt: q.programDateTime,
    });
  }
}

describe("V6 follower: alignment of a delayed follower (D8)", () => {
  it("a follower fed 300 ms later yields the primary's msn, segment start PTS and discontinuity count, with byte-identical parts", () => {
    const rig = new Rig({ configs });
    const fol = rig.addFollower(300);
    const frames = makeFrames({ count: 200 });
    rig.feedPrimary(frames);
    rig.feed(fol, frames);
    rig.run();
    rig.close();
    const p = segments(rig.primary.rec);
    const f = segments(fol.rec);
    expect(p.map((s) => s.msn)).toEqual([0, 1, 2, 3]);
    expect(f.map((s) => ({ msn: s.msn, startPts: s.startPts, discontinuity: s.discontinuity, pdt: s.programDateTime }))).toEqual(
      p.map((s) => ({ msn: s.msn, startPts: s.startPts, discontinuity: s.discontinuity, pdt: s.programDateTime })),
    );
    expect(p.map((s) => s.startPts)).toEqual([0, 2000 * 90, 4000 * 90, 6000 * 90]);
    expect(f.map((s) => s.discBefore)).toEqual([0, 0, 0, 0]);
    expect(p.map((s) => s.discBefore)).toEqual([undefined, undefined, undefined, undefined]); // the primary's events are as P8
    // the follower copies audio and releases it up to its frame DTS: its output equals the primary's byte for byte
    expect(fol.rec.events.map(noDiscBefore)).toEqual(rig.primary.rec.events);
    expect(parts(fol.rec).some((x) => !x.independent)).toBe(true);
    for (const x of parts(fol.rec)) expect(x.durationSec).toBeLessThanOrEqual(0.5);
    expect(fol.rec.of("end")).toHaveLength(1);
    expect(fol.misaligned).toEqual([]);
  });

  it("across a source discontinuity: same msn, start PTS, discontinuity flags and discBefore as the primary's count", () => {
    const rig = new Rig({ configs });
    const fol = rig.addFollower(300);
    const frames = makeFrames({ count: 200, jumps: [{ atIndex: 100, by: 500 }] });
    rig.at(frames[100]!.wall, () => rig.scheduler.sourceDiscontinuity("jump"));
    rig.feedPrimary(frames);
    rig.feed(fol, frames);
    rig.run();
    rig.close();
    const p = segments(rig.primary.rec);
    const f = segments(fol.rec);
    expect(p.map((s) => [s.msn, s.discontinuity])).toEqual([[0, false], [1, false], [2, true], [3, false]]);
    expect(f.map((s) => [s.msn, s.discontinuity, s.discBefore])).toEqual([[0, false, 0], [1, false, 0], [2, true, 0], [3, false, 1]]);
    expectAligned(rig.primary.rec, fol.rec);
    expect(fol.rec.events.map(noDiscBefore)).toEqual(rig.primary.rec.events);
    expect(fol.misaligned).toEqual([]);
  });

  it("a follower that starts after a discontinuity gets discBefore = the discontinuities before its first segment, then follows later ones", () => {
    const rig = new Rig({ configs });
    const frames = makeFrames({ count: 240, jumps: [{ atIndex: 100, by: 500 }, { atIndex: 175, by: 500 }] });
    rig.at(frames[100]!.wall, () => rig.scheduler.sourceDiscontinuity("jump"));
    // phase 1: up to (excluding) index 125; the follower joins in the middle of segment 2, after the first discontinuity
    rig.feedPrimary(frames.slice(0, 125));
    rig.run();
    const fol = rig.addFollower(300);
    rig.at(frames[175]!.wall, () => rig.scheduler.sourceDiscontinuity("jump"));
    rig.feedPrimary(frames.slice(125));
    rig.feed(fol, frames); // frames before its first start are dropped
    rig.run();
    rig.close();
    const p = segments(rig.primary.rec);
    const f = segments(fol.rec);
    expect(p.map((s) => [s.msn, s.discontinuity])).toEqual([[0, false], [1, false], [2, true], [3, false], [4, true], [5, false]]);
    // the follower's first segment is the first start after it joined (msn 3): one discontinuity (msn 2) lies before it
    expect(f.map((s) => [s.msn, s.discontinuity, s.discBefore])).toEqual([[3, false, 1], [4, true, 1], [5, false, 2]]);
    for (const s of f) expect(s.discBefore).toBe(p.filter((x) => x.msn < s.msn && x.discontinuity).length);
    expectAligned(rig.primary.rec, fol.rec);
    expect(fol.misaligned).toEqual([]);
    expect(fol.rec.of("init")).toHaveLength(1);
  });

  it("a session end (endInput) completes the open segment; the follower then follows the next start", () => {
    const rig = new Rig({ configs });
    const fol = rig.addFollower(300);
    const frames = makeFrames({ count: 200, jumps: [{ atIndex: 100, by: 500 }] });
    rig.at(frames[100]!.wall, () => rig.scheduler.sourceDiscontinuity("jump"));
    rig.feedPrimary(frames);
    rig.feed(fol, frames.slice(0, 100)); // the old range's session ends at the discontinuity
    rig.at(frames[99]!.wall + 300 + FRAME_MS, () => fol.r.endInput());
    rig.feed(fol, frames.slice(100)); // a new session starts at the new range's first keyframe
    rig.run();
    rig.close();
    const f = segments(fol.rec);
    expect(f.map((s) => [s.msn, s.discontinuity, s.discBefore])).toEqual([[0, false, 0], [1, false, 0], [2, true, 0], [3, false, 1]]);
    expect(f[1]!.durationSec).toBeCloseTo(segments(rig.primary.rec)[1]!.durationSec!, 9);
    expect(fol.misaligned).toEqual([]);
  });
});

describe("V6 follower: outage and gap parts (D13 follower side)", () => {
  it("outage mid-segment: gap parts <= PART-TARGET from the last emitted PTS to endPts, gap segments after it, no hint in outage", () => {
    const rig = new Rig({ configs });
    const fol = rig.addFollower(300);
    const frames = makeFrames({ count: 200 });
    let mark = -1;
    rig.at(2700, () => {
      mark = fol.rec.events.length;
      fol.r.setOutage(true);
    });
    rig.feedPrimary(frames);
    rig.feed(fol, frames);
    rig.run();
    rig.close();
    const p = segments(rig.primary.rec);
    const f = segments(fol.rec);
    expect(f.map((s) => s.msn)).toEqual([0, 1, 2, 3]);
    expect(f.map((s) => s.programDateTime)).toEqual(p.map((s) => s.programDateTime));
    expect(f[0]!.gap).toBe(false);
    // segment 1: media parts, then gap parts up to the primary's segment end (2.0 s)
    const s1 = f[1]!;
    const media = s1.parts.filter((x) => !x.gap);
    const gaps = s1.parts.filter((x) => x.gap);
    expect(media.length).toBeGreaterThanOrEqual(1);
    expect(gaps.length).toBeGreaterThanOrEqual(1);
    expect(s1.parts.indexOf(gaps[0]!)).toBe(media.length); // gap parts follow the media parts
    expect(s1.parts.map((x) => x.index)).toEqual(s1.parts.map((_, i) => i));
    expect(s1.gap).toBe(true);
    expect(sum(s1.parts.map((x) => x.durationSec))).toBeCloseTo(p[1]!.durationSec!, 9);
    // the gap starts where the last media part ended (the last emitted PTS) and the segment is contiguous
    const lastMedia = media[media.length - 1]!;
    const dts = partVideoDts(lastMedia);
    expect(s1.startPts! / TICKS_PER_MS + sum(media.map((x) => x.durationSec * 1000))).toBeCloseTo(dts[dts.length - 1]! / TICKS_PER_MS + FRAME_MS, 3);
    // later segments are all gaps, with the primary's boundaries and PDT
    for (const s of f.slice(2)) {
      expect(s.startPts).toBeUndefined();
      expect(s.parts.every((x) => x.gap)).toBe(true);
      expect(s.gap).toBe(true);
      expect(s.durationSec).toBeCloseTo(p[s.msn]!.durationSec!, 9);
    }
    for (const g of parts(fol.rec).filter((x) => x.gap)) {
      expect(g.bytes.length).toBe(0);
      expect(g.independent).toBe(false);
      expect(g.durationSec * 90000).toBeLessThanOrEqual(PART);
      expect(g.durationSec).toBeGreaterThan(0);
    }
    expect(hintsAfter(fol.rec, mark)).toEqual([]);
    expect(fol.rec.of("end")).toHaveLength(1);
    // the primary is unaffected
    expect(parts(rig.primary.rec).some((x) => x.gap)).toBe(false);
  });

  it("recovery happens at a later segment start: gap segments until then, then media from the keyframe of that start", () => {
    const rig = new Rig({ configs });
    const fol = rig.addFollower(300);
    const frames = makeFrames({ count: 300 }); // starts at 0, 2000, ... 10000 (msn 0..5)
    let mark = -1;
    rig.at(2700, () => {
      mark = fol.rec.events.length;
      fol.r.setOutage(true);
    });
    rig.at(4600, () => fol.r.setOutage(false)); // inside segment 2
    rig.feedPrimary(frames);
    rig.feed(fol, frames); // dropped in outage; the keyframe at 5000 is no scheduler start and must be ignored
    rig.run();
    rig.close();
    const p = segments(rig.primary.rec);
    const f = segments(fol.rec);
    expect(f.map((s) => s.msn)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(f.map((s) => s.gap)).toEqual([false, true, true, false, false, false]);
    expect(f[2]!.parts.every((x) => x.gap)).toBe(true); // segment 2 began in outage: gap parts only, closed at its end
    expect(f[2]!.durationSec).toBeCloseTo(p[2]!.durationSec!, 9);
    expect(f[3]!.parts[0]!.gap).toBeUndefined();
    expect(f[3]!.parts[0]!.independent).toBe(true);
    expect(f[3]!.startPts).toBe(6000 * 90);
    expect(f[3]!.discontinuity).toBe(false);
    expect(fol.misaligned).toEqual([]);
    expect(fol.rec.of("init")).toHaveLength(1);
    expectAligned(rig.primary.rec, fol.rec, 3);
    for (const x of parts(fol.rec)) expect(x.durationSec * 90000).toBeLessThanOrEqual(PART);
    // no hint while in outage (gap parts and the recovering wait); the segment resumed with media announces its part 0
    const resumeAt = fol.rec.events.findIndex((e) => e.e === "segmentStart" && e.msn === 3);
    expect(hintsAfter({ ...fol.rec, events: fol.rec.events.slice(0, resumeAt) }, mark)).toEqual([]);
    expect(fol.rec.events[resumeAt + 1]).toEqual({ e: "hint", msn: 3, index: 0 });
    // after recovery the cut rules are the primary's: same part layout from segment 3 on
    const layout = (r: Rec): unknown[] => parts(r).filter((x) => x.msn >= 3).map((x) => [x.msn, x.index, x.durationSec, x.independent]);
    expect(layout(fol.rec)).toEqual(layout(rig.primary.rec));
  });
});

describe("V6 follower: misalignment detection (D8)", () => {
  const frames = makeFrames({ count: 200 });
  function runWith(mutate: (v: VideoSample, f: Frame) => VideoSample | null): { rig: Rig; fol: Node; mark: number } {
    const rig = new Rig({ configs });
    let mark = -1;
    const holder: { fol?: Node } = {};
    const fol = rig.addFollower(300, () => {
      mark = holder.fol!.rec.events.length;
    });
    holder.fol = fol;
    rig.feedPrimary(frames);
    rig.feed(fol, frames, () => true, mutate);
    rig.run();
    rig.close();
    return { rig, fol, mark };
  }

  function expectOutageAfter(fol: Node, mark: number, rig: Rig): void {
    const gaps = parts(fol.rec).filter((x) => x.gap);
    expect(gaps.length).toBeGreaterThan(0);
    for (const g of gaps) expect(g.durationSec * 90000).toBeLessThanOrEqual(PART);
    expect(hintsAfter(fol.rec, mark)).toEqual([]);
    // the follower keeps the primary's segment boundaries while in outage
    expect(segments(fol.rec).map((s) => s.msn)).toEqual(segments(rig.primary.rec).map((s) => s.msn));
    expect(parts(rig.primary.rec).some((x) => x.gap)).toBe(false);
  }

  it("a non-keyframe at the next start's keyPts is reported once (not_keyframe), then the follower is in outage", () => {
    const { rig, fol, mark } = runWith((v, f) => (f.index === 50 ? { ...v, keyframe: false } : v));
    expect(fol.misaligned).toEqual([{ kind: "not_keyframe", dts: 2000 * 90, pts: 2000 * 90, msn: 1, keyPts: 2000 * 90 }]);
    expectOutageAfter(fol, mark, rig);
  });

  it("a missing keyframe (no frame within 1 ms of the next keyPts) is reported when the input passes it (missing_keyframe)", () => {
    // from frame 30 on the follower's timestamps are 13 ms late: its frames are at 1973 and 2013 around keyPts 2000
    const { rig, fol, mark } = runWith((v, f) => (f.index >= 30 ? { ...v, dts: v.dts + 13 * TICKS_PER_MS } : v));
    expect(fol.misaligned).toEqual([{ kind: "missing_keyframe", dts: 2013 * 90, pts: 2013 * 90, msn: 1, keyPts: 2000 * 90 }]);
    expectOutageAfter(fol, mark, rig);
  });

  it("a keyframe within 1 ms of keyPts matches (tolerance)", () => {
    const { fol } = runWith((v, f) => (f.index >= 50 ? { ...v, dts: v.dts + 90 } : v)); // exactly +1 ms
    expect(fol.misaligned).toEqual([]);
    expect(segments(fol.rec).map((s) => s.msn)).toEqual([0, 1, 2, 3]);
  });

  it("a decreasing DTS is reported (decreasing_dts)", () => {
    const { rig, fol, mark } = runWith((v, f) => (f.index === 20 ? { ...v, dts: 720 * 90 } : v));
    expect(fol.misaligned).toEqual([{ kind: "decreasing_dts", dts: 720 * 90, pts: 720 * 90 }]);
    expectOutageAfter(fol, mark, rig);
  });
});

describe("V6 follower: transcoded audio (D9) and audio outage (D13)", () => {
  /** The AAC output trails the video by 120 ms (a transcoder): sample for frame time t arrives at wall t + 120. */
  function transcodedRig(count: number, o: { audioDownFrom?: number; audioUpFrom?: number } = {}) {
    const rig = new Rig({ configs, mode: "transcoded", canStart: (r) => r.audio.configured });
    const fol = rig.addFollower(300);
    const frames = makeFrames({ count });
    rig.at(400, () => {
      rig.audio.configured = true;
    });
    for (const f of frames) {
      const wall = f.wall + 120;
      if (o.audioDownFrom !== undefined && wall >= o.audioDownFrom && wall < (o.audioUpFrom ?? Infinity)) continue;
      rig.at(wall, () => rig.audio.push(audioAt(f.t)));
    }
    rig.feedPrimary(frames, { audio: false });
    rig.feed(fol, frames);
    return { rig, fol, frames };
  }

  it("no segment starts before the AAC configuration exists", () => {
    const { rig, fol } = transcodedRig(200);
    rig.run();
    rig.close();
    const starts = rig.commands.filter((c) => c.type === "start");
    // the keyframe at 0 came before the configuration (wall 400): the first segment starts at the keyframe at 1000
    expect(starts[0]).toMatchObject({ msn: 0, keyPts: 1000 * 90 });
    expect(rig.commands[0]!.type).toBe("start");
    expect(segments(rig.primary.rec)[0]!.startPts).toBe(1000 * 90);
    expectAligned(rig.primary.rec, fol.rec);
  });

  it("every follower, the primary included, releases a video frame only when the AAC output covers its PTS", () => {
    const { rig, fol } = transcodedRig(200);
    rig.run();
    rig.close();
    for (const n of [rig.primary, fol]) {
      const ps = parts(n.rec);
      expect(ps.length).toBeGreaterThan(8);
      ps.forEach((x, i) => {
        const dts = partVideoDts(x);
        const end = dts[dts.length - 1]! + FRAME_MS * TICKS_PER_MS;
        // a part is closed when the frame after it is released: the audio covered that frame, hence also the part
        expect(n.rec.partSnaps[i], `part ${x.msn}.${x.index}`).toBeGreaterThanOrEqual(end);
      });
    }
    // the follower, whose input is later than the audio, produces the primary's parts
    expect(parts(fol.rec).map((x) => [x.msn, x.index, x.durationSec])).toEqual(parts(rig.primary.rec).map((x) => [x.msn, x.index, x.durationSec]));
  });

  it("an audio outage puts every rendition, the primary included, into outage: gap parts <= PART-TARGET, no hint; recovery at a later start", () => {
    // audio down from wall 3300 (segment 1 [3000,5000)), back at wall 5400; the next start is 7000
    const { rig, fol } = transcodedRig(300, { audioDownFrom: 3300, audioUpFrom: 5400 });
    const marks = new Map<Node, number>();
    rig.at(3300, () => {
      for (const n of [rig.primary, fol]) marks.set(n, n.rec.events.length);
      rig.audio.setOutage(true);
    });
    rig.at(5400, () => rig.audio.setOutage(false));
    rig.run();
    rig.close();
    const p = segments(rig.primary.rec);
    expect(p.map((s) => s.msn)).toEqual([0, 1, 2, 3, 4, 5]);
    for (const n of [rig.primary, fol]) {
      const s = segments(n.rec);
      expect(s.map((x) => x.msn), "same segments as the scheduler's").toEqual([0, 1, 2, 3, 4, 5]);
      expect(s.map((x) => x.gap)).toEqual([false, true, true, false, false, false]);
      // segment 1: the primary had released its start (media, then gaps); the follower, 300 ms behind, had not (gaps only); segment 2: gaps only
      expect(s[1]!.parts.some((x) => !x.gap)).toBe(n === rig.primary);
      expect(s[2]!.parts.every((x) => x.gap)).toBe(true);
      for (const g of parts(n.rec).filter((x) => x.gap)) {
        expect(g.bytes.length).toBe(0);
        expect(g.durationSec * 90000).toBeLessThanOrEqual(PART);
      }
      const resume = n.rec.events.findIndex((e) => e.e === "segmentStart" && e.msn === 3);
      expect(hintsAfter({ ...n.rec, events: n.rec.events.slice(0, resume) }, marks.get(n)!)).toEqual([]);
      expect(s[3]!.startPts).toBe(7000 * 90);
      expect(s[3]!.parts[0]!.independent).toBe(true);
      expect(s[1]!.durationSec).toBeCloseTo(p[1]!.durationSec!, 9);
      expect(s[2]!.durationSec).toBeCloseTo(p[2]!.durationSec!, 9);
      expect(n.misaligned).toEqual([]);
    }
    expect(sum(segments(rig.primary.rec)[1]!.parts.map((x) => x.durationSec))).toBeCloseTo(2, 9);
  });
});

describe("V6 follower: follower-requested discontinuity (D17, scheduler side)", () => {
  it("marks the next not-yet-emitted start for every follower and counts it in discBefore", () => {
    const rig = new Rig({ configs });
    const fol = rig.addFollower(300);
    const frames = makeFrames({ count: 240 }); // starts at 0, 2000, 4000, 6000, 8000
    rig.at(2700, () => rig.scheduler.requestDiscontinuity()); // start 2 (4000) not yet emitted
    // wall 4100: start 2 is emitted but the follower (300 ms behind) has not reached its keyframe yet: the request is for start 3
    rig.at(4100, () => rig.scheduler.requestDiscontinuity());
    rig.feedPrimary(frames);
    rig.feed(fol, frames);
    rig.run();
    rig.close();
    const starts = rig.commands.flatMap((c) => (c.type === "start" ? [c] : []));
    expect(starts.map((c) => [c.msn, c.discontinuity, c.discBefore])).toEqual([[0, false, 0], [1, false, 0], [2, true, 0], [3, true, 1], [4, false, 2]]);
    const p = segments(rig.primary.rec);
    const f = segments(fol.rec);
    expect(p.map((s) => [s.msn, s.discontinuity])).toEqual([[0, false], [1, false], [2, true], [3, true], [4, false]]);
    expect(f.map((s) => [s.msn, s.discontinuity, s.discBefore])).toEqual([[0, false, 0], [1, false, 0], [2, true, 0], [3, true, 1], [4, false, 2]]);
    expectAligned(rig.primary.rec, fol.rec);
    expect(rig.primary.rec.of("init")).toHaveLength(1); // no config change: same init, no restart
    expect(fol.misaligned).toEqual([]);
  });

  it("a rendition whose configuration changed gets a new init version at the discontinuity start only", () => {
    const rig = new Rig({ configs });
    const fol = rig.addFollower(300);
    const frames = makeFrames({ count: 240 });
    // the follower's configuration changed (a restarted session): it is marked, the scheduler's next start becomes a discontinuity
    rig.at(2700, () => {
      fol.r.setConfigs({ ...configs.video, raw: Buffer.from(configs.video.raw) }, configs.aac); // published: marks the change
      rig.scheduler.requestDiscontinuity();
    });
    rig.feedPrimary(frames);
    rig.feed(fol, frames);
    rig.run();
    rig.close();
    const ss = segments(fol.rec);
    expect(ss.map((s) => [s.msn, s.discontinuity])).toEqual([[0, false], [1, false], [2, true], [3, false], [4, false]]);
    expect(fol.rec.of("segmentStart").map((s) => s.initVersion)).toEqual([0, 0, 1, 1, 1]);
    expect(fol.rec.of("init").map((i) => i.version)).toEqual([0, 1]);
    expect(rig.primary.rec.of("init")).toHaveLength(1);
  });
});

describe("V6 follower: audio queue (D9)", () => {
  it("source audio: a delayed follower releases audio copies only up to its released video DTS, all of it at the end of its input", () => {
    const rig = new Rig({ configs });
    const fol = rig.addFollower(300);
    const frames = makeFrames({ count: 60 });
    rig.feedPrimary(frames);
    rig.feed(fol, frames.slice(0, 30)); // the follower's input ends at 1160 ms; audio (one sample per 40 ms) reached 2360 ms
    rig.run();
    const audioCount = (r: Rec): number => parts(r).reduce((n, p) => n + countAudio(p.bytes), 0);
    // the sample at 0 ms precedes the segment start (as for the primary); frames 0..28 released audio up to 1120 ms
    expect(audioCount(fol.rec)).toBeLessThanOrEqual(28);
    fol.r.endInput();
    expect(audioCount(fol.rec)).toBe(29); // audio at 40..1160 ms; the later samples were not released
    expect(segments(fol.rec)).toHaveLength(1);
    // the primary received every sample directly
    rig.close();
    expect(audioCount(rig.primary.rec)).toBe(59);
  });
});

function countAudio(bytes: Buffer): number {
  return bytes.length === 0 ? 0 : parseMoof(bytes).filter((t) => t.trackId === 2).reduce((n, t) => n + t.samples.length, 0);
}
