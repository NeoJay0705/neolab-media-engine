import { describe, expect, it } from "vitest";
import { parseAudioSpecificConfig } from "../src/media/aac.js";
import { segments, type Rec } from "./helpers/renditions.js";
import { ASC_44K, ASC_48K, PipeRig } from "./helpers/transcoded-audio-rig.js";

/**
 * P9c review fix 1 (D9, D17, D18, R5.15): the AAC configuration of transcoded audio, with the real pipeline and the real
 * transcoder on fake sessions (an Opus source, 25 fps, a keyframe every second, segments of 2 s). Session 0 reports 48 kHz AAC;
 * `aac` decides the later sessions.
 */

const esds = (asc: Buffer): Buffer => Buffer.concat([Buffer.from([0x05, asc.length]), asc]);
/** The init versions whose bytes carry `asc` (the esds DecoderSpecificInfo). */
const initsWith = (r: Rec, asc: Buffer): number[] => r.of("init").filter((i) => i.bytes.includes(esds(asc))).map((i) => i.version);
const outputs = (t: PipeRig): Rec[] => [t.primary, ...t.renditions.map((r) => r.rec)];
const disc = (r: Rec): number[] => segments(r).filter((s) => s.discontinuity).map((s) => s.msn);
const gaps = (r: Rec): number[] => segments(r).filter((s) => s.gap).map((s) => s.msn);
const names = (r: Rec): number[] => segments(r).map((s) => s.msn);
const newAsc = (session: number) => parseAudioSpecificConfig(session === 0 ? ASC_48K : ASC_44K);

describe("1a: a restarted session's changed AAC configuration (D17 for the AAC output)", () => {
  it("audio outage on every rendition, the primary included, until the requested discontinuity; there every rendition has a discontinuity and the primary a new init version with the new ASC", () => {
    const t = new PipeRig({ aac: newAsc });
    t.feedTo(2500);
    expect(t.sessions).toHaveLength(1);
    t.last.fail();
    t.feedTo(10500);
    expect(t.sessions).toHaveLength(2);
    expect(t.last.closed).toBe(false); // the session kept running: no restart loop
    expect(t.counters).toEqual({ failures: 1, restarts: 1 });
    expect(t.logs.some((l) => l.level === "warn" && String(l.msg).startsWith("transcoder AAC configuration changed after a restart"))).toBe(true);
    expect(t.fails).toEqual([]);
    expect(t.renditions).toHaveLength(2);
    for (const r of outputs(t)) {
      const segs = segments(r);
      // msn 0 (1000..3000, the failure at 2500), 1 (outage), 2 (the restart at 5000: its AAC configuration differs): gaps; 3 (7000): the requested discontinuity
      expect(names(r).slice(0, 5)).toEqual([0, 1, 2, 3, 4]);
      expect(gaps(r)).toEqual([0, 1, 2]);
      expect(disc(r)).toEqual([3]);
      expect(segs.find((s) => s.msn === 3)!.gap).toBe(false);
      expect(segs.find((s) => s.msn === 3)!.parts[0]!.independent).toBe(true);
      expect(r.of("init").map((i) => i.version)).toEqual([0, 1]);
      expect(initsWith(r, ASC_48K)).toEqual([0]);
      expect(initsWith(r, ASC_44K)).toEqual([1]);
      expect(segs.find((s) => s.msn === 4)!.discBefore).toBe(r === t.primary ? undefined : 1);
    }
    // the same segment timing everywhere
    const prim = segments(t.primary);
    for (const r of t.renditions) expect(segments(r.rec).find((s) => s.msn === 3)!.startPts).toBe(prim.find((s) => s.msn === 3)!.startPts);
    // the discontinuity segment starts with the new configuration, and no frame of the new AAC under the old init: every part after it is media
    expect(segments(t.primary).filter((s) => s.msn >= 3).every((s) => !s.gap)).toBe(true);
  });

  it("the same AAC configuration after the restart: no discontinuity, no new init version, recovery at the first start", () => {
    const t = new PipeRig();
    t.feedTo(2500);
    t.last.fail();
    t.feedTo(10500);
    expect(t.sessions).toHaveLength(2);
    for (const r of outputs(t)) {
      expect(disc(r)).toEqual([]);
      expect(r.of("init").map((i) => i.version)).toEqual([0]);
      expect(gaps(r)).toEqual([0, 1]); // 0: the failure, 1: the delay; recovery at msn 2 (5000)
      expect(segments(r).find((s) => s.msn === 2)!.gap).toBe(false);
    }
  });
});

describe("1b / 1c: a source audio configuration change with transcoded audio", () => {
  /** Opus stereo -> mono at the keyframe at 5000: the new session reports 44.1 kHz AAC. */
  function change(): PipeRig {
    const t = new PipeRig({ aac: newAsc });
    t.feedTo(5000);
    t.changeAudio(1);
    t.feedTo(9500);
    return t;
  }

  it("1b: exactly one discontinuity on every rendition (the session of the discontinuity start does not ask for another at the next msn); no gaps", () => {
    const t = change();
    expect(t.sessions).toHaveLength(2);
    expect(t.sessions[0]!.ended).toBe(true);
    expect(t.counters).toEqual({ failures: 0, restarts: 0 });
    for (const r of outputs(t)) {
      expect(disc(r)).toHaveLength(1);
      expect(gaps(r)).toEqual([]);
      expect(segments(r).length).toBeGreaterThanOrEqual(4);
    }
    // the same msn everywhere
    expect(new Set(outputs(t).map((r) => disc(r)[0])).size).toBe(1);
    expect(t.logs.some((l) => String(l.msg).startsWith("transcoder AAC configuration changed"))).toBe(false);
  });

  it("1b: a session that starts at a scheduler start which is a discontinuity already (a source video change) asks for no further one, even when its AAC configuration differs", () => {
    const t = new PipeRig({ aac: newAsc });
    t.feedTo(5000);
    t.changeVideo("960x540");
    t.feedTo(10500);
    expect(t.sessions).toHaveLength(2);
    expect(t.sessions[1]!.opts.tracks[0]).toMatchObject({ kind: "video", width: 960, height: 540 });
    for (const r of outputs(t)) expect(disc(r), "one discontinuity").toHaveLength(1);
    expect(t.logs.some((l) => String(l.msg).startsWith("transcoder AAC configuration changed"))).toBe(false);
  });

  it("1c: the segment that starts at the discontinuity has an init with the NEW ASC on the primary and on every follower (the primary releases no keyframe before the new session's configuration)", () => {
    const t = change();
    for (const r of outputs(t)) {
      const d = segments(r).find((s) => s.discontinuity)!;
      expect(d).toBeDefined();
      const init = r.events.find((e) => e.e === "segmentStart" && e.msn === d.msn);
      expect(init).toBeDefined();
      expect(r.of("init").map((i) => i.version)).toEqual([0, 1]);
      expect(initsWith(r, ASC_48K)).toEqual([0]);
      expect(initsWith(r, ASC_44K)).toEqual([1]);
      expect(r.of("segmentStart").find((e) => e.msn === d.msn)!.initVersion).toBe(1);
      expect(r.of("segmentStart").filter((e) => e.msn < d.msn).every((e) => e.initVersion === 0)).toBe(true);
    }
  });
});
