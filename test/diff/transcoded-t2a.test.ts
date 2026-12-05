/**
 * Self-check of rule T2a (transcoded.ts) with synthetic structure inputs; no engine, no FFmpeg, no network.
 * Run: `npx vitest run test/diff/transcoded-t2a.test.ts`. `npm run test:diff` does not collect it (its include is
 * test/diff/*.suite.ts); `npm test` does (it is a plain *.test.ts), which is harmless: it needs nothing.
 *
 * The inputs are Normalized media maps with real (minimal) fMP4 bytes, run through reconcile() and compare() exactly as the suite does.
 */
import { describe, expect, it } from "vitest";
import { compare } from "./compare.js";
import type { Normalized } from "./normalize.js";
import { reconcile, type TranscodedOptions } from "./transcoded.js";

const box = (type: string, ...payload: Buffer[]): Buffer => {
  const body = Buffer.concat(payload);
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + body.length, 0);
  h.write(type, 4, "latin1");
  return Buffer.concat([h, body]);
};
const u32 = (...v: number[]): Buffer => {
  const b = Buffer.alloc(4 * v.length);
  v.forEach((x, i) => b.writeUInt32BE(x, 4 * i));
  return b;
};
const u64 = (v: number): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(v));
  return b;
};

const trak = (id: number, handler: string): Buffer =>
  box("trak", box("tkhd", u32(0, 0, 0, id), Buffer.alloc(68)), box("mdia", box("hdlr", u32(0, 0), Buffer.from(handler, "latin1"), Buffer.alloc(13))));
const init = (): Buffer => Buffer.concat([box("ftyp", Buffer.from("isom")), box("moov", trak(1, "vide"), trak(2, "soun"))]);

interface S {
  dts: number;
  dur: number;
  key?: boolean;
  cts?: number;
  size?: number;
}
interface T {
  id: number;
  samples: S[];
}
/** One moof + mdat; track 1 is video (with cts), track 2 audio. */
const frag = (seq: number, tracks: T[]): Buffer => {
  let total = 0;
  const trafs = tracks.map((t) => {
    const withCts = t.id === 1;
    const flags = 0x100 | 0x200 | 0x400 | (withCts ? 0x800 : 0);
    const entries = t.samples.map((s) => {
      const size = s.size ?? 100;
      total += size;
      return Buffer.concat([u32(s.dur, size, s.key === false ? 0x10000 : 0), ...(withCts ? [u32(s.cts ?? 0)] : [])]);
    });
    return box(
      "traf",
      box("tfhd", u32(0x020000, t.id)),
      box("tfdt", u32(0x01000000), u64(t.samples[0]!.dts)),
      box("trun", u32(0x01000000 | flags, t.samples.length, 0), ...entries),
    );
  });
  return Buffer.concat([box("moof", box("mfhd", u32(0, seq)), ...trafs), box("mdat", Buffer.alloc(total))]);
};

const V = (dts: number, extra: Partial<S> = {}): S => ({ dts, dur: 3000, key: dts === 0, cts: 0, ...extra });
const A = (dts: number, extra: Partial<S> = {}): S => ({ dts, dur: 1920, ...extra });

/** Rendition `r` of connection C1: part 7.0 / 7.1 and segment 7 (= both parts), built from the given samples. */
interface Layout {
  video0: S[];
  video1: S[];
  audio0: S[];
  audio1: S[];
}
const BASE: Layout = {
  video0: [V(0), V(3000)],
  video1: [V(6000), V(9000)],
  audio0: [A(0), A(1920), A(3840)],
  audio1: [A(5760), A(7680)],
};
const side = (l: Layout, r = "1", segmentToo = true): Normalized => {
  const media: Normalized["media"] = {};
  const put = (k: string, bytes: Buffer): void => void (media[`C1/r${r}/${k}`] = { status: 200, bytes });
  put("init/1", init());
  put("part/7.0", frag(1, [{ id: 1, samples: l.video0 }, { id: 2, samples: l.audio0 }]));
  put("part/7.1", frag(2, [{ id: 1, samples: l.video1 }, { id: 2, samples: l.audio1 }]));
  if (segmentToo) put("segment/7", Buffer.concat([frag(1, [{ id: 1, samples: [...l.video0, ...l.video1] }, { id: 2, samples: [...l.audio0, ...l.audio1] }])]));
  return { metadata: {}, media, playlists: {}, events: {}, connections: null, logs: {}, counts: {} };
};
const diff = (a: Layout, b: Layout, o: TranscodedOptions = {}, r = "1"): { diffs: Partial<Record<string, unknown>>; report: ReturnType<typeof reconcile>["report"] } => {
  const x = reconcile(side(a, r), side(b, r), o);
  return { diffs: compare(x.a, x.b, { kinds: ["media"] }), report: x.report };
};

describe("T2a: audio of structure-compared renditions as one sequence", () => {
  it("baseline: identical inputs are equal", () => {
    expect(diff(BASE, BASE).diffs).toEqual({});
  });

  it("(a) a boundary audio sample moved to the adjacent part on one side -> equal", () => {
    const moved: Layout = { ...BASE, audio0: BASE.audio0.slice(0, 2), audio1: [BASE.audio0[2]!, ...BASE.audio1] };
    const { diffs, report } = diff(BASE, moved);
    expect(diffs).toEqual({});
    const s = report["C1/r1"]!.audioSequence!;
    expect(s.parts).toMatchObject({ samplesA: 5, samplesB: 5, movedFromAToB: 1, objectsWithDifferentAudio: 2 });
    expect(s.segments).toMatchObject({ samplesA: 5, samplesB: 5, movedFromAToB: 0, objectsWithDifferentAudio: 0 });
    console.log("(a) report", JSON.stringify(s));
  });

  it("(b) an audio sample dropped -> different", () => {
    const dropped: Layout = { ...BASE, audio1: BASE.audio1.slice(1) };
    expect(Object.keys(diff(BASE, dropped).diffs)).toEqual(["media"]);
    const droppedAtCut: Layout = { ...BASE, audio0: BASE.audio0.slice(0, 2) }; // the boundary sample lost, not moved
    expect(Object.keys(diff(BASE, droppedAtCut).diffs)).toEqual(["media"]);
  });

  it("(b) an audio sample's DTS or duration changed -> different", () => {
    const dts: Layout = { ...BASE, audio1: [A(5761), BASE.audio1[1]!] };
    expect(Object.keys(diff(BASE, dts).diffs)).toEqual(["media"]);
    const dur: Layout = { ...BASE, audio1: [BASE.audio1[0]!, A(7680, { dur: 1921 })] };
    expect(Object.keys(diff(BASE, dur).diffs)).toEqual(["media"]);
  });

  it("(c) a video sample changed per object -> different", () => {
    const dur: Layout = { ...BASE, video1: [V(6000), V(9000, { dur: 3001 })] };
    expect(Object.keys(diff(BASE, dur).diffs)).toEqual(["media"]);
    const key: Layout = { ...BASE, video1: [V(6000, { key: true }), V(9000)] };
    expect(Object.keys(diff(BASE, key).diffs)).toEqual(["media"]);
    const movedVideo: Layout = { ...BASE, video0: BASE.video0.slice(0, 1), video1: [BASE.video0[1]!, ...BASE.video1] };
    expect(Object.keys(diff(BASE, movedVideo).diffs)).toEqual(["media"]);
  });

  it("T2a applies to the source rendition only with transcoded audio (T5); T1 stays byte for byte", () => {
    const moved: Layout = { ...BASE, audio0: BASE.audio0.slice(0, 2), audio1: [BASE.audio0[2]!, ...BASE.audio1] };
    expect(Object.keys(diff(BASE, moved, {}, "0").diffs)).toEqual(["media"]); // T1: byte-identical objects required
    expect(diff(BASE, moved, { audioTranscoded: true }, "0").diffs).toEqual({}); // T5: structure, T2a
    expect(diff(BASE, moved, {}, "0").report["C1/r0"]!.audioSequence).toBeUndefined();
  });
});
