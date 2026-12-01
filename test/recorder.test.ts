import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HlsStore } from "../src/hls/store.js";
import { Recorder, type RecorderOptions, type RecordingMessage } from "../src/recording/index.js";
import type { ObjectStore, PutOptions } from "../src/recording/storage/index.js";
import { CID, Producer, SID } from "./helpers/hls.js";
import { HLS } from "./helpers/media.js";

const CACHE = "public, max-age=31536000, immutable";

type Handler = (key: string, attempt: number, signal: AbortSignal | undefined) => Promise<void>;

/** Fake object store: `handler` decides the fate of every attempt; successful puts are recorded in `puts`. */
class FakeStore implements ObjectStore {
  puts: { key: string; body: Buffer; opts: PutOptions }[] = [];
  attempts: string[] = [];
  handler: Handler = async () => undefined;
  put(key: string, body: Buffer, opts: PutOptions): Promise<void> {
    this.attempts.push(key);
    const n = this.attempts.filter((k) => k === key).length;
    return this.handler(key, n, opts.signal).then(() => {
      this.puts.push({ key, body, opts });
    });
  }
  putKeys(): string[] {
    return this.puts.map((p) => p.key);
  }
  attemptsOf(re: RegExp): number {
    return this.attempts.filter((k) => re.test(k)).length;
  }
}

const failing = (re: RegExp): Handler => async (key) => {
  if (re.test(key)) throw new Error("boom");
};
/** Hangs until aborted (rejects then). */
const hangAbortable: Handler = (_k, _n, signal) => new Promise((_res, rej) => signal?.addEventListener("abort", () => rej(new Error("aborted"))));
/** Hangs forever, ignoring the signal. */
const hangForever: Handler = () => new Promise(() => undefined);

/** Handler whose attempts stay pending until released. */
function holder(): { handler: Handler; pending: { key: string; resolve: () => void; reject: () => void }[]; resolveAll: () => void } {
  const pending: { key: string; resolve: () => void; reject: () => void }[] = [];
  return {
    pending,
    handler: (key) => new Promise<void>((resolve, reject) => pending.push({ key, resolve, reject: () => reject(new Error("held failure")) })),
    resolveAll: () => {
      for (const p of pending.splice(0)) p.resolve();
    },
  };
}

const CFG = { ...HLS, maxSegmentDurationSec: 12, retentionMs: 600000 };
const flush = async (): Promise<void> => void (await vi.advanceTimersByTimeAsync(0));
const advance = async (ms: number): Promise<void> => void (await vi.advanceTimersByTimeAsync(ms));

function rig(o: { recording?: Partial<RecorderOptions["recording"]>; prefix?: string } = {}) {
  const store = new HlsStore({ hls: CFG });
  const os = new FakeStore();
  const msgs: RecordingMessage[] = [];
  const counters = { dropped: 0, failures: 0 };
  const rec = new Recorder({
    store,
    objectStore: os,
    prefix: o.prefix ?? "pre/",
    recording: { maxBufferBytes: 1 << 20, maxConcurrentUploads: 4, retryTimeoutMs: 60000, requestTimeoutMs: 15000, indexIntervalMs: 60000, ...o.recording },
    nodeId: "node-1",
    bootId: "boot-1",
    notify: (_c, _s, m) => msgs.push(m),
    onDropped: () => counters.dropped++,
    onUploadFailure: () => counters.failures++,
  });
  store.setObserver(rec);
  rec.track(CID, SID);
  const out = store.output(CID, SID);
  const p = new Producer(out);
  return { store, os, msgs, counters, rec, out, p };
}

type SegMsg = Extract<RecordingMessage, { type: "recording_segment" }>;
type InitMsg = Extract<RecordingMessage, { type: "recording_init" }>;
const segMsgs = (m: RecordingMessage[]): SegMsg[] => m.filter((x): x is SegMsg => x.type === "recording_segment");
const initMsgs = (m: RecordingMessage[]): InitMsg[] => m.filter((x): x is InitMsg => x.type === "recording_init");

interface IndexDoc {
  version: number;
  nodeId: string;
  bootId: string;
  connectionId: string;
  streamId: string;
  seq: number;
  complete: boolean;
  total?: number;
  inits: { rendition: string; version: number; key: string }[];
  segments: { rendition: string; msn: number; status: string; key?: string; initVersion: number; discontinuity: boolean; programDateTime: number; durationSec: number }[];
}
const indexDocs = (os: FakeStore): IndexDoc[] =>
  os.puts
    .filter((p) => /\/index-\d+\.json$/.test(p.key))
    .map((p) => JSON.parse(p.body.toString("utf8")) as IndexDoc)
    .sort((a, b) => a.seq - b.seq);

/** A segment of 2 x 8 byte parts, 1 s. Assumes `msn` was started; starts msn+1 unless `last`. */
const seg = (p: Producer, msn: number, last = false): void => p.complete(msn, 2, { last });

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("V2: recorder uploads and notifications", () => {
  it("puts every init and complete segment of every rendition once with the D3 key, the store's bytes, headers; gap -> gap entry", async () => {
    const { store, os, msgs, rec, out, p } = rig();
    p.init(0);
    p.segmentStart(0, { pdt: 1000 });
    const r1 = new Producer(out.addRendition({ role: "transcode", targetBitrate: 500_000 }));
    r1.init(0);
    r1.segmentStart(0, { pdt: 1000 });
    seg(p, 0);
    seg(r1, 0);
    // rendition 1, msn 1: a gap segment
    r1.out.part({ msn: 1, index: 0, durationSec: 1, independent: true, bytes: Buffer.alloc(0), gap: true });
    r1.out.segmentEnd({ msn: 1, durationSec: 1, frameRate: 0, gap: true });
    r1.segmentStart(2, { initVersion: 0, discontinuity: true, pdt: 7000 });
    seg(p, 1);
    seg(p, 2, true);
    seg(r1, 2, true);
    p.out.end();
    await flush();

    const mediaPuts = os.puts.filter((x) => !/index-/.test(x.key));
    expect(mediaPuts.map((x) => x.key).sort()).toEqual(
      [
        "pre/live/conn-1/init-0.mp4",
        "pre/live/conn-1/seg-0.m4s",
        "pre/live/conn-1/seg-1.m4s",
        "pre/live/conn-1/seg-2.m4s",
        "pre/live/conn-1/r1/init-0.mp4",
        "pre/live/conn-1/r1/seg-0.m4s",
        "pre/live/conn-1/r1/seg-2.m4s",
      ].sort(),
    );
    expect(new Set(os.putKeys()).size).toBe(os.puts.length); // each exactly once
    expect(os.attempts.length).toBe(os.puts.length);
    for (const [rend, dir] of [["0", ""], ["1", "r1/"]] as const) {
      const rs = store.getRendition(CID, rend)!;
      const init = os.puts.find((x) => x.key === `pre/live/conn-1/${dir}init-0.mp4`)!;
      expect(init.body.equals(rs.getInit(0)!)).toBe(true);
      expect(init.opts).toMatchObject({ contentType: "video/mp4", cacheControl: CACHE });
      for (const msn of rend === "0" ? [0, 1, 2] : [0, 2]) {
        const s = os.puts.find((x) => x.key === `pre/live/conn-1/${dir}seg-${msn}.m4s`)!;
        expect(s.body.equals(rs.getSegment(msn)!)).toBe(true);
        expect(s.opts).toMatchObject({ contentType: "video/iso.segment", cacheControl: CACHE });
      }
    }
    const idx = os.puts.filter((x) => /index-/.test(x.key));
    expect(idx).toHaveLength(1);
    expect(idx[0]!.opts).toMatchObject({ contentType: "application/json", cacheControl: CACHE });

    // notifications
    expect(msgs.map((m) => (m as { rseq: number }).rseq)).toEqual(msgs.map((_, i) => i + 1));
    expect(initMsgs(msgs).map((m) => [m.rendition, m.version, m.key]).sort()).toEqual([
      ["0", 0, "pre/live/conn-1/init-0.mp4"],
      ["1", 0, "pre/live/conn-1/r1/init-0.mp4"],
    ]);
    expect(initMsgs(msgs)[0]).toMatchObject({ type: "recording_init", connectionId: CID, streamId: SID });
    const segs = segMsgs(msgs);
    expect(segs).toHaveLength(6);
    const gap = segs.find((m) => m.status === "gap")!;
    expect(gap).toEqual({ type: "recording_segment", connectionId: CID, streamId: SID, rseq: gap.rseq, rendition: "1", msn: 1, status: "gap", initVersion: 0, discontinuity: false, programDateTime: Date.UTC(2026, 0, 1, 0, 0, 2), durationSec: 1 });
    expect("key" in gap).toBe(false);
    const r1s2 = segs.find((m) => m.rendition === "1" && m.msn === 2)!;
    expect(r1s2).toMatchObject({ status: "uploaded", key: "pre/live/conn-1/r1/seg-2.m4s", initVersion: 0, discontinuity: true, programDateTime: 7000, durationSec: 1 });
    const s00 = segs.find((m) => m.rendition === "0" && m.msn === 0)!;
    expect(s00).toMatchObject({ status: "uploaded", key: "pre/live/conn-1/seg-0.m4s", programDateTime: 1000, discontinuity: false });
    expect(segs.filter((m) => m.status === "uploaded")).toHaveLength(5);
    // an init is announced before the segments that use it
    for (const r of ["0", "1"]) {
      const i = msgs.findIndex((m) => m.type === "recording_init" && m.rendition === r);
      const j = msgs.findIndex((m) => m.type === "recording_segment" && m.rendition === r && m.status === "uploaded");
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(j);
    }
    expect(rec.bufferBytes()).toBe(0);
  });

  it("untracked connection and a tracked connection closed before any change: no puts, no notifications", async () => {
    const { store, os, msgs, rec, p } = rig();
    // untracked
    const other = new Producer(store.output("other", "s-other"));
    other.init(0);
    other.segmentStart(0);
    seg(other, 0, true);
    other.out.end();
    // tracked but never visible
    rec.track("never", "s-never");
    rec.closed("never");
    const never = new Producer(store.output("never", "s-never"));
    never.init(0);
    never.segmentStart(0);
    seg(never, 0, true);
    never.out.end();
    await flush();
    await advance(120000);
    expect(os.attempts).toEqual([]);
    expect(msgs).toEqual([]);
    expect(rec.bufferBytes()).toBe(0);
    // the tracked, visible connection is unaffected; closed() of a visible one does not forget it
    p.init(0);
    p.segmentStart(0);
    rec.closed(CID);
    seg(p, 0, true);
    p.out.end();
    await flush();
    expect(os.putKeys()).toContain("pre/live/conn-1/seg-0.m4s");
    await rec.close(1000);
  });

  it("an empty prefix gives keys without a prefix", async () => {
    const { os, p } = rig({ prefix: "" });
    p.init(0);
    p.segmentStart(0);
    seg(p, 0, true);
    await flush();
    expect(os.putKeys().sort()).toEqual(["live/conn-1/init-0.mp4", "live/conn-1/seg-0.m4s"]);
  });
});

describe("V3: recorder failures", () => {
  it("retry (1 s, 2 s) then success; one onUploadFailure per failed attempt", async () => {
    const { os, msgs, counters, rec, p } = rig();
    os.handler = async (key, n) => {
      if (/seg-0/.test(key) && n <= 2) throw new Error("503");
    };
    p.init(0);
    p.segmentStart(0);
    seg(p, 0, true);
    await flush();
    expect(os.attemptsOf(/seg-0/)).toBe(1);
    expect(counters.failures).toBe(1);
    await advance(999);
    expect(os.attemptsOf(/seg-0/)).toBe(1);
    await advance(1);
    expect(os.attemptsOf(/seg-0/)).toBe(2);
    expect(counters.failures).toBe(2);
    await advance(1999);
    expect(os.attemptsOf(/seg-0/)).toBe(2);
    expect(rec.bufferBytes()).toBeGreaterThan(0);
    await advance(1);
    expect(os.attemptsOf(/seg-0/)).toBe(3);
    expect(counters.failures).toBe(2);
    expect(segMsgs(msgs)).toMatchObject([{ status: "uploaded", key: "pre/live/conn-1/seg-0.m4s" }]);
    expect(counters.dropped).toBe(0);
    expect(rec.bufferBytes()).toBe(0);
  });

  it("a request that exceeds requestTimeoutMs is aborted and counts as a failed attempt", async () => {
    const { os, counters, p } = rig({ recording: { requestTimeoutMs: 1000 } });
    let aborted = false;
    os.handler = (key, n, signal) => {
      if (/seg-0/.test(key) && n === 1) {
        return new Promise((_res, rej) =>
          signal!.addEventListener("abort", () => {
            aborted = true;
            rej(new Error("aborted"));
          }),
        );
      }
      return Promise.resolve();
    };
    p.init(0);
    p.segmentStart(0);
    seg(p, 0, true);
    await advance(999);
    expect(counters.failures).toBe(0);
    await advance(1);
    expect(aborted).toBe(true);
    expect(counters.failures).toBe(1);
    await advance(1000); // backoff
    expect(os.putKeys()).toContain("pre/live/conn-1/seg-0.m4s");
  });

  it("retry timeout -> dropped + onDropped; bufferBytes back to 0", async () => {
    const { os, msgs, counters, rec, p } = rig({ recording: { retryTimeoutMs: 5000 } });
    os.handler = failing(/seg-0/);
    p.init(0);
    p.segmentStart(0);
    seg(p, 0, true);
    await advance(4999);
    expect(segMsgs(msgs)).toEqual([]);
    expect(os.attemptsOf(/seg-0/)).toBe(3); // t = 0, 1000, 3000
    await advance(1); // t = 5000: the last attempt
    expect(os.attemptsOf(/seg-0/)).toBe(4);
    expect(segMsgs(msgs)).toMatchObject([{ rendition: "0", msn: 0, status: "dropped" }]);
    expect("key" in segMsgs(msgs)[0]!).toBe(false);
    expect(counters).toEqual({ dropped: 1, failures: 4 });
    await advance(60000);
    expect(os.attemptsOf(/seg-0/)).toBe(4); // no more attempts
    expect(rec.bufferBytes()).toBe(0);
  });

  it("memory limit: an incoming segment is dropped at once while an init is still admitted; queued items are kept", async () => {
    const h = holder();
    const { os, msgs, counters, rec, p } = rig({ recording: { maxBufferBytes: 24, maxConcurrentUploads: 8 } });
    os.handler = h.handler;
    p.init(0); // 6 bytes
    p.segmentStart(0);
    seg(p, 0); // init pending: segment waits (16 bytes) -> 22
    expect(rec.bufferBytes()).toBe(22);
    seg(p, 1); // 22 + 16 > 24: dropped at once
    expect(segMsgs(msgs)).toMatchObject([{ msn: 1, status: "dropped" }]);
    expect(counters.dropped).toBe(1);
    expect(rec.bufferBytes()).toBe(22);
    // inits are always admitted, beyond the limit
    p.init(1);
    p.init(2);
    p.init(3);
    expect(rec.bufferBytes()).toBe(40);
    await flush();
    expect(os.attempts.sort()).toEqual(["pre/live/conn-1/init-0.mp4", "pre/live/conn-1/init-1.mp4", "pre/live/conn-1/init-2.mp4", "pre/live/conn-1/init-3.mp4"]);
    h.resolveAll();
    await flush();
    // the waiting segment 0 (kept) is now uploading
    expect(os.attempts).toContain("pre/live/conn-1/seg-0.m4s");
    h.resolveAll();
    await flush();
    expect(segMsgs(msgs).map((m) => [m.msn, m.status])).toEqual([[1, "dropped"], [0, "uploaded"]]);
    expect(rec.bufferBytes()).toBe(0);
    // the drop was not a store failure
    expect(counters.failures).toBe(0);
  });

  it("a dropped init drops its waiting segments and every later segment of that init at once; none is put", async () => {
    const { os, msgs, counters, rec, p } = rig({ recording: { retryTimeoutMs: 3000 } });
    os.handler = failing(/init-0/);
    p.init(0);
    p.segmentStart(0);
    seg(p, 0);
    seg(p, 1);
    await flush();
    expect(os.attemptsOf(/seg-/)).toBe(0); // waiting for the init
    expect(rec.bufferBytes()).toBeGreaterThan(0);
    expect(segMsgs(msgs)).toEqual([]);
    await advance(3000);
    expect(segMsgs(msgs).map((m) => [m.msn, m.status])).toEqual([[0, "dropped"], [1, "dropped"]]);
    expect(counters.dropped).toBe(2);
    expect(rec.bufferBytes()).toBe(0);
    seg(p, 2, true); // later segment of the dropped init: dropped at once (synchronously)
    expect(segMsgs(msgs).map((m) => [m.msn, m.status])).toEqual([[0, "dropped"], [1, "dropped"], [2, "dropped"]]);
    expect(counters.dropped).toBe(3);
    expect(os.attemptsOf(/seg-/)).toBe(0);
    expect(initMsgs(msgs)).toEqual([]); // a dropped init is not announced
    expect(msgs.map((m) => (m as { rseq: number }).rseq)).toEqual([1, 2, 3]);
    expect(counters.failures).toBe(os.attemptsOf(/init-0/)); // only the init failed
    expect(rec.bufferBytes()).toBe(0);
  });

  it("a segment waits outside the FIFO for a pending init and is queued when the init is uploaded", async () => {
    const h = holder();
    const { os, msgs, rec, p } = rig();
    os.handler = h.handler;
    p.init(0);
    p.segmentStart(0);
    seg(p, 0, true);
    await flush();
    expect(os.attempts).toEqual(["pre/live/conn-1/init-0.mp4"]);
    h.resolveAll();
    await flush();
    expect(os.attempts).toEqual(["pre/live/conn-1/init-0.mp4", "pre/live/conn-1/seg-0.m4s"]);
    h.resolveAll();
    await flush();
    expect(msgs.map((m) => m.type)).toEqual(["recording_init", "recording_segment"]);
    expect(rec.bufferBytes()).toBe(0);
  });

  it("at most maxConcurrentUploads in flight; an item backing off holds no slot", async () => {
    const h = holder();
    const { os, rec, p } = rig({ recording: { maxConcurrentUploads: 2 } });
    os.handler = h.handler;
    p.init(0);
    p.segmentStart(0);
    seg(p, 0);
    seg(p, 1);
    seg(p, 2, true);
    await flush();
    expect(os.attempts).toEqual(["pre/live/conn-1/init-0.mp4"]);
    h.pending[0]!.resolve();
    h.pending.shift();
    await flush();
    expect(os.attempts).toHaveLength(3); // init + seg-0 + seg-1 (2 in flight)
    expect(h.pending.map((x) => x.key)).toEqual(["pre/live/conn-1/seg-0.m4s", "pre/live/conn-1/seg-1.m4s"]);
    // seg-0 fails: it backs off and seg-2 takes its slot
    h.pending[0]!.reject();
    h.pending.shift();
    await flush();
    expect(os.attempts).toHaveLength(4);
    expect(os.attempts[3]).toBe("pre/live/conn-1/seg-2.m4s");
    expect(h.pending.map((x) => x.key)).toEqual(["pre/live/conn-1/seg-1.m4s", "pre/live/conn-1/seg-2.m4s"]);
    await advance(1000); // seg-0 retries, but both slots are taken
    expect(os.attempts).toHaveLength(4);
    h.resolveAll();
    await flush();
    expect(os.attemptsOf(/seg-0/)).toBe(2);
    h.resolveAll();
    await flush();
    expect(rec.bufferBytes()).toBe(0);
  });
});

describe("V4: index objects", () => {
  it("periodic delta index: entries settled since the previous written index, seq from 0; nothing when nothing is pending", async () => {
    const { os, rec, p } = rig({ recording: { indexIntervalMs: 1000 } });
    expect(indexDocs(os)).toEqual([]);
    await advance(3000); // no connection entries pending: no index
    p.init(0);
    p.segmentStart(0, { pdt: 500 });
    seg(p, 0);
    seg(p, 1);
    await advance(1000);
    let docs = indexDocs(os);
    expect(docs).toHaveLength(1);
    expect(os.putKeys()).toContain("pre/live/conn-1/index-0.json");
    expect(docs[0]).toEqual({
      version: 1,
      nodeId: "node-1",
      bootId: "boot-1",
      connectionId: CID,
      streamId: SID,
      seq: 0,
      complete: false,
      inits: [{ rendition: "0", version: 0, key: "pre/live/conn-1/init-0.mp4" }],
      segments: [
        { rendition: "0", msn: 0, status: "uploaded", key: "pre/live/conn-1/seg-0.m4s", initVersion: 0, discontinuity: false, programDateTime: 500, durationSec: 1 },
        { rendition: "0", msn: 1, status: "uploaded", key: "pre/live/conn-1/seg-1.m4s", initVersion: 0, discontinuity: false, programDateTime: Date.UTC(2026, 0, 1, 0, 0, 2), durationSec: 1 },
      ],
    });
    await advance(5000); // nothing new
    expect(indexDocs(os)).toHaveLength(1);
    seg(p, 2);
    await advance(1000);
    docs = indexDocs(os);
    expect(docs.map((d) => d.seq)).toEqual([0, 1]);
    expect(docs[1]!.inits).toEqual([]);
    expect(docs[1]!.segments.map((s) => s.msn)).toEqual([2]);
    expect(docs[1]!.complete).toBe(false);
    expect("total" in docs[1]!).toBe(false);
    await rec.close(1000);
  });

  it("no second index write while one is in flight", async () => {
    const { os, p, rec } = rig({ recording: { indexIntervalMs: 1000, requestTimeoutMs: 600000, retryTimeoutMs: 600000 } });
    const h = holder();
    os.handler = (key, n, s) => (/index-/.test(key) ? h.handler(key, n, s) : Promise.resolve());
    p.init(0);
    p.segmentStart(0);
    seg(p, 0);
    await advance(1000);
    expect(os.attemptsOf(/index-/)).toBe(1);
    seg(p, 1);
    await advance(5000);
    expect(os.attemptsOf(/index-/)).toBe(1);
    h.resolveAll();
    await flush();
    await advance(1000);
    expect(os.attemptsOf(/index-/)).toBe(2);
    h.resolveAll();
    await flush();
    const docs = indexDocs(os);
    expect(docs.map((d) => [d.seq, d.segments.map((s) => s.msn)])).toEqual([[0, [0]], [1, [1]]]);
    const closing = rec.close(1000); // the final index is held: abandoned at the deadline
    await advance(1000);
    await closing;
  });

  it("the final complete index (total) is written after an in-flight periodic index settles", async () => {
    const { os, p, rec, out } = rig({ recording: { indexIntervalMs: 1000, requestTimeoutMs: 600000, retryTimeoutMs: 600000 } });
    const h = holder();
    os.handler = (key, n, s) => (/index-/.test(key) ? h.handler(key, n, s) : Promise.resolve());
    p.init(0);
    p.segmentStart(0);
    seg(p, 0);
    const r1 = new Producer(out.addRendition({ role: "transcode" }));
    r1.init(0);
    r1.segmentStart(0);
    r1.out.part({ msn: 0, index: 0, durationSec: 1, independent: true, bytes: Buffer.alloc(0), gap: true });
    r1.out.segmentEnd({ msn: 0, durationSec: 1, frameRate: 0, gap: true });
    await advance(1000);
    expect(os.attemptsOf(/index-/)).toBe(1); // periodic, held
    seg(p, 1, true);
    p.out.end();
    await flush();
    expect(os.attemptsOf(/index-/)).toBe(1); // the final waits for the periodic one
    h.resolveAll();
    await flush();
    expect(os.attemptsOf(/index-/)).toBe(2);
    expect(h.pending.map((x) => x.key)).toEqual(["pre/live/conn-1/index-1.json"]);
    h.resolveAll();
    await flush();
    const docs = indexDocs(os);
    expect(docs.map((d) => [d.seq, d.complete])).toEqual([[0, false], [1, true]]);
    // segments: p 0, p 1, r1 0 (gap) = 3
    expect(docs[1]!.total).toBe(3);
    expect(docs[0]!.segments.length + docs[1]!.segments.length).toBe(3);
    expect(docs[1]!.segments.map((s) => [s.rendition, s.msn])).toEqual([["0", 1]]);
    // forgotten after the final index: no further writes, close() is immediate
    const n = os.attempts.length;
    await advance(10000);
    expect(os.attempts.length).toBe(n);
    await rec.close(1000);
  });

  it("a dropped periodic index: its entries appear in the next index with a new seq", async () => {
    const { os, p, rec, counters } = rig({ recording: { indexIntervalMs: 1000, retryTimeoutMs: 3000 } });
    os.handler = failing(/index-0\.json/);
    p.init(0);
    p.segmentStart(0);
    seg(p, 0);
    await advance(1000); // index-0 created
    expect(os.attemptsOf(/index-0/)).toBe(1);
    seg(p, 1); // settles while index-0 is in retry: not part of index-0
    await advance(3000); // t = 4000: dropped (attempts at 1000, 2000, 4000); the tick of t = 4000 writes the next index
    expect(os.attemptsOf(/index-0/)).toBe(3);
    expect(counters.failures).toBe(3);
    expect(os.putKeys()).not.toContain("pre/live/conn-1/index-0.json");
    await advance(1000);
    const docs = indexDocs(os);
    expect(docs.map((d) => d.seq)).toEqual([1]);
    expect(docs[0]!.inits.map((i) => i.version)).toEqual([0]);
    expect(docs[0]!.segments.map((s) => s.msn)).toEqual([0, 1]);
    expect(rec.bufferBytes()).toBe(0);
    await rec.close(1000);
  });

  it("a dropped final index: the recording stays incomplete, no further writes, the connection is forgotten", async () => {
    const { os, p, rec, counters } = rig({ recording: { indexIntervalMs: 1000, retryTimeoutMs: 2000 } });
    os.handler = failing(/index-1\.json/);
    p.init(0);
    p.segmentStart(0);
    seg(p, 0);
    await advance(1000);
    expect(indexDocs(os).map((d) => d.seq)).toEqual([0]);
    seg(p, 1, true);
    p.out.end();
    await flush();
    expect(os.attemptsOf(/index-1/)).toBe(1);
    await advance(2000); // attempts at 0, 1000, 3000 -> dropped
    const failures = counters.failures;
    expect(os.attemptsOf(/index-1/)).toBe(3);
    const n = os.attempts.length;
    await advance(600000);
    expect(os.attempts.length).toBe(n);
    expect(counters.failures).toBe(failures);
    expect(indexDocs(os).map((d) => d.complete)).toEqual([false]);
    expect(rec.bufferBytes()).toBe(0);
    await rec.close(1000); // nothing left: immediate
  });

  it("the union of all index objects equals all inits and segment entries (uploaded, dropped, gap)", async () => {
    const { os, msgs, p, rec, out } = rig({ recording: { indexIntervalMs: 1000, retryTimeoutMs: 2500 } });
    os.handler = async (key) => {
      if (/seg-1\.m4s/.test(key) || /index-1\.json/.test(key)) throw new Error("boom");
    };
    p.init(0);
    p.segmentStart(0);
    const r1 = new Producer(out.addRendition({ role: "transcode" }));
    r1.init(0);
    r1.segmentStart(0);
    for (let m = 0; m < 6; m++) {
      if (m === 3) {
        r1.out.part({ msn: m, index: 0, durationSec: 1, independent: true, bytes: Buffer.alloc(0), gap: true });
        r1.out.segmentEnd({ msn: m, durationSec: 1, frameRate: 0, gap: true });
        r1.segmentStart(m + 1);
      } else {
        seg(r1, m, m === 5);
      }
      seg(p, m, m === 5);
      await advance(700);
    }
    p.out.end();
    await advance(60000);
    const docs = indexDocs(os);
    expect(docs[docs.length - 1]!.complete).toBe(true);
    expect(docs.filter((d) => d.complete)).toHaveLength(1);
    const segs = docs.flatMap((d) => d.segments);
    const msgSegs = segMsgs(msgs);
    expect(msgSegs).toHaveLength(12);
    const norm = (s: { rendition: string; msn: number; status: string; key?: string; initVersion: number; discontinuity: boolean; programDateTime: number; durationSec: number }) => JSON.stringify([s.rendition, s.msn, s.status, s.key ?? null, s.initVersion, s.discontinuity, s.programDateTime, s.durationSec]);
    expect(segs.map(norm).sort()).toEqual(msgSegs.map(norm).sort());
    expect(docs[docs.length - 1]!.total).toBe(12);
    expect(new Set(segs.map((s) => `${s.rendition}:${s.msn}`)).size).toBe(12); // no entry twice
    expect(segs.filter((s) => s.status === "dropped").map((s) => s.msn)).toEqual([1, 1]);
    expect(segs.filter((s) => s.status === "gap")).toHaveLength(1);
    expect(docs.flatMap((d) => d.inits).map((i) => i.key).sort()).toEqual(["pre/live/conn-1/init-0.mp4", "pre/live/conn-1/r1/init-0.mp4"]);
    expect(new Set(docs.map((d) => d.seq)).size).toBe(docs.length); // keys never reused
    expect(rec.bufferBytes()).toBe(0);
  });
});

describe("D11: close", () => {
  it("with a hanging store, close(timeout) resolves at the deadline; unsettled segments are reported dropped, in-flight requests aborted, no index written", async () => {
    const { os, msgs, counters, rec, p } = rig({ recording: { maxConcurrentUploads: 1, requestTimeoutMs: 600000, retryTimeoutMs: 600000 } });
    let aborted = 0;
    os.handler = (_k, _n, signal) =>
      new Promise((_res, rej) =>
        signal?.addEventListener("abort", () => {
          aborted++;
          rej(new Error("aborted"));
        }),
      );
    p.init(0);
    p.segmentStart(0);
    seg(p, 0);
    seg(p, 1);
    seg(p, 2, true);
    await flush();
    expect(os.attempts).toHaveLength(1); // only the init is in flight; 3 segments wait
    let done = false;
    const closing = rec.close(5000).then(() => {
      done = true;
    });
    await advance(4999);
    expect(done).toBe(false);
    expect(segMsgs(msgs)).toEqual([]);
    await advance(1);
    await closing;
    expect(done).toBe(true);
    expect(aborted).toBe(1);
    expect(segMsgs(msgs).map((m) => [m.msn, m.status]).sort()).toEqual([[0, "dropped"], [1, "dropped"], [2, "dropped"]]);
    expect(counters.dropped).toBe(3);
    expect(os.putKeys()).toEqual([]);
    expect(os.attempts).toHaveLength(1);
    expect(rec.bufferBytes()).toBe(0);
    // changes after close() are ignored
    seg(p, 3);
    await flush();
    expect(os.attempts).toHaveLength(1);
    expect(segMsgs(msgs)).toHaveLength(3);
  });

  it("a store that ignores the abort signal does not delay the deadline; a backing-off segment is dropped, the final index is not written", async () => {
    const { os, msgs, counters, rec, p } = rig({ recording: { requestTimeoutMs: 600000, retryTimeoutMs: 600000 } });
    os.handler = (key, n) => (/seg-1/.test(key) ? Promise.reject(new Error("boom")) : /seg-0/.test(key) ? hangForever(key, n, undefined) : Promise.resolve());
    p.init(0);
    p.segmentStart(0);
    seg(p, 0);
    seg(p, 1, true);
    await advance(1500); // init uploaded, seg-0 hangs, seg-1 backing off
    expect(os.attemptsOf(/seg-1/)).toBeGreaterThanOrEqual(1);
    const t0 = Date.now();
    const closing = rec.close(2000);
    await advance(2000);
    await closing;
    expect(Date.now() - t0).toBe(2000);
    expect(segMsgs(msgs).map((m) => [m.msn, m.status]).sort()).toEqual([[0, "dropped"], [1, "dropped"]]);
    expect(counters.dropped).toBe(2);
    expect(os.puts.map((x) => x.key)).toEqual(["pre/live/conn-1/init-0.mp4"]); // no index for the incomplete recording
    expect(rec.bufferBytes()).toBe(0);
    const n = os.attempts.length;
    await advance(60000);
    expect(os.attempts.length).toBe(n);
  });

  it("when everything settles before the deadline, close() resolves early with a final complete index; never-visible connections are forgotten", async () => {
    const { os, rec, p } = rig();
    rec.track("never", "s");
    p.init(0);
    p.segmentStart(0);
    seg(p, 0);
    await flush();
    const t0 = Date.now();
    await rec.close(10000);
    expect(Date.now() - t0).toBe(0);
    const docs = indexDocs(os);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ complete: true, total: 1, seq: 0 });
    expect(docs[0]!.segments.map((s) => s.msn)).toEqual([0]);
    expect(rec.bufferBytes()).toBe(0);
  });

  it("close() with no connections resolves at once; calling it twice returns the same result", async () => {
    const { rec } = rig();
    await rec.close(0);
    await rec.close(0);
  });
});
