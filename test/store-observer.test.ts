import { afterEach, describe, expect, it, vi } from "vitest";
import { HlsStore, type StoreChange, type StoreObserver } from "../src/hls/store.js";
import { createLogger } from "../src/log/index.js";
import { CID, Producer, SID } from "./helpers/hls.js";
import { HLS } from "./helpers/media.js";

// 1 s target duration: the window keeps >= 3 s, so a 4th complete 1 s segment evicts the first.
const CFG = { ...HLS, maxSegmentDurationSec: 1, retentionMs: 50 };

type Call = { cid: string; sid: string; ver: number; change: StoreChange };

function setup() {
  const calls: Call[] = [];
  const removed: { cid: string; sid: string }[] = [];
  const order: string[] = []; // "change" / "removed" interleaving
  const lines: string[] = [];
  const store = new HlsStore({ hls: CFG, logger: createLogger((l) => lines.push(l)) });
  const observer: StoreObserver = {
    change: (cid, sid, ver, change) => {
      calls.push({ cid, sid, ver, change });
      order.push(change.type);
    },
    removed: (cid, sid) => {
      removed.push({ cid, sid });
      order.push("removed");
    },
  };
  store.setObserver(observer);
  const p = new Producer(store.output(CID, SID));
  return { store, calls, removed, order, lines, p };
}

const types = (calls: Call[]): string[] => calls.map((c) => c.change.type);
const contiguous = (calls: Call[]): boolean => calls.every((c, i) => c.ver === i + 1);

/** init 0, segments 0 and 1 (2 parts each, 1 s), segment 1 complete, segment 2 not started. */
function twoSegments(p: Producer): void {
  p.init(0);
  p.segmentStart(0);
  p.complete(0, 2, { last: true });
  p.segmentStart(1);
  p.hint(1, 0);
  p.complete(1, 2, { last: true });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("V8: store observer", () => {
  it("setObserver is allowed once", () => {
    const { store } = setup();
    expect(() => store.setObserver({ change: () => {}, removed: () => {} })).toThrow(/already set/);
  });

  it("call sequence and ver (+1 per change, contiguous) for a basic stream", () => {
    const { calls, p } = setup();
    p.init(0);
    expect(calls).toEqual([]); // held back until the connection is visible
    p.segmentStart(0, { pdt: 5000 });
    p.part(0, 0);
    p.hint(0, 1);
    p.part(0, 1);
    p.segmentEnd(0, 1, 29.97);
    expect(types(calls)).toEqual(["init", "segmentStart", "part", "hint", "part", "segmentEnd"]);
    expect(contiguous(calls)).toBe(true);
    expect(calls.every((c) => c.cid === CID && c.sid === SID)).toBe(true);
    expect(calls[0]!.change).toEqual({ type: "init", rendition: "0", version: 0, info: { codecs: "avc1.64001f,mp4a.40.2", width: 640, height: 360, channels: 2, sampleRate: 48000 } });
    expect(calls[1]!.change).toEqual({ type: "segmentStart", rendition: "0", msn: 0, initVersion: 0, discontinuity: false, programDateTime: 5000 });
    expect(calls[2]!.change).toEqual({ type: "part", rendition: "0", msn: 0, index: 0, durationSec: 0.5, independent: true, bytes: 8 });
    expect(calls[3]!.change).toEqual({ type: "hint", rendition: "0", msn: 0, index: 1 });
    expect(calls[4]!.change).toMatchObject({ type: "part", index: 1, independent: false });
    // 2 parts x 8 bytes in 1 s
    expect(calls[5]!.change).toEqual({ type: "segmentEnd", rendition: "0", msn: 0, durationSec: 1, bitrate: 128, frameRate: 29.97, mediaSequence: 0, discontinuitySequence: 0 });
  });

  it("bitrate is 0 for a zero-duration segment; a part for an unknown segment is not a change", () => {
    const { calls, p } = setup();
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0, { durationSec: 0 });
    p.part(9, 0); // not in the window
    p.segmentEnd(0, 0);
    p.segmentEnd(9, 1); // not in the window
    expect(types(calls)).toEqual(["init", "segmentStart", "part", "segmentEnd"]);
    expect(contiguous(calls)).toBe(true);
    expect(calls[3]!.change).toMatchObject({ type: "segmentEnd", durationSec: 0, bitrate: 0 });
  });

  it("eviction: segmentEnd carries the window after the eviction; a codec change gives init + discontinuity segmentStart", () => {
    const { store, calls, p } = setup();
    twoSegments(p);
    // codec change before segment 2: new init, discontinuity segment on the new init version
    p.init(1);
    p.segmentStart(2, { initVersion: 1, discontinuity: true });
    p.hint(2, 0);
    p.complete(2, 2, { next: { initVersion: 1 } });
    p.complete(3, 2, { next: { initVersion: 1 } });
    p.complete(4, 2, { next: { initVersion: 1 } });
    p.complete(5, 2, { last: true, next: { initVersion: 1 } });
    expect(contiguous(calls)).toBe(true);

    const ends = calls.filter((c) => c.change.type === "segmentEnd").map((c) => c.change);
    expect(ends.map((e) => (e as { msn: number }).msn)).toEqual([0, 1, 2, 3, 4, 5]);
    // 3 complete 1 s segments are kept: nothing evicted at msn 0..2, msn 0 at 3, msn 1 at 4, msn 2 (discontinuity) at 5
    expect(ends.map((e) => (e as { mediaSequence: number }).mediaSequence)).toEqual([0, 0, 0, 1, 2, 3]);
    expect(ends.map((e) => (e as { discontinuitySequence: number }).discontinuitySequence)).toEqual([0, 0, 0, 0, 0, 1]);

    const i1 = calls.findIndex((c) => c.change.type === "init" && c.change.version === 1);
    expect(calls[i1]!.change).toMatchObject({ info: { codecs: "avc1.64001f,mp4a.40.2", width: 641, height: 360 } });
    expect(calls[i1 + 1]!.change).toEqual({ type: "segmentStart", rendition: "0", msn: 2, initVersion: 1, discontinuity: true, programDateTime: Date.UTC(2026, 0, 1, 0, 0, 4) });

    // the final state agrees with the last reported window
    expect(store.get(CID)!.primary.view()).toMatchObject({ mediaSequence: 3, discontinuitySequence: 1 });
  });

  it("end() reports segmentEnd for the open segment, then ended; hint is cleared", () => {
    const { store, calls, p } = setup();
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    p.hint(0, 1);
    p.part(0, 1);
    p.hint(0, 2);
    p.part(0, 2, { durationSec: 0.25 });
    const before = calls.length;
    p.out.end();
    p.out.end(); // idempotent
    const tail = calls.slice(before);
    expect(tail.map((c) => c.change)).toEqual([
      { type: "segmentEnd", rendition: "0", msn: 0, durationSec: 1.25, bitrate: Math.round((24 * 8) / 1.25), frameRate: 0, mediaSequence: 0, discontinuitySequence: 0 },
      { type: "ended" },
    ]);
    expect(contiguous(calls)).toBe(true);
    expect(store.snapshot(CID)).toMatchObject({ ended: true, ver: calls.length, renditions: [{ ended: true, view: { hint: null } }] });
  });

  it("end() with an already complete last segment reports only ended", () => {
    const { calls, p } = setup();
    twoSegments(p);
    const before = calls.length;
    p.out.end();
    expect(types(calls.slice(before))).toEqual(["ended"]);
  });

  it("removed(cid, streamId) after the retention time, without a ver change", () => {
    vi.useFakeTimers();
    const { store, calls, removed, order, p } = setup();
    twoSegments(p);
    p.out.end();
    expect(removed).toEqual([]);
    const last = calls.at(-1)!;
    vi.advanceTimersByTime(CFG.retentionMs - 1);
    expect(removed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(removed).toEqual([{ cid: CID, sid: SID }]);
    expect(order.at(-1)).toBe("removed");
    expect(calls.at(-1)).toBe(last);
    expect(store.snapshot(CID)).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it("a connection closed before its first segment produces no observer call at all", () => {
    vi.useFakeTimers();
    const { store, calls, removed, p } = setup();
    p.init(0); // init without a segment (held back)
    p.out.end();
    store.output("never-started", "s2").end(); // nothing at all
    const q = new Producer(store.output("c3", "s3"));
    q.init(0);
    q.out.end();
    vi.advanceTimersByTime(10 * CFG.retentionMs);
    expect(calls).toEqual([]);
    expect(removed).toEqual([]);
    expect(store.size).toBe(0);
  });

  it("an init held back before the first segmentStart is reported before it, with its own ver", () => {
    const { calls, p } = setup();
    p.init(0);
    p.segmentStart(0);
    expect(calls.map((c) => [c.ver, c.change.type])).toEqual([[1, "init"], [2, "segmentStart"]]);
  });

  it("store.close() calls no observer (live and ended connections)", () => {
    vi.useFakeTimers();
    const { store, calls, removed, p } = setup();
    twoSegments(p);
    const ended = new Producer(store.output("c2", "s2"));
    twoSegments(ended);
    ended.out.end();
    const n = calls.length;
    store.close();
    vi.advanceTimersByTime(10 * CFG.retentionMs);
    expect(calls).toHaveLength(n);
    expect(removed).toEqual([]);
  });

  it("observer exceptions are caught and logged; the store keeps working", () => {
    const lines: string[] = [];
    const s2 = new HlsStore({ hls: CFG, logger: createLogger((l) => lines.push(l)) });
    s2.setObserver({
      change: () => {
        throw new Error("boom");
      },
      removed: () => {
        throw new Error("boom-removed");
      },
    });
    const q = new Producer(s2.output(CID, SID));
    twoSegments(q);
    q.out.end();
    expect(s2.get(CID)!.primary.view().segments).toHaveLength(2);
    expect(lines.some((l) => l.includes("store observer failed") && l.includes("boom"))).toBe(true);
  });
});

describe("V8: store.snapshot", () => {
  it("is undefined for an unknown or not yet visible connection", () => {
    const { store, p } = setup();
    expect(store.snapshot(CID)).toBeUndefined();
    p.init(0);
    expect(store.snapshot(CID)).toBeUndefined();
    p.segmentStart(0);
    expect(store.snapshot(CID)).toBeDefined();
  });

  it("matches the view and the last reported ver (parts, bitrate, hint, inits)", () => {
    const { store, calls, p } = setup();
    twoSegments(p);
    p.init(1);
    p.segmentStart(2, { initVersion: 1, discontinuity: true });
    p.part(2, 0);
    p.hint(2, 1);
    const snap = store.snapshot(CID)!;
    expect(snap.ver).toBe(calls.at(-1)!.ver);
    expect(snap.streamId).toBe(SID);
    expect(snap.ended).toBe(false);
    expect(snap.renditions[0]!.inits).toEqual([
      { version: 0, info: { codecs: "avc1.64001f,mp4a.40.2", width: 640, height: 360, channels: 2, sampleRate: 48000 } },
      { version: 1, info: { codecs: "avc1.64001f,mp4a.40.2", width: 641, height: 360, channels: 2, sampleRate: 48000 } },
    ]);
    const view = store.get(CID)!.primary.view();
    expect(snap.renditions[0]!.view).toMatchObject({
      targetDuration: view.targetDuration,
      partTargetSec: view.partTargetSec,
      mediaSequence: view.mediaSequence,
      discontinuitySequence: view.discontinuitySequence,
      hint: { msn: 2, index: 1 },
    });
    expect(snap.renditions[0]!.view.segments.map((s) => s.msn)).toEqual(view.segments.map((s) => s.msn));
    expect(snap.renditions[0]!.view.segments).toEqual([
      {
        msn: 0, initVersion: 0, discontinuity: false, programDateTime: Date.UTC(2026, 0, 1), complete: true, durationSec: 1, bitrate: 128, frameRate: 0,
        parts: [{ index: 0, durationSec: 0.5, independent: true, bytes: 8 }, { index: 1, durationSec: 0.5, independent: false, bytes: 8 }],
      },
      {
        msn: 1, initVersion: 0, discontinuity: false, programDateTime: Date.UTC(2026, 0, 1, 0, 0, 2), complete: true, durationSec: 1, bitrate: 128, frameRate: 0,
        parts: [{ index: 0, durationSec: 0.5, independent: true, bytes: 8 }, { index: 1, durationSec: 0.5, independent: false, bytes: 8 }],
      },
      {
        msn: 2, initVersion: 1, discontinuity: true, programDateTime: Date.UTC(2026, 0, 1, 0, 0, 4), complete: false, durationSec: 0,
        parts: [{ index: 0, durationSec: 0.5, independent: true, bytes: 8 }],
      },
    ]);
    expect("bitrate" in snap.renditions[0]!.view.segments[2]!).toBe(false);
  });

  it("reflects the end: ended, no hint, all segments complete; a copy, not live state", () => {
    const { store, calls, p } = setup();
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    p.hint(0, 1);
    const early = store.snapshot(CID)!;
    p.out.end();
    expect(early.ended).toBe(false);
    expect(early.renditions[0]!.view.segments[0]!.complete).toBe(false);
    const snap = store.snapshot(CID)!;
    expect(snap).toMatchObject({ ended: true, ver: calls.at(-1)!.ver, renditions: [{ ended: true, view: { hint: null } }] });
    expect(snap.renditions[0]!.view.segments[0]).toMatchObject({ complete: true, durationSec: 0.5, bitrate: 128 });
  });
});
