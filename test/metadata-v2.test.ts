import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { render, renderMaster as builderMaster } from "../examples/playlist-builder/state.mjs";
import { renderMaster, renderPlaylist } from "../src/hls/playlist.js";
import { HlsStore, type StoreChange } from "../src/hls/store.js";
import { createLogger } from "../src/log/index.js";
import { MetadataHub, type Message } from "../src/metadata/index.js";
import { changeMessage, streamMessage } from "../src/metadata/messages.js";
import { CID, Producer, SID } from "./helpers/hls.js";
import { HLS } from "./helpers/media.js";
import { asRes, fakeReq, FakeRes, sleep, startHubServer, Subscriber, until, type HubFixture } from "./helpers/metadata.js";
import { infoOf, replay } from "./helpers/replay.js";
import { makeConfigs, makeFrames, Rig, type Configs } from "./helpers/renditions.js";

/**
 * P9 V7: metadata protocol v2 (D14). Snapshot and incremental messages with two renditions, a gap and a removal; the
 * reference builder's reduced state renders the engine's per-rendition playlists and its master playlist.
 */

let configs: Configs;
beforeAll(() => {
  configs = makeConfigs();
}, 60_000);

let fx: HubFixture | undefined;
const subs: Subscriber[] = [];
afterEach(async () => {
  for (const s of subs.splice(0)) s.destroy();
  await fx?.stop();
  fx = undefined;
});

const open = async (f: HubFixture, body: unknown = { streamIds: [SID] }, mode?: "flow" | "paused" | "manual"): Promise<Subscriber> => {
  const s = await Subscriber.open(f.port, body, mode ? { mode } : {});
  subs.push(s);
  await s.waitFor(() => s.snapshotEnded());
  return s;
};

/** The engine's master playlist text (null when empty: the HTTP layer answers 404). */
const engineMaster = (f: HubFixture, cid: string): string | null => {
  const e = f.store.get(cid)!.masterEntries();
  return e.length === 0 ? null : renderMaster(e);
};

/** Waits until the subscriber has applied everything of `cid`, then compares every rendition's playlist and the master playlist with the engine's. */
async function converged(f: HubFixture, s: Subscriber, cid: string): Promise<void> {
  await s.waitFor(() => s.state.connections.get(cid)?.lastVer === f.store.snapshot(cid)!.ver, 5000, `ver ${f.store.snapshot(cid)!.ver} of ${cid}`);
  expect(s.error).toBeUndefined();
  const conn = s.state.connections.get(cid);
  const visible = f.store.get(cid)!.renditions.filter((r) => r.visible);
  expect([...conn.renditions.keys()].sort()).toEqual(visible.map((r) => r.id));
  for (const r of visible) expect(render(conn.renditions.get(r.id), ""), `rendition ${r.id}`).toBe(renderPlaylist(r.view()));
  expect(builderMaster(conn)).toBe(engineMaster(f, cid));
}

const ofRendition = (msgs: Message[], r: string): Message[] => msgs.filter((m) => m["rendition"] === r);
const verOf = (m: Message): number => m["ver"] as number;

describe("V7: protocol v2 messages with two renditions, a gap and a removal", () => {
  it("snapshot and incremental messages: consecutive ver, rendition_added before its init, no gap in ver, reduced playlists equal the engine's", async () => {
    fx = await startHubServer({ t: 1, hls: { maxSegmentDurationSec: 4, retentionMs: 60000 } });
    const f = fx;
    const info = infoOf(configs);
    // the primary, and a follower that joins at msn 2 after a discontinuity and suffers an outage in its segment 3
    const rig = new Rig({ configs });
    const frames = makeFrames({ count: 320, jumps: [{ atIndex: 60, by: 500 }] });
    rig.at(frames[60]!.wall, () => rig.scheduler.sourceDiscontinuity("jump"));
    rig.feedPrimary(frames.slice(0, 100));
    rig.run();
    const fol = rig.addFollower(300);
    rig.at(7000, () => fol.r.setOutage(true));
    rig.at(9000, () => fol.r.setOutage(false));
    rig.feedPrimary(frames.slice(100));
    rig.feed(fol, frames);
    rig.run();
    rig.close();
    const pe = rig.primary.rec.events.filter((e) => e.e !== "end");
    const fe = fol.rec.events;
    expect(fe.at(-1)!.e).toBe("end");
    const firstGap = fe.findIndex((e) => e.e === "part" && e.gap === true);
    const lastGap = fe.findLastIndex((e) => e.e === "part" && e.gap === true);
    expect(firstGap).toBeGreaterThan(0);

    const a = await open(f); // before anything exists
    expect(a.messages.map((m) => m.type)).toEqual(["hello", "snapshot_end"]);
    expect(a.messages[0]).toMatchObject({ type: "hello", protocolVersion: 2 });

    const out = f.store.output(CID, SID);
    const ro = out.addRendition({ role: "transcode", targetBitrate: 1_500_000 });
    // an init alone reports nothing; neither does a rendition without any event
    replay(ro, fe, info, 0, 1);
    expect(fe[0]!.e).toBe("init");
    replay(out, pe, info, 0, 4); // init, segmentStart, ... the connection is announced with the primary
    await a.waitFor(() => a.state.connections.has(CID));
    expect(ofRendition(a.of(CID), "1")).toEqual([]);
    expect(a.of(CID)[0]!.type).toBe("stream");
    expect((a.of(CID)[0]!["renditions"] as { rendition: string }[]).map((r) => r.rendition)).toEqual(["0"]);
    replay(out, pe, info, 4);
    await converged(f, a, CID);
    expect(ofRendition(a.of(CID), "1")).toEqual([]); // still nothing: no segmentStart of rendition 1 yet

    // rendition 1: the first events (init was reported above and held back), up to the middle of the outage
    replay(ro, fe, info, 1, firstGap + 1);
    await converged(f, a, CID);
    const mid = a.of(CID);
    const iAdded = mid.findIndex((m) => m.type === "rendition_added");
    expect(mid[iAdded]).toEqual({
      type: "rendition_added", ver: verOf(mid[iAdded]!), connectionId: CID, rendition: "1", base: `live/${CID}/r1/`, role: "transcode", targetBitrate: 1_500_000, discontinuitySequence: expect.any(Number),
    });
    // consecutive: rendition_added, init, segment_start
    expect([mid[iAdded + 1]!.type, mid[iAdded + 1]!["rendition"], mid[iAdded + 2]!.type, mid[iAdded + 2]!["rendition"]]).toEqual(["init", "1", "segment_start", "1"]);
    expect([verOf(mid[iAdded + 1]!), verOf(mid[iAdded + 2]!)]).toEqual([verOf(mid[iAdded]!) + 1, verOf(mid[iAdded]!) + 2]);
    expect(mid[iAdded + 1]).toMatchObject({ uri: "init-0.mp4", version: 0 });
    // nothing of rendition 1 before its rendition_added
    expect(mid.slice(0, iAdded).some((m) => m["rendition"] === "1")).toBe(false);
    // the discontinuity sequence at its first segment equals the primary's count before it
    const firstSeg = mid[iAdded + 2]!["msn"] as number;
    const priorDisc = f.store.get(CID)!.primary.view().segments.filter((s) => s.msn < firstSeg && s.discontinuity).length;
    expect(mid[iAdded]!["discontinuitySequence"]).toBe(priorDisc);
    expect(mid.some((m) => m.type === "part" && m["rendition"] === "1" && m["gap"] === true)).toBe(true); // the first gap part, mid-outage
    expect(render(a.state.connections.get(CID).renditions.get("1"), "")).not.toContain("PRELOAD-HINT"); // no hint in outage

    // the outage, recovery, and the removal at the end of the follower's input
    replay(ro, fe, info, firstGap + 1, lastGap + 1);
    await converged(f, a, CID);
    replay(ro, fe, info, lastGap + 1, fe.length - 1);
    await converged(f, a, CID);
    replay(ro, fe, info, fe.length - 1); // end() = removal
    await converged(f, a, CID);
    const removed = a.ofType("rendition_removed");
    expect(removed).toHaveLength(1);
    expect(removed[0]).toEqual({ type: "rendition_removed", ver: verOf(removed[0]!), connectionId: CID, rendition: "1" });
    expect(a.state.connections.get(CID).renditions.get("1")).toMatchObject({ ended: true, removed: true, hint: null });
    expect(builderMaster(a.state.connections.get(CID))).not.toContain("r1/");
    expect(a.ofType("closed")).toEqual([]); // the connection is still live

    // every incremental message names its rendition; gap parts and gap segments are flagged, media is not
    const inc = a.of(CID).slice(1);
    for (const m of inc) {
      if (["init", "segment_start", "part", "hint", "segment_end"].includes(m.type)) expect(m["rendition"], m.type).toMatch(/^[01]$/);
    }
    const gapParts = inc.filter((m) => m.type === "part" && m["gap"] === true);
    expect(gapParts.length).toBeGreaterThan(3);
    for (const g of gapParts) expect(g).toMatchObject({ rendition: "1", bytes: 0, independent: false, uri: expect.stringMatching(/^part-\d+\.\d+\.m4s$/) });
    expect(inc.filter((m) => m.type === "part" && m["rendition"] === "0").every((m) => !("gap" in m))).toBe(true);
    const gapEnds = inc.filter((m) => m.type === "segment_end" && m["gap"] === true);
    expect(gapEnds.length).toBeGreaterThan(0);
    expect(gapEnds.every((m) => m["rendition"] === "1")).toBe(true);
    expect(inc.filter((m) => m.type === "segment_end" && m["rendition"] === "1" && !("gap" in m)).length).toBeGreaterThan(0);
    // rendition_removed follows every message of rendition 1, ver contiguous over the whole connection
    const iRemoved = a.of(CID).findIndex((m) => m.type === "rendition_removed");
    expect(a.of(CID).slice(iRemoved + 1).some((m) => m["rendition"] === "1")).toBe(false);
    const mine = a.of(CID);
    for (let i = 1; i < mine.length; i++) expect(verOf(mine[i]!), `message ${i} ${mine[i]!.type}`).toBe(verOf(mine[i - 1]!) + 1);

    // a second subscription after the removal: stream with both renditions, the removed one ended
    const b = await open(f, { shard: { k: 0, n: 1 } });
    expect(b.messages.map((m) => m.type)).toEqual(["hello", "stream", "snapshot_end"]);
    const st = b.ofType("stream")[0]!;
    expect(Object.keys(st).sort()).toEqual(["base", "connectionId", "ended", "partTarget", "renditions", "streamId", "targetDuration", "type", "ver"]);
    const rs = st["renditions"] as Record<string, unknown>[];
    expect(rs.map((r) => r["rendition"])).toEqual(["0", "1"]);
    expect(Object.keys(rs[0]!).sort()).toEqual(["base", "discontinuitySequence", "ended", "hint", "inits", "mediaSequence", "rendition", "role", "segments"]);
    expect(Object.keys(rs[1]!).sort()).toEqual(["base", "discontinuitySequence", "ended", "hint", "inits", "mediaSequence", "removed", "rendition", "role", "segments", "targetBitrate"]);
    expect(rs.map((r) => [r["base"], r["role"], r["ended"]])).toEqual([[`live/${CID}/`, "source", false], [`live/${CID}/r1/`, "transcode", true]]);
    expect(rs[1]).toMatchObject({ removed: true, hint: null, targetBitrate: 1_500_000 });
    const gapSeg = (rs[1]!["segments"] as { parts: { gap?: boolean; bytes: number }[] }[]).filter((s) => s.parts.some((p) => p.gap));
    expect(gapSeg.length).toBeGreaterThan(0);
    for (const s of gapSeg) for (const p of s.parts.filter((x) => x.gap)) expect(p).toMatchObject({ gap: true, bytes: 0 });
    await converged(f, b, CID);

    // the connection ends: closed once; the removed rendition stays removed and out of the master
    out.end();
    await converged(f, a, CID);
    await converged(f, b, CID);
    expect(a.ofType("closed")).toHaveLength(1);
    expect(b.ofType("closed")).toHaveLength(1);
    const conn = a.state.connections.get(CID);
    expect([...conn.renditions.values()].every((r: { ended: boolean }) => r.ended)).toBe(true);
    expect(render(conn.renditions.get("0"), "").endsWith("#EXT-X-ENDLIST\n")).toBe(true);
    expect(builderMaster(conn)).not.toContain("r1/");
    // a subscription after the end: stream (ended) + closed, same master
    const c = await open(f);
    expect(c.messages.map((m) => m.type)).toEqual(["hello", "stream", "closed", "snapshot_end"]);
    await converged(f, c, CID);
    expect(builderMaster(c.state.connections.get(CID))).toBe(builderMaster(conn));
    expect(builderMaster(conn)!.match(/STREAM-INF/g)).toHaveLength(1);
  });

  it("a rendition announced later gets rendition_added + init + segment_start with consecutive ver; two renditions, hint and eviction converge", async () => {
    fx = await startHubServer({ t: 1 }); // 1 s TARGETDURATION: the window evicts after 3 s
    const f = fx;
    const a = await open(f);
    const out = f.store.output(CID, SID);
    const p = new Producer(out);
    p.upTo(2);
    await converged(f, a, CID);
    const ro = out.addRendition({ role: "compat", targetBitrate: 6_000_000 });
    const q = new Producer(ro);
    q.init(0);
    q.init(1); // two inits before the first segment: both are reported, in order, before its segment_start
    q.segmentStart(2, { initVersion: 1 });
    q.hint(2, 0);
    await converged(f, a, CID);
    const mine = a.of(CID);
    const i = mine.findIndex((m) => m.type === "rendition_added");
    expect(mine.slice(i, i + 4).map((m) => [m.type, m["version"] ?? m["msn"] ?? null])).toEqual([["rendition_added", null], ["init", 0], ["init", 1], ["segment_start", 2]]);
    expect(mine.slice(i, i + 4).map(verOf)).toEqual([verOf(mine[i]!), verOf(mine[i]!) + 1, verOf(mine[i]!) + 2, verOf(mine[i]!) + 3]);
    expect(mine[i]).toMatchObject({ role: "compat", targetBitrate: 6_000_000 });
    expect("track" in mine[i]!).toBe(false);
    // both renditions run: parts, hints, segment ends with eviction
    for (let m = 2; m < 9; m++) {
      p.complete(m, 2);
      q.part(m, 0);
      q.hint(m, 1);
      q.part(m, 1);
      q.segmentEnd(m, 1, 25);
      q.segmentStart(m + 1, { initVersion: 1 });
      q.hint(m + 1, 0);
    }
    await converged(f, a, CID);
    expect(f.store.get(CID)!.rendition("1")!.view().mediaSequence).toBeGreaterThan(2); // evicted on its own
    expect(a.state.connections.get(CID).renditions.get("1").mediaSequence).toBe(f.store.get(CID)!.rendition("1")!.view().mediaSequence);
    // later subscriber, same state; track number is carried
    const t = out.addRendition({ role: "track", track: 3 });
    new Producer(t).init(0);
    new Producer(t).segmentStart(0);
    await converged(f, a, CID);
    expect(a.ofType("rendition_added").at(-1)).toMatchObject({ rendition: "2", role: "track", track: 3 });
    const b = await open(f);
    await converged(f, b, CID);
    expect((b.ofType("stream")[0]!["renditions"] as { rendition: string; track?: number }[]).map((r) => [r.rendition, r.track])).toEqual([["0", undefined], ["1", undefined], ["2", 3]]);
  });

  it("the v1 filter and a connection that never became visible are unchanged by renditions", async () => {
    fx = await startHubServer({ t: 1 });
    const f = fx;
    const s = await open(f, { streamIds: ["other"] });
    const out = f.store.output(CID, SID);
    const ro = out.addRendition({ role: "transcode" });
    new Producer(ro).upTo(1); // a rendition with output, but no primary output: the connection is not visible
    out.end();
    new Producer(f.store.output("c2", "other")).upTo(1);
    await s.waitFor(() => s.state.connections.has("c2"));
    expect(s.of(CID)).toEqual([]);
    expect(f.store.snapshot(CID)).toBeUndefined();
    const c2 = f.store.output("c2", "other");
    const ro2 = c2.addRendition({ role: "transcode" });
    new Producer(ro2).upTo(1);
    await converged(f, s, "c2");
    expect(s.of("c2").map((m) => m["connectionId"]).every((x) => x === "c2")).toBe(true);
    const none = await open(f, { streamIds: ["nobody"] });
    await sleep(30);
    expect(none.messages.map((m) => m.type)).toEqual(["hello", "snapshot_end"]);
  });
});

describe("V7: the hub's unknown-connection rule applies to every change type", () => {
  /** A store whose observer is NOT the hub: the hub only learns of the connection through `change` calls made by the test. */
  async function rig(): Promise<{ store: HlsStore; hub: MetadataHub; res: FakeRes }> {
    const logger = createLogger(() => undefined);
    const store = new HlsStore({ hls: { ...HLS, maxSegmentDurationSec: 1 }, logger });
    const hub = new MetadataHub({ nodeId: "n", bootId: "b", metadata: { batchMaxMessages: 100, batchMaxWaitMs: 1, noProgressTimeoutMs: 30000, heartbeatIntervalMs: 60000 }, store, logger });
    const res = new FakeRes();
    await hub.handleSubscribe(fakeReq(JSON.stringify({ streamIds: [SID] })), asRes(res));
    return { store, hub, res };
  }
  const changes = (): StoreChange[] => [
    { type: "rendition_added", rendition: "1", role: "transcode", discontinuitySequence: 0 },
    { type: "rendition_removed", rendition: "1" },
    { type: "init", rendition: "1", version: 0, info: { codecs: "c", width: 1, height: 2, channels: 2, sampleRate: 48000 } },
    { type: "segmentStart", rendition: "1", msn: 0, initVersion: 0, discontinuity: false, programDateTime: 0 },
    { type: "part", rendition: "1", msn: 0, index: 0, durationSec: 0.5, independent: false, bytes: 0, gap: true },
    { type: "hint", rendition: "1", msn: 0, index: 1 },
    { type: "segmentEnd", rendition: "1", msn: 0, durationSec: 1, bitrate: 0, frameRate: 0, mediaSequence: 0, discontinuitySequence: 0, gap: true },
  ];

  it("an unknown connection gets its stream snapshot first (nothing else); afterwards contained changes are dropped and newer ones sent", async () => {
    for (const [i, change] of changes().entries()) {
      const { store, hub, res } = await rig();
      const out = store.output(`c${i}`, SID);
      new Producer(out).upTo(1);
      const ro = out.addRendition({ role: "transcode" });
      new Producer(ro).upTo(1);
      const snap = store.snapshot(`c${i}`)!;
      const before = res.lines().length;
      // an unknown connection: the stream snapshot (which contains the change) and nothing else, whatever the change type
      hub.change(`c${i}`, SID, snap.ver, change);
      await sleep(15);
      const first = res.lines().slice(before).flat();
      expect(first.map((m) => m.type), `unknown ${change.type}`).toEqual(["stream"]);
      expect(first[0]).toEqual(streamMessage(`c${i}`, snap));
      // now known: a change contained in the snapshot is not sent again, a newer one is, as its own message
      hub.change(`c${i}`, SID, snap.ver, change);
      await sleep(15);
      expect(res.lines().slice(before).flat().map((m) => m.type), `contained ${change.type}`).toEqual(["stream"]);
      hub.change(`c${i}`, SID, snap.ver + 1, change);
      await sleep(15);
      const rest = res.lines().slice(before).flat();
      expect(rest.map((m) => m.type), `newer ${change.type}`).toEqual(["stream", changeMessage(`c${i}`, 0, change).type]);
      expect(rest[1]).toEqual(changeMessage(`c${i}`, snap.ver + 1, change));
      await hub.close(100);
    }
  });

  it("an ended change for an unknown connection: stream, then closed", async () => {
    const { store, hub, res } = await rig();
    const out = store.output("e1", SID);
    new Producer(out).upTo(1);
    out.end();
    const snap = store.snapshot("e1")!;
    const before = res.lines().length;
    hub.change("e1", SID, snap.ver, { type: "ended" });
    await sleep(15);
    expect(res.lines().slice(before).flat().map((m) => m.type)).toEqual(["stream", "closed"]);
    await hub.close(100);
  });
});

describe("V7: coalescing with renditions (slow subscriber, real TCP)", () => {
  const LIVE = `live-${"x".repeat(1500)}`;

  it("a non-reading client: latest stream with all renditions after resuming; a rendition removed and one added while coalescing converge", async () => {
    fx = await startHubServer({ n: 20, t: 5, backlogThresholdBytes: 65536, hls: { maxSegmentDurationSec: 4 } });
    const f = fx;
    const out = f.store.output(LIVE, "live-stream");
    const ro = out.addRendition({ role: "transcode", targetBitrate: 900_000 });
    const pp = new Producer(out);
    const rp = new Producer(ro);
    for (const p of [pp, rp]) {
      p.init(0);
      p.segmentStart(0);
      p.hint(0, 0);
    }
    const state = { msn: 0, idx: 0 };
    let ops = 0;
    const step = (): void => {
      for (const p of [pp, rp]) {
        p.part(state.msn, state.idx);
        if (state.idx < 3) p.hint(state.msn, state.idx + 1);
        else p.segmentEnd(state.msn, 2);
      }
      if (state.idx < 3) state.idx++;
      else {
        state.msn++;
        state.idx = 0;
        for (const p of [pp, rp]) {
          p.segmentStart(state.msn);
          p.hint(state.msn, 0);
        }
      }
      ops++;
    };
    const sub = await Subscriber.open(f.port, { streamIds: ["live-stream"] }, { mode: "paused" });
    subs.push(sub);
    await until(() => f.hub.stats().length === 1, 3000, "subscription");
    const coalescing = (): boolean => f.hub.stats()[0]!.coalescing;
    while (!coalescing()) {
      if (ops > 200000) throw new Error("no backpressure");
      for (let i = 0; i < 10; i++) step();
      await new Promise((r) => setImmediate(r));
    }
    // while coalescing: rendition 1 is removed, rendition 2 appears, the stream goes on
    ro.end();
    const r2 = out.addRendition({ role: "track", track: 1 });
    const r2p = new Producer(r2);
    r2p.init(0);
    r2p.segmentStart(state.msn);
    r2p.part(state.msn, 0);
    for (let i = 0; i < 100; i++) {
      // only the primary goes on (rendition 1 is removed)
      pp.part(state.msn, state.idx);
      if (state.idx < 3) {
        state.idx++;
        pp.hint(state.msn, state.idx);
      } else {
        pp.segmentEnd(state.msn, 2);
        state.msn++;
        state.idx = 0;
        pp.segmentStart(state.msn);
        pp.hint(state.msn, 0);
      }
      if (i % 20 === 0) await new Promise((r) => setImmediate(r));
    }
    expect(coalescing()).toBe(true);
    expect(f.hub.stats()[0]!.queued).toBe(0);
    sub.resume();
    await sub.waitFor(() => !coalescing(), 15000, "leave coalescing");
    await sub.waitFor(() => sub.state.connections.get(LIVE)?.lastVer === f.store.snapshot(LIVE)!.ver, 15000, "converge");
    expect(sub.error).toBeUndefined();
    await converged(f, sub, LIVE);
    const conn = sub.state.connections.get(LIVE);
    expect([...conn.renditions.keys()]).toEqual(["0", "1", "2"]);
    expect(conn.renditions.get("1")).toMatchObject({ ended: true, removed: true });
    expect(conn.renditions.get("2").ended).toBe(false);
    expect(sub.of(LIVE).filter((m) => m.type === "stream").length).toBeGreaterThanOrEqual(2);
    // incrementals apply again on all renditions
    r2p.part(state.msn, 1);
    await sub.waitFor(() => sub.state.connections.get(LIVE)?.lastVer === f.store.snapshot(LIVE)!.ver, 5000, "post-resume incrementals");
    await converged(f, sub, LIVE);
    expect(sub.error).toBeUndefined();
    // closed is never lost
    out.end();
    await sub.waitFor(() => sub.ofType("closed").length === 1, 5000, "closed");
    expect(sub.of(LIVE).filter((m) => m.type === "closed")).toHaveLength(1);
    expect([...sub.state.connections.get(LIVE).renditions.values()].every((r: { ended: boolean }) => r.ended)).toBe(true);
  }, 60000);
});
