import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { apply, createState, render } from "../examples/playlist-builder/state.mjs";
import { renderPlaylist } from "../src/hls/playlist.js";
import { HlsStore } from "../src/hls/store.js";
import { createLogger } from "../src/log/index.js";
import { createMediaPipeline, measuredFrameRate } from "../src/media/pipeline.js";
import { MetadataHub, type Message } from "../src/metadata/index.js";
import type { MediaSink } from "../src/rtmp/sink.js";
import { goldenTap } from "./helpers/golden.js";
import { CID, Producer, SID } from "./helpers/hls.js";
import { feed, ffmpegFlv, HLS, readFlv, recorder, type FlvTag } from "./helpers/media.js";
import { asRes, fakeReq, FakeRes, sleep, startHubServer, Subscriber, type HubFixture } from "./helpers/metadata.js";

/* P5 V8: playlist tag, hello, heartbeat, audio fields, frame rate. */

let fx: HubFixture | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await fx?.stop();
  fx = undefined;
});

const near = (value: number, target: number, rel = 0.001): void => {
  expect(Math.abs(value - target) / target, `${value} vs ${target}`).toBeLessThanOrEqual(rel);
};

describe("V8: playlist tag", () => {
  it("renderPlaylist has #EXT-X-INDEPENDENT-SEGMENTS right after #EXT-X-VERSION; the example builder renders the same", async () => {
    fx = await startHubServer();
    const p = new Producer(fx.store.output(CID, SID));
    p.upTo(2);
    const text = renderPlaylist(fx.store.get(CID)!.primary.view());
    const l = text.split("\n");
    expect(l[1]).toMatch(/^#EXT-X-VERSION:/);
    expect(l[2]).toBe("#EXT-X-INDEPENDENT-SEGMENTS");
    expect(l.filter((x) => x === "#EXT-X-INDEPENDENT-SEGMENTS")).toHaveLength(1);
    const s = await Subscriber.open(fx.port, { streamIds: [SID] });
    await s.waitFor(() => s.snapshotEnded());
    expect(render(s.state.connections.get(CID).renditions.get("0"), "")).toBe(text);
  });
});

describe("V8: hello", () => {
  it("has protocolVersion 2, nodeId, bootId and the configured heartbeatIntervalMs, without ver", async () => {
    fx = await startHubServer({ heartbeatIntervalMs: 12345 });
    const s = await Subscriber.open(fx.port, { streamIds: [SID] });
    await s.waitFor(() => s.snapshotEnded());
    expect(s.messages[0]).toEqual({ type: "hello", protocolVersion: 2, nodeId: "node-test", bootId: "boot-test", heartbeatIntervalMs: 12345 });
    expect(s.state.hello).toEqual({ protocolVersion: 2, nodeId: "node-test", bootId: "boot-test", heartbeatIntervalMs: 12345 });
    s.destroy();
  });
});

describe("V8: heartbeat (real TCP)", () => {
  const INTERVAL = 200;
  const TOLERANCE = 400;
  const beats = (s: Subscriber): Message[][] => s.batches.filter((b) => b.some((m) => m.type === "heartbeat"));

  it("an idle subscription receives [{type:heartbeat}] as its own line, within the interval + tolerance, repeatedly; the reducer ignores it", async () => {
    fx = await startHubServer({ heartbeatIntervalMs: INTERVAL });
    const s = await Subscriber.open(fx.port, { streamIds: [SID] });
    await s.waitFor(() => s.snapshotEnded());
    const t0 = Date.now();
    await s.waitFor(() => beats(s).length >= 1, 2000, "first heartbeat");
    const first = Date.now() - t0;
    expect(first).toBeLessThan(INTERVAL + TOLERANCE);
    await s.waitFor(() => beats(s).length >= 3, 3000, "three heartbeats");
    const spread = Date.now() - t0;
    expect(spread).toBeLessThan(3 * (INTERVAL + TOLERANCE));
    for (const b of beats(s)) expect(b).toEqual([{ type: "heartbeat" }]); // own line, no ver, not batched
    expect(s.error).toBeUndefined();
    expect(s.state.snapshotEnd).toBe(true);
    // eslint-disable-next-line no-console
    console.log(`V8 heartbeat: interval ${INTERVAL} ms, first after ${first} ms, 3 within ${spread} ms`);
    s.destroy();
  });

  it("every line written refreshes the timer: no heartbeat while lines keep coming faster than the interval", async () => {
    fx = await startHubServer({ heartbeatIntervalMs: INTERVAL, t: 1 });
    const f = fx;
    const p = new Producer(f.store.output(CID, SID));
    p.upTo(0);
    const s = await Subscriber.open(f.port, { streamIds: [SID] });
    await s.waitFor(() => s.snapshotEnded());
    // 12 hints, one every 60 ms (< 200 ms): the idle time never reaches the interval
    for (let i = 0; i < 12; i++) {
      p.hint(0, i + 1);
      await sleep(60);
    }
    expect(beats(s)).toHaveLength(0);
    expect(s.ofType("hint").length).toBeGreaterThanOrEqual(12);
    await s.waitFor(() => beats(s).length >= 1, 2000, "heartbeat once idle");
    s.destroy();
  });

  it("no heartbeat is written after close(): the response ends cleanly", async () => {
    fx = await startHubServer({ heartbeatIntervalMs: INTERVAL });
    const f = fx;
    const s = await Subscriber.open(f.port, { streamIds: [SID] });
    await s.waitFor(() => s.snapshotEnded());
    await f.hub.close(1000);
    await s.waitFor(() => s.ended, 2000, "end");
    const n = s.messages.length;
    await sleep(INTERVAL * 2);
    expect(s.messages.length).toBe(n);
    expect(f.hub.subscriptionCount).toBe(0);
  });
});

describe("V8: heartbeat timer rules (fake timers, D7)", () => {
  const I = 1000;
  function setup() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const logger = createLogger(() => undefined);
    const store = new HlsStore({ hls: { ...HLS, maxSegmentDurationSec: 1 }, logger });
    const hub = new MetadataHub({
      nodeId: "n",
      bootId: "b",
      metadata: { batchMaxMessages: 10, batchMaxWaitMs: 5, noProgressTimeoutMs: 600000, heartbeatIntervalMs: I },
      store,
      logger,
      backlogThresholdBytes: 65536,
    });
    store.setObserver(hub);
    return { store, hub };
  }
  const subscribe = async (hub: MetadataHub, res: FakeRes): Promise<void> => {
    await hub.handleSubscribe(fakeReq(JSON.stringify({ streamIds: [SID] })), asRes(res));
  };
  const HB = '[{"type":"heartbeat"}]\n';

  it("armed after the snapshot, refreshed by every line, one heartbeat per idle interval", async () => {
    const { store, hub } = setup();
    const p = new Producer(store.output(CID, SID));
    p.upTo(0);
    const res = new FakeRes();
    await subscribe(hub, res);
    const base = res.writes.length;
    vi.advanceTimersByTime(I - 1);
    expect(res.writes.length).toBe(base);
    vi.advanceTimersByTime(1);
    expect(res.writes.slice(base)).toEqual([HB]);
    // a line written at +600 ms restarts the interval
    vi.advanceTimersByTime(600);
    p.hint(0, 1);
    vi.advanceTimersByTime(5); // batch timer: the hint line is written
    const afterHint = res.writes.length;
    expect(res.lines().at(-1)!.map((m) => m.type)).toEqual(["hint"]);
    vi.advanceTimersByTime(I - 1);
    expect(res.writes.length).toBe(afterHint);
    vi.advanceTimersByTime(1);
    expect(res.writes.slice(afterHint)).toEqual([HB]);
    await hub.close(100);
  });

  it("not written while coalescing; re-armed when coalescing ends even though nothing is written then; cleared by close()", async () => {
    const { hub } = setup();
    const res = new FakeRes();
    res.writableNeedDrain = true;
    res.writableLength = 65536 + 1; // backlogged from the first line: the snapshot enters coalescing
    await subscribe(hub, res);
    expect(hub.stats()[0]!.coalescing).toBe(true);
    const base = res.writes.length;
    expect(vi.getTimerCount()).toBe(1); // the watchdog only: the heartbeat timer was cleared
    vi.advanceTimersByTime(3 * I);
    expect(res.writes.length).toBe(base);
    // the backlog drains: resume() has nothing dirty to write
    res.writableNeedDrain = false;
    res.writableLength = 0;
    res.emit("drain");
    expect(hub.stats()[0]!.coalescing).toBe(false);
    expect(res.writes.length).toBe(base);
    expect(vi.getTimerCount()).toBe(1); // the heartbeat timer
    vi.advanceTimersByTime(I - 1);
    expect(res.writes.length).toBe(base);
    vi.advanceTimersByTime(1);
    expect(res.writes.slice(base)).toEqual([HB]);
    // ending: the timer is cleared and nothing is written
    await hub.close(100);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(5 * I);
    expect(res.writes.slice(base)).toEqual([HB]);
  });

  it("cleared when the response closes", async () => {
    const { hub } = setup();
    const res = new FakeRes();
    await subscribe(hub, res);
    expect(vi.getTimerCount()).toBe(1);
    res.destroy();
    await Promise.resolve();
    await Promise.resolve();
    expect(hub.subscriptionCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    const n = res.writes.length;
    vi.advanceTimersByTime(5 * I);
    expect(res.writes.length).toBe(n);
  });
});

describe("V8: example builder apply", () => {
  it("returns the state unchanged for heartbeat and for an unknown type, before the connectionId lookup", () => {
    const s0 = apply(createState(), { type: "hello", protocolVersion: 2, nodeId: "n", bootId: "b", heartbeatIntervalMs: 5000 });
    expect(apply(s0, { type: "heartbeat" })).toBe(s0);
    expect(apply(s0, { type: "heartbeat", connectionId: "nope", ver: 9 })).toBe(s0);
    expect(apply(s0, { type: "future_thing", connectionId: "nope", ver: 1, extra: true })).toBe(s0);
    expect(apply(s0, { type: "future_thing" })).toBe(s0);
    // a known incremental for an unknown connection still throws
    expect(() => apply(s0, { type: "part", connectionId: "nope", ver: 1 })).toThrow(/unknown connection/);
  });
});

describe("P5 D4: measuredFrameRate", () => {
  const T = 90000;
  it("(n-1)/span rounded to 3 decimals; 0 for n < 2 or a span below 1 s", () => {
    expect(measuredFrameRate({ videoFrames: 61, firstVideoDts: 0, lastVideoDts: 2 * T })).toBe(30);
    expect(measuredFrameRate({ videoFrames: 120, firstVideoDts: 0, lastVideoDts: 1.985 * T })).toBe(59.95);
    expect(measuredFrameRate({ videoFrames: 3, firstVideoDts: 0, lastVideoDts: 3 * T })).toBe(0.667);
    expect(measuredFrameRate({ videoFrames: 0, firstVideoDts: 0, lastVideoDts: 0 })).toBe(0);
    expect(measuredFrameRate({ videoFrames: 1, firstVideoDts: 5, lastVideoDts: 5 })).toBe(0);
    expect(measuredFrameRate({ videoFrames: 30, firstVideoDts: 0, lastVideoDts: T - 1 })).toBe(0);
    expect(measuredFrameRate({ videoFrames: 31, firstVideoDts: 0, lastVideoDts: T })).toBe(30);
  });
});

describe("V8: complete segments of a store ended without segmentEnd report frameRate 0", () => {
  it("stream message of an ended connection: the segment completed by end() has frameRate 0, an earlier one keeps its rate", async () => {
    fx = await startHubServer();
    const out = fx.store.output(CID, SID);
    const p = new Producer(out);
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    p.segmentEnd(0, 2, 29.97);
    p.segmentStart(1);
    p.part(1, 0);
    out.end();
    const s = await Subscriber.open(fx.port, { streamIds: [SID] });
    await s.waitFor(() => s.snapshotEnded());
    const segs = (s.ofType("stream")[0]!["renditions"] as Record<string, unknown>[])[0]!["segments"] as { msn: number; complete: boolean; frameRate: number }[];
    expect(segs.map((x) => [x.msn, x.complete, x.frameRate])).toEqual([[0, true, 29.97], [1, true, 0]]);
    s.destroy();
  });
});

// ------------------------------------------------------------------ FFmpeg inputs

let dir: string;
const flv: Record<string, FlvTag[]> = {};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "p5-output-"));
  const mk = (name: string, o: Parameters<typeof ffmpegFlv>[1]): void => {
    ffmpegFlv(join(dir, `${name}.flv`), o);
    flv[name] = readFlv(join(dir, `${name}.flv`));
  };
  mk("fps30", { size: "320x240", fps: 30, rate: 44100, seconds: 6, gop: 60 });
  mk("fps5994", { size: "320x240", fps: "60000/1001", rate: 44100, seconds: 6, gop: 120 });
  mk("st48", { size: "320x240", fps: 30, rate: 48000, seconds: 3, gop: 60, channels: 2 });
  mk("mono44", { size: "320x240", fps: 30, rate: 44100, seconds: 3, gop: 60, channels: 1 });
}, 120_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const HLS_FFMPEG = { maxSegmentDurationSec: 12 };
const pipe = (f: HubFixture, cid = CID): MediaSink => {
  const rec = recorder();
  return createMediaPipeline({ hls: { ...HLS, ...HLS_FFMPEG }, logger: rec.logger, output: goldenTap(f.store.output(cid, SID)), now: () => 1_700_000_000_000 }, rec.ctl);
};


type Inits = { version: number; channels: number; sampleRate: number }[];

describe("V8: init / stream audio fields from an FFmpeg input", () => {
  it("stream.inits[] and the incremental init (after a config change) carry channels and sampleRate; the reducer keeps them", async () => {
    fx = await startHubServer({ hls: HLS_FFMPEG, t: 1 });
    const f = fx;
    const sink = pipe(f);
    const sub = await Subscriber.open(f.port, { streamIds: [SID] });
    await sub.waitFor(() => sub.snapshotEnded());
    feed(sink, flv["st48"]!); // 48 kHz stereo
    await sub.waitFor(() => sub.ofType("stream").length === 1, 3000, "stream message");
    const inits0 = (sub.ofType("stream")[0]!["renditions"] as Record<string, unknown>[])[0]!["inits"] as Inits;
    expect(inits0).toHaveLength(1);
    expect(inits0[0]).toMatchObject({ version: 0, channels: 2, sampleRate: 48000 });

    // a later snapshot (new subscriber) has the same fields
    const late = await Subscriber.open(f.port, { streamIds: [SID] });
    await late.waitFor(() => late.snapshotEnded());
    expect(((late.ofType("stream")[0]!["renditions"] as Record<string, unknown>[])[0]!["inits"] as Inits)[0]).toMatchObject({ channels: 2, sampleRate: 48000 });

    // config change: 44.1 kHz mono
    feed(sink, flv["mono44"]!, Math.max(...flv["st48"]!.map((t) => t.ts)) + 100);
    await sub.waitFor(() => sub.ofType("init").length === 1, 3000, "init message");
    expect(sub.ofType("init")[0]).toMatchObject({ connectionId: CID, version: 1, channels: 1, sampleRate: 44100 });
    expect(sub.state.connections.get(CID).renditions.get("0").inits.map((i: { version: number; channels: number; sampleRate: number }) => [i.version, i.channels, i.sampleRate])).toEqual([[0, 2, 48000], [1, 1, 44100]]);
    expect(sub.error).toBeUndefined();
    sink.close("unpublished");
    late.destroy();
    sub.destroy();
  });
});

describe("V8: frameRate from FFmpeg inputs", () => {
  for (const [name, target] of [["fps30", 30], ["fps5994", 60000 / 1001]] as const) {
    it(`${name}: segment_end.frameRate and complete snapshot segments are within 0.1 % of ${target.toFixed(3)}`, async () => {
      fx = await startHubServer({ hls: HLS_FFMPEG, t: 1 });
      const f = fx;
      const sink = pipe(f);
      const live = await Subscriber.open(f.port, { streamIds: [SID] });
      await live.waitFor(() => live.snapshotEnded());
      feed(sink, flv[name]!);
      sink.close("unpublished"); // flushes the last segment: it is longer than 1 s here, so it is measured as well
      await live.waitFor(() => live.ofType("closed").length === 1, 3000, "closed");

      const ends = live.ofType("segment_end");
      expect(ends.length).toBeGreaterThanOrEqual(3);
      const measured: number[] = [];
      for (const e of ends) {
        expect(e["durationSec"] as number).toBeGreaterThan(1.9); // span >= 1 s: measured
        const r = e["frameRate"] as number;
        near(r, target);
        measured.push(r);
      }

      const snap = await Subscriber.open(f.port, { streamIds: [SID] });
      await snap.waitFor(() => snap.snapshotEnded());
      const segs = (snap.ofType("stream")[0]!["renditions"] as Record<string, unknown>[])[0]!["segments"] as { complete: boolean; durationSec: number; frameRate: number }[];
      expect(segs.length).toBe(ends.length);
      const fromSnapshot: number[] = [];
      for (const s of segs) {
        expect(s.complete).toBe(true);
        near(s.frameRate, target);
        fromSnapshot.push(s.frameRate);
      }
      expect(fromSnapshot).toEqual(measured); // the snapshot carries the same values as segment_end
      expect(live.error).toBeUndefined();
      // eslint-disable-next-line no-console
      console.log(`V8 frameRate ${name} (target ${target.toFixed(5)}): segment_end ${JSON.stringify(measured)}; snapshot ${JSON.stringify(fromSnapshot)}`);
      live.destroy();
      snap.destroy();
    });
  }

  it("a short segment flushed at close (span < 1 s) reports frameRate 0", async () => {
    fx = await startHubServer({ hls: HLS_FFMPEG, t: 1 });
    const f = fx;
    const sink = pipe(f);
    const live = await Subscriber.open(f.port, { streamIds: [SID] });
    await live.waitFor(() => live.snapshotEnded());
    // 700 ms of the stream: the first part (500 ms) is out, so the segment is announced; the segment has ~21 frames
    feed(sink, flv["fps30"]!.filter((t) => t.ts <= 700));
    sink.close("unpublished");
    await live.waitFor(() => live.ofType("closed").length === 1, 3000, "closed");
    const ends = live.ofType("segment_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]!["durationSec"] as number).toBeLessThan(1);
    expect(ends[0]!["frameRate"]).toBe(0);
    const snap = await Subscriber.open(f.port, { streamIds: [SID] });
    await snap.waitFor(() => snap.snapshotEnded());
    const segs = (snap.ofType("stream")[0]!["renditions"] as Record<string, unknown>[])[0]!["segments"] as { complete: boolean; frameRate: number }[];
    expect(segs.map((s) => [s.complete, s.frameRate])).toEqual([[true, 0]]);
    live.destroy();
    snap.destroy();
  });
});
