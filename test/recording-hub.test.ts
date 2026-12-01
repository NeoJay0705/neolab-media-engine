import { afterEach, describe, expect, it, vi } from "vitest";
import { HlsStore } from "../src/hls/store.js";
import { createLogger } from "../src/log/index.js";
import { fnv1a32, MetadataHub, type Message } from "../src/metadata/index.js";
import type { RecordingMessage } from "../src/recording/index.js";
import { CID, Producer, SID } from "./helpers/hls.js";
import { HLS } from "./helpers/media.js";
import { asRes, fakeReq, FakeRes } from "./helpers/metadata.js";

/* V5 (hub part): P10 D10 `hub.recording`. FakeRes + fake timers, like the batching tests of metadata-hub.test.ts. */

const T = 5;
const THRESHOLD = 65536;

afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  const logger = createLogger(() => undefined);
  const store = new HlsStore({ hls: { ...HLS, maxSegmentDurationSec: 1, retentionMs: 1000 }, logger });
  const hub = new MetadataHub({
    nodeId: "n",
    bootId: "b",
    metadata: { batchMaxMessages: 100, batchMaxWaitMs: T, noProgressTimeoutMs: 30000, heartbeatIntervalMs: 60000 },
    store,
    logger,
    backlogThresholdBytes: THRESHOLD,
  });
  store.setObserver(hub);
  return { store, hub };
}

const subscribe = async (hub: MetadataHub, body: unknown): Promise<FakeRes> => {
  const res = new FakeRes();
  await hub.handleSubscribe(fakeReq(JSON.stringify(body)), asRes(res));
  return res;
};
const all = (res: FakeRes): Message[] => res.lines().flat();
const recs = (res: FakeRes): Message[] => all(res).filter((m) => m.type.startsWith("recording_"));

const seg = (cid: string, sid: string, rseq: number, status: "uploaded" | "dropped" = "uploaded"): RecordingMessage => ({
  type: "recording_segment",
  connectionId: cid,
  streamId: sid,
  rseq,
  rendition: "0",
  msn: rseq - 1,
  status,
  ...(status === "uploaded" ? { key: `p/live/${cid}/seg-${rseq - 1}.m4s` } : {}),
  initVersion: 0,
  discontinuity: false,
  programDateTime: 1,
  durationSec: 2,
});

describe("V5 hub.recording (D10)", () => {
  it("reaches only subscriptions whose filter matches (streamIds and shard), unchanged and without ver", async () => {
    const { hub } = setup();
    // Two stream ids on different shards of n = 2.
    const a = "stream-a";
    let b = "stream-b";
    for (let i = 0; fnv1a32(a) % 2 === fnv1a32(b) % 2; i++) b = `stream-b${i}`;
    const kA = fnv1a32(a) % 2;
    const byIdA = await subscribe(hub, { streamIds: [a] });
    const byIdB = await subscribe(hub, { streamIds: [b] });
    const byShardA = await subscribe(hub, { shard: { k: kA, n: 2 } });
    const byShardB = await subscribe(hub, { shard: { k: 1 - kA, n: 2 } });
    const other = await subscribe(hub, { streamIds: ["unrelated"] });

    const m: RecordingMessage = seg("c-a", a, 1);
    hub.recording("c-a", a, m);
    vi.advanceTimersByTime(T);

    expect(recs(byIdA)).toEqual([m]);
    expect(recs(byShardA)).toEqual([m]);
    expect(recs(byIdA)[0]).not.toHaveProperty("ver");
    expect(recs(byIdB)).toEqual([]);
    expect(recs(byShardB)).toEqual([]);
    expect(recs(other)).toEqual([]);

    const mb: RecordingMessage = { type: "recording_init", connectionId: "c-b", streamId: b, rseq: 1, rendition: "0", version: 0, key: "p/live/c-b/init-0.mp4" };
    hub.recording("c-b", b, mb);
    vi.advanceTimersByTime(T);
    expect(recs(byIdB)).toEqual([mb]);
    expect(recs(byShardB)).toEqual([mb]);
    expect(recs(byIdA)).toEqual([m]);
    await hub.close(100);
  });

  it("is batched like other messages and is not part of a new subscription's snapshot", async () => {
    const { store, hub } = setup();
    const p = new Producer(store.output(CID, SID));
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    const first = await subscribe(hub, { streamIds: [SID] });
    hub.recording(CID, SID, seg(CID, SID, 1));
    hub.recording(CID, SID, seg(CID, SID, 2));
    expect(recs(first)).toEqual([]); // waits for the batch timer
    vi.advanceTimersByTime(T);
    expect(first.lines().slice(-1)[0]!.map((m) => m.type)).toEqual(["recording_segment", "recording_segment"]);

    // A subscription opened afterwards sees the stream but none of the recording messages.
    const late = await subscribe(hub, { streamIds: [SID] });
    vi.advanceTimersByTime(100);
    expect(all(late).map((m) => m.type)).toEqual(["hello", "stream", "snapshot_end"]);
    await hub.close(100);
  });

  it("is dropped while the subscription coalesces; later messages are delivered after coalescing ended", async () => {
    const { hub } = setup();
    const res = await subscribe(hub, { streamIds: [SID] });
    // The first message is written and finds a backlog above the threshold: coalescing starts.
    res.writableNeedDrain = true;
    res.writableLength = THRESHOLD + 1;
    hub.recording(CID, SID, seg(CID, SID, 1));
    vi.advanceTimersByTime(T);
    expect(recs(res).map((m) => m["rseq"])).toEqual([1]);
    expect(hub.stats()[0]!.coalescing).toBe(true);

    hub.recording(CID, SID, seg(CID, SID, 2)); // dropped
    hub.recording(CID, SID, seg(CID, SID, 3, "dropped")); // dropped
    expect(hub.stats()[0]!.queued).toBe(0);
    vi.advanceTimersByTime(T);
    expect(recs(res).map((m) => m["rseq"])).toEqual([1]);

    // The client drains: coalescing ends; the dropped messages are not replayed.
    res.writableNeedDrain = false;
    res.writableLength = 0;
    res.emit("drain");
    expect(hub.stats()[0]!.coalescing).toBe(false);
    vi.advanceTimersByTime(T);
    expect(recs(res).map((m) => m["rseq"])).toEqual([1]);

    hub.recording(CID, SID, seg(CID, SID, 4));
    vi.advanceTimersByTime(T);
    expect(recs(res).map((m) => m["rseq"])).toEqual([1, 4]); // the gap 2..3 is for the subscriber to detect
    await hub.close(100);
  });

  it("is delivered for a connection unknown to the subscription and for one removed from the store", async () => {
    const { store, hub } = setup();
    const out = store.output(CID, SID);
    const p = new Producer(out);
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    out.end();
    const res = await subscribe(hub, { streamIds: [SID] });
    expect(all(res).some((m) => m.type === "closed")).toBe(true);

    vi.advanceTimersByTime(1000); // retention (R5.8) ends: the store removes the connection
    expect(store.snapshot(CID)).toBeUndefined();
    expect(res.lines().flat().some((m) => m.type === "stream" && m["connectionId"] === CID)).toBe(true);

    hub.recording(CID, SID, seg(CID, SID, 1)); // removed connection
    hub.recording("never-seen", SID, seg("never-seen", SID, 1)); // never in the store
    vi.advanceTimersByTime(T);
    expect(recs(res).map((m) => m["connectionId"])).toEqual([CID, "never-seen"]);
    expect(hub.stats()[0]!.known).toBe(0);
    await hub.close(100);
  });

  it("is ignored by an ending subscription and after close", async () => {
    const { hub } = setup();
    const res = await subscribe(hub, { streamIds: [SID] });
    const closing = hub.close(100);
    hub.recording(CID, SID, seg(CID, SID, 1));
    await closing;
    vi.advanceTimersByTime(T);
    expect(recs(res)).toEqual([]);
  });
});
