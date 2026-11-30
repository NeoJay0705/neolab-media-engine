import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "../examples/playlist-builder/state.mjs";
import { HlsStore } from "../src/hls/store.js";
import { renderPlaylist } from "../src/hls/playlist.js";
import { createLogger } from "../src/log/index.js";
import { fnv1a32, MAX_SUBSCRIBE_BODY_BYTES, MetadataHub, type Message } from "../src/metadata/index.js";
import { CID, Producer, SID } from "./helpers/hls.js";
import { HLS } from "./helpers/media.js";
import { asRes, fakeReq, FakeRes, startHubServer, Subscriber, type HubFixture } from "./helpers/metadata.js";

let fx: HubFixture | undefined;
afterEach(async () => {
  vi.useRealTimers();
  await fx?.stop();
  fx = undefined;
});

const engine = (f: HubFixture, cid: string): string => renderPlaylist(f.store.get(cid)!.primary.view());
const reduced = (s: Subscriber, cid: string): string => render(s.state.connections.get(cid).renditions.get("0"), "");
const lastVerOf = (s: Subscriber, cid: string): number | undefined => s.state.connections.get(cid)?.lastVer;

/** Waits until the subscriber applied everything the store has for `cid`, then compares the playlists. */
async function checkpoint(f: HubFixture, s: Subscriber, cid: string): Promise<void> {
  await s.waitFor(() => lastVerOf(s, cid) === f.store.snapshot(cid)!.ver, 5000, `ver ${f.store.snapshot(cid)!.ver} of ${cid}`);
  expect(s.error).toBeUndefined();
  expect(reduced(s, cid)).toBe(engine(f, cid));
}

describe("V2: hub + state.mjs converge to the engine's playlist", () => {
  it("hello/snapshot_end, contiguous ver, checkpoints incl. eviction, codec change, zero duration, close", async () => {
    fx = await startHubServer({ t: 1 });
    const f = fx;
    const out = f.store.output(CID, SID);
    const p = new Producer(out);
    const a = await Subscriber.open(f.port, { streamIds: [SID] });
    expect(a.status).toBe(200);
    expect(a.headers["content-type"]).toBe("application/x-ndjson");
    expect(a.headers["cache-control"]).toBe("no-store");
    expect(a.headers["transfer-encoding"]).toBe("chunked");
    await a.waitFor(() => a.snapshotEnded());
    expect(a.messages).toEqual([
      { type: "hello", protocolVersion: 2, nodeId: "node-test", bootId: "boot-test", heartbeatIntervalMs: 60000 },
      { type: "snapshot_end" },
    ]);

    p.init(0);
    p.segmentStart(0);
    p.hint(0, 0);
    await checkpoint(f, a, CID); // open segment without parts, hint
    p.complete(0, 2);
    await checkpoint(f, a, CID);
    p.complete(1, 2);
    p.complete(2, 2);
    await checkpoint(f, a, CID);
    expect(reduced(a, CID)).not.toContain("ENDLIST");
    p.complete(3, 2); // 4th complete 1 s segment: msn 0 is evicted
    await checkpoint(f, a, CID);
    expect(a.state.connections.get(CID).renditions.get("0").mediaSequence).toBe(1);
    expect(a.state.connections.get(CID).renditions.get("0").segments.map((s: { msn: number }) => s.msn)).toEqual([1, 2, 3, 4]);

    // a subscription opened mid-stream converges the same way
    const b = await Subscriber.open(f.port, { shard: { k: 0, n: 1 } });
    await b.waitFor(() => b.snapshotEnded());
    expect(b.messages.map((m) => m.type)).toEqual(["hello", "stream", "snapshot_end"]);
    await checkpoint(f, b, CID);

    // codec change: init + segment_start with discontinuity on the new init version
    p.init(1);
    p.complete(4, 2, { next: { initVersion: 1, discontinuity: true } });
    await checkpoint(f, a, CID);
    await checkpoint(f, b, CID);
    const init1 = a.ofType("init").find((m) => m["version"] === 1)!;
    expect(init1).toMatchObject({ connectionId: CID, uri: "init-1.mp4", codecs: "avc1.64001f,mp4a.40.2", width: 641, height: 360 });
    expect(a.ofType("segment_start").find((m) => m["msn"] === 5)).toMatchObject({ discontinuity: true, initVersion: 1 });
    expect(reduced(a, CID)).toContain("#EXT-X-DISCONTINUITY\n");

    for (const m of [5, 6, 7, 8]) p.complete(m, 2, { next: { initVersion: 1 } });
    await checkpoint(f, a, CID);
    await checkpoint(f, b, CID);
    expect(a.state.connections.get(CID).renditions.get("0").discontinuitySequence).toBe(1); // the discontinuity segment was evicted
    expect(a.state.connections.get(CID).renditions.get("0").mediaSequence).toBe(6);
    expect(a.ofType("segment_end").map((m) => m["discontinuitySequence"])).toContain(1);

    // zero-duration segment: bitrate 0
    p.part(9, 0, { durationSec: 0 });
    p.segmentEnd(9, 0);
    p.segmentStart(10, { initVersion: 1 });
    p.hint(10, 0);
    p.part(10, 0);
    await checkpoint(f, a, CID);
    await checkpoint(f, b, CID);
    expect(a.ofType("segment_end").find((m) => m["msn"] === 9)).toMatchObject({ durationSec: 0, bitrate: 0, uri: "seg-9.m4s" });

    // bytes and bitrate: two 8-byte parts in 1 s = 128 bit/s
    expect(a.ofType("part")[0]).toMatchObject({ bytes: 8, uri: "part-0.0.m4s", index: 0, independent: true, durationSec: 0.5 });
    expect(a.ofType("segment_end")[0]).toMatchObject({ msn: 0, bitrate: 128, uri: "seg-0.m4s", mediaSequence: 0, discontinuitySequence: 0 });
    expect(a.ofType("hint")[0]).toMatchObject({ msn: 0, index: 0, uri: "part-0.0.m4s" });
    // the stream message of b carries parts' bytes, complete segments' bitrate/uri and the hint with its uri
    const st = b.ofType("stream")[0]! as unknown as { renditions: { segments: { complete: boolean; bitrate?: number; uri?: string; parts: { bytes: number; uri: string }[] }[]; hint: unknown; base: string }[]; base: string; partTarget: number };
    expect(st.renditions.map((r) => r.base)).toEqual([`live/${CID}/`]);
    const stSegments = st.renditions[0]!.segments;
    expect(st.base).toBe(`live/${CID}/`);
    expect(st.partTarget).toBe(0.5);
    expect(stSegments.filter((s) => s.complete).every((s) => s.bitrate === 128 && /^seg-\d+\.m4s$/.test(s.uri!))).toBe(true);
    expect(stSegments.filter((s) => !s.complete).every((s) => s.bitrate === undefined && s.uri === undefined)).toBe(true);
    expect(stSegments[0]!.parts[0]).toMatchObject({ bytes: 8, uri: expect.stringMatching(/^part-\d+\.\d+\.m4s$/) });

    // ver of the connection's messages: the first is a stream, then contiguous
    for (const s of [a, b]) {
      const mine = s.of(CID);
      expect(mine[0]!.type).toBe("stream");
      for (let i = 1; i < mine.length; i++) expect(mine[i]!["ver"], `${s === a ? "a" : "b"}[${i}] ${mine[i]!.type}`).toBe((mine[i - 1]!["ver"] as number) + 1);
      expect(s.ofType("hello")).toHaveLength(1);
      expect(s.ofType("snapshot_end")).toHaveLength(1);
      expect(s.messages.filter((m) => m.type === "hello" || m.type === "snapshot_end").every((m) => !("ver" in m))).toBe(true);
    }
    // the init of an unknown connection is dropped: a's first message for the connection is the stream, not init 0
    expect((a.of(CID)[0]!["renditions"] as { inits: unknown }[])[0]!.inits).toEqual([{ version: 0, uri: "init-0.mp4", codecs: "avc1.64001f,mp4a.40.2", width: 640, height: 360, channels: 2, sampleRate: 48000 }]);

    // close: exactly one closed per subscription
    out.end();
    await checkpoint(f, a, CID);
    await checkpoint(f, b, CID);
    expect(reduced(a, CID).endsWith("#EXT-X-ENDLIST\n")).toBe(true);
    expect(a.ofType("closed")).toHaveLength(1);
    expect(b.ofType("closed")).toHaveLength(1);
    expect(a.ofType("closed")[0]).toEqual({ type: "closed", ver: f.store.snapshot(CID)!.ver, connectionId: CID });

    // a connection that ended before subscribing: stream + closed, exactly once
    const c = await Subscriber.open(f.port, { streamIds: [SID] });
    await c.waitFor(() => c.snapshotEnded());
    expect(c.messages.map((m) => m.type)).toEqual(["hello", "stream", "closed", "snapshot_end"]);
    expect(c.ofType("stream")[0]!["ended"]).toBe(true);
    await checkpoint(f, c, CID);
    await new Promise((r) => setTimeout(r, 30));
    expect(c.ofType("closed")).toHaveLength(1);
    expect(a.ofType("closed")).toHaveLength(1);
    for (const s of [a, b, c]) s.destroy();
  });

  it("removed deletes the connection from known; a never-visible connection sends nothing", async () => {
    fx = await startHubServer({ t: 1, hls: { retentionMs: 50 } });
    const f = fx;
    const s = await Subscriber.open(f.port, { streamIds: [SID] });
    await s.waitFor(() => s.snapshotEnded());
    const never = f.store.output("never", SID);
    new Producer(never).init(0);
    never.end(); // closed before its first segment
    const out = f.store.output(CID, SID);
    const p = new Producer(out);
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    await checkpoint(f, s, CID);
    expect(s.of("never")).toEqual([]);
    expect(f.hub.stats()[0]!.known).toBe(1);
    out.end();
    await s.waitFor(() => s.ofType("closed").length === 1);
    await new Promise((r) => setTimeout(r, 150)); // retention 50 ms: removed
    expect(f.store.get(CID)).toBeUndefined();
    expect(f.hub.stats()[0]!.known).toBe(0);
    expect(s.ofType("closed")).toHaveLength(1);
    s.destroy();
  });
});

describe("V3: filter over one subscription", () => {
  const start = (f: HubFixture, i: number, sid = `s${i}`): { p: Producer; out: ReturnType<HlsStore["output"]> } => {
    const out = f.store.output(`c${i}`, sid);
    const p = new Producer(out);
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    return { p, out };
  };
  const sids = Array.from({ length: 12 }, (_, i) => `s${i}`);

  it("streamIds subscription receives exactly the matching streams (snapshot and later appearance)", async () => {
    fx = await startHubServer({ t: 1 });
    const f = fx;
    for (let i = 0; i < 6; i++) start(f, i);
    const want = new Set(["s1", "s3", "s8", "s10", "missing"]);
    const s = await Subscriber.open(f.port, { streamIds: [...want] });
    await s.waitFor(() => s.snapshotEnded());
    expect(s.ofType("stream").map((m) => m["streamId"]).sort()).toEqual(["s1", "s3"]);
    const later = [6, 7, 8, 9, 10, 11].map((i) => start(f, i));
    await s.waitFor(() => s.ofType("stream").length === 4);
    for (const { p } of later) p.complete(0, 2, { last: true });
    for (let i = 0; i < 12; i++) if (want.has(`s${i}`)) await checkpoint(f, s, `c${i}`);
    const keys = [...s.state.connections.keys()].sort();
    expect(keys).toEqual(["c1", "c10", "c3", "c8"]);
    expect(s.messages.filter((m) => "connectionId" in m).every((m) => keys.includes(m["connectionId"] as string))).toBe(true);
    s.destroy();
  });

  it("shard subscription receives exactly the streams with fnv1a32 mod n = k", async () => {
    fx = await startHubServer({ t: 1 });
    const f = fx;
    for (let i = 0; i < 6; i++) start(f, i);
    const n = 3;
    const subs = await Promise.all([0, 1, 2].map((k) => Subscriber.open(f.port, { shard: { k, n } })));
    await Promise.all(subs.map((s) => s.waitFor(() => s.snapshotEnded())));
    for (let i = 6; i < 12; i++) start(f, i);
    const all = new Set<string>();
    for (const [k, s] of subs.entries()) {
      const expected = sids.map((sid, i) => ({ sid, cid: `c${i}` })).filter((x) => fnv1a32(x.sid) % n === k).map((x) => x.cid);
      expect(expected.length).toBeGreaterThan(0);
      await s.waitFor(() => s.state.connections.size === expected.length);
      for (const cid of expected) await checkpoint(f, s, cid);
      expect([...s.state.connections.keys()].sort()).toEqual([...expected].sort());
      expect(s.messages.filter((m) => "connectionId" in m).every((m) => expected.includes(m["connectionId"] as string))).toBe(true);
      for (const cid of s.state.connections.keys()) all.add(cid);
    }
    expect(all.size).toBe(12); // the shards partition the streams
    for (const s of subs) s.destroy();
  });

  it("two connections with the same streamId are separate states; closing the older sends closed only for it", async () => {
    fx = await startHubServer({ t: 1 });
    const f = fx;
    const old = start(f, 1, "dup");
    const s = await Subscriber.open(f.port, { streamIds: ["dup"] });
    await s.waitFor(() => s.snapshotEnded());
    const fresh = start(f, 2, "dup"); // takeover: the new connection
    await checkpoint(f, s, "c1");
    await checkpoint(f, s, "c2");
    old.p.complete(0, 2, { last: true });
    fresh.p.part(0, 1);
    old.out.end();
    await checkpoint(f, s, "c1");
    await checkpoint(f, s, "c2");
    expect(s.of("c1").filter((m) => m.type === "closed")).toHaveLength(1);
    expect(s.of("c2").filter((m) => m.type === "closed")).toHaveLength(0);
    expect(s.state.connections.get("c1").ended).toBe(true);
    expect(s.state.connections.get("c2").ended).toBe(false);
    expect(reduced(s, "c2")).not.toContain("ENDLIST");
    expect(reduced(s, "c1")).toContain("ENDLIST");
    s.destroy();
  });
});

describe("V4: batching (fake timers)", () => {
  const N = 3;
  const T = 1000;

  function setup(opts: { n?: number; t?: number } = {}) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    const logger = createLogger(() => undefined);
    const store = new HlsStore({ hls: { ...HLS, maxSegmentDurationSec: 1 }, logger });
    const hub = new MetadataHub({ nodeId: "n", bootId: "b", metadata: { batchMaxMessages: opts.n ?? N, batchMaxWaitMs: opts.t ?? T, noProgressTimeoutMs: 30000, heartbeatIntervalMs: 60000 }, store, logger });
    store.setObserver(hub);
    return { store, hub };
  }
  const subscribe = async (hub: MetadataHub, body: unknown = { streamIds: [SID] }): Promise<FakeRes> => {
    const res = new FakeRes();
    await hub.handleSubscribe(fakeReq(JSON.stringify(body)), asRes(res));
    return res;
  };
  const types = (lines: Message[][]): string[][] => lines.map((l) => l.map((m) => m.type));

  it("the initial snapshot is written at once, in lines of at most N messages, without waiting T", async () => {
    const { store, hub } = setup({ n: 2 });
    for (const [i, end] of [[0, false], [1, true], [2, false]] as const) {
      const out = store.output(`c${i}`, SID);
      const p = new Producer(out);
      p.init(0);
      p.segmentStart(0);
      p.part(0, 0);
      if (end) out.end();
    }
    const res = await subscribe(hub); // no timer advanced
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({ "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
    // hello, stream c0, stream c1, closed c1, stream c2, snapshot_end
    expect(types(res.lines())).toEqual([["hello", "stream"], ["stream", "closed"], ["stream", "snapshot_end"]]);
    const n = res.lines().length;
    vi.advanceTimersByTime(T); // nothing else pending
    expect(res.lines().length).toBe(n);
    await hub.close(100);
  });

  it("a batch is written at >= N messages at the end of the operation, otherwise T ms after the first message", async () => {
    const { store, hub } = setup();
    const p = new Producer(store.output(CID, SID));
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    const res = await subscribe(hub);
    const base = res.lines().length;
    expect(base).toBe(1);

    // one message: waits T
    p.hint(0, 1);
    await Promise.resolve();
    await Promise.resolve();
    expect(res.lines().length).toBe(base);
    vi.advanceTimersByTime(T - 1);
    expect(res.lines().length).toBe(base);
    vi.advanceTimersByTime(1);
    expect(types(res.lines()).slice(base)).toEqual([["hint"]]);

    // two messages (< N): still waits for T from the first one
    p.part(0, 1);
    vi.advanceTimersByTime(T / 2);
    p.hint(0, 2);
    await Promise.resolve();
    expect(res.lines().length).toBe(base + 1);
    vi.advanceTimersByTime(T / 2);
    expect(types(res.lines()).slice(base + 1)).toEqual([["part", "hint"]]);

    // >= N messages queued in one turn: written at the end of the turn, no timer needed; the batch may exceed N
    p.part(0, 2);
    p.hint(0, 3);
    p.part(0, 3);
    p.hint(0, 4);
    expect(res.lines().length).toBe(base + 2); // not yet: the same turn
    await Promise.resolve();
    expect(types(res.lines()).slice(base + 2)).toEqual([["part", "hint", "part", "hint"]]);
    expect(vi.getTimerCount()).toBe(1); // the batch timer was cleared by the write; the heartbeat timer remains
    await hub.close(100);
  });

  it.each([1, 2, 3])("a part and its hint are never split (N=%i)", async (n) => {
    const { store, hub } = setup({ n, t: 10 });
    const p = new Producer(store.output(CID, SID));
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    const res = await subscribe(hub);
    const start = res.lines().length;
    for (let m = 0; m < 3; m++) {
      for (let i = 1; i < 4; i++) {
        p.hint(m, i);
        p.part(m, i);
        p.hint(m, i + 1);
        if (i % 2) await Promise.resolve();
        else vi.advanceTimersByTime(10);
      }
      p.part(m, 4);
      p.hint(m, 5);
      p.segmentEnd(m, 2.5);
      p.segmentStart(m + 1);
      p.hint(m + 1, 0);
      p.part(m + 1, 0);
      vi.advanceTimersByTime(n);
    }
    vi.advanceTimersByTime(20);
    const lines = res.lines().slice(start);
    const flat = lines.flat();
    let pairs = 0;
    for (const line of lines) {
      for (let i = 0; i < line.length; i++) {
        if (line[i]!.type === "part" && i + 1 < line.length) expect(line[i + 1]!.type === "hint" || line[i + 1]!.type === "segment_end").toBe(true);
      }
    }
    // each part of the sequence that is followed by a hint in the message order shares a line with it
    flat.forEach((m, i) => {
      if (m.type === "part" && flat[i + 1]?.type === "hint") {
        pairs++;
        expect(lines.find((l) => l.includes(m))!.includes(flat[i + 1]!), `part ${m["msn"]}.${m["index"]}`).toBe(true);
      }
    });
    expect(pairs).toBeGreaterThan(5);
    await hub.close(100);
  });

  it("timers are cleaned up when the response closes; nothing is written afterwards", async () => {
    const { store, hub } = setup();
    const p = new Producer(store.output(CID, SID));
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    const res = await subscribe(hub);
    p.hint(0, 1); // queued, batch timer pending (+ the heartbeat timer)
    expect(vi.getTimerCount()).toBe(2);
    const n = res.writes.length;
    res.destroy();
    await Promise.resolve();
    await Promise.resolve();
    expect(hub.subscriptionCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    p.part(0, 1);
    vi.advanceTimersByTime(5 * T);
    expect(res.writes.length).toBe(n);
  });
});

describe("V4: request validation and closing", () => {
  const post = async (f: HubFixture, body: string): Promise<{ status: number; json: unknown; cc: string | null }> => {
    const r = await fetch(`http://127.0.0.1:${f.port}/v1/metadata/subscribe`, { method: "POST", body });
    const text = await r.text();
    return { status: r.status, json: JSON.parse(text), cc: r.headers.get("cache-control") };
  };

  it("invalid bodies -> 400 invalid_body", async () => {
    fx = await startHubServer();
    const bad = ["", "nope", "[]", "{}", '{"streamIds":[]}', '{"streamIds":[""]}', '{"streamIds":[1]}', '{"shard":{"k":2,"n":2}}', '{"shard":{"k":0,"n":0}}', '{"shard":{"k":0,"n":65537}}',
      '{"shard":{"k":0,"n":1},"streamIds":["a"]}', `{"streamIds":[${Array.from({ length: 1001 }, (_, i) => `"s${i}"`).join(",")}]}`];
    for (const b of bad) {
      const r = await post(fx, b);
      expect(r, b.slice(0, 50)).toEqual({ status: 400, json: { error: "invalid_body" }, cc: "no-store" });
    }
    expect(fx.hub.subscriptionCount).toBe(0);
  });

  it("body > 64 KiB -> 413 payload_too_large", async () => {
    fx = await startHubServer();
    const big = JSON.stringify({ streamIds: ["x".repeat(MAX_SUBSCRIBE_BODY_BYTES)] });
    expect(MAX_SUBSCRIBE_BODY_BYTES).toBe(65536);
    expect(await post(fx, big)).toEqual({ status: 413, json: { error: "payload_too_large" }, cc: "no-store" });
    // exactly at the limit still reads (and fails validation, not the limit): 400 for a bad body of 64 KiB
    expect((await post(fx, " ".repeat(MAX_SUBSCRIBE_BODY_BYTES))).status).toBe(400);
    expect((await post(fx, " ".repeat(MAX_SUBSCRIBE_BODY_BYTES + 1))).status).toBe(413);
  });

  it("closing -> 503 shutting_down; existing subscriptions end cleanly", async () => {
    fx = await startHubServer();
    const s = await Subscriber.open(fx.port, { streamIds: ["a"] });
    await s.waitFor(() => s.snapshotEnded());
    await fx.hub.close(1000);
    await s.waitFor(() => s.ended);
    expect(await post(fx, '{"streamIds":["a"]}')).toEqual({ status: 503, json: { error: "shutting_down" }, cc: "no-store" });
    // the closing check precedes reading and validating the body: an invalid body is 503 as well
    expect(await post(fx, "nope")).toEqual({ status: 503, json: { error: "shutting_down" }, cc: "no-store" });
    expect(await post(fx, "")).toEqual({ status: 503, json: { error: "shutting_down" }, cc: "no-store" });
    expect(fx.hub.subscriptionCount).toBe(0);
  });

  it("backlogThresholdBytes below 64 KiB is rejected", () => {
    const store = new HlsStore({ hls: HLS });
    const mk = (b: number) => new MetadataHub({ nodeId: "n", bootId: "b", metadata: { batchMaxMessages: 1, batchMaxWaitMs: 1, noProgressTimeoutMs: 1000, heartbeatIntervalMs: 60000 }, store, logger: createLogger(() => undefined), backlogThresholdBytes: b });
    expect(() => mk(65535)).toThrow(RangeError);
    expect(() => mk(65536)).not.toThrow();
  });
});
