import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { StoreChange } from "../src/hls/store.js";
import { createLogger } from "../src/log/index.js";
import { changeMessage } from "../src/metadata/messages.js";
import { createMediaPipeline } from "../src/media/pipeline.js";
import type { PipelineOutput } from "../src/media/pipeline.js";
import { startFull, waitAccepted, type Full } from "./helpers/e2e.js";
import { STREAM_KEY, waitFor, type LogLine } from "./helpers/harness.js";
import { get, lines } from "./helpers/hls.js";
import { HLS } from "./helpers/media.js";
import { parseMoof } from "./helpers/moof.js";
import { ALIGNED_KEYS, buildStream, encodeArgs, encodeTrack, keyIndexes, loadSource, type Msg, type Source, type StreamOptions } from "./helpers/multitrack.js";
import { RawRtmpClient } from "./helpers/rtmp-client.js";
import type { MultitrackKind } from "./helpers/codec-vectors.js";

/**
 * V4 (design P9 §6, D11, R3.19): E-RTMP multitrack through a real RTMP connection into an in-process engine (RTMP server,
 * pipeline, store, HTTP). Two H.264 encodes of one synthetic source with the same forced keyframe times: track A
 * 640x360 with B-frames, track B 320x180 without (given A's composition delay so the keyframes have equal PTS), and
 * track C 320x180 with shifted keyframes.
 */

let dir: string;
let A: Source; // 640x360, -bf 2, 440 Hz stereo
let B: Source; // 320x180, -bf 0, 880 Hz mono, same keyframes as A
let C: Source; // 320x180, -bf 0, keyframes at 0, 1.48, 2.48, ...
/** The composition delay of A (frames) that B gets as a constant composition offset. */
let delay: number;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mt-"));
  encodeTrack(join(dir, "A.flv"), { size: "640x360", bf: 2, freq: 440, channels: 2 });
  encodeTrack(join(dir, "B.flv"), { size: "320x180", bf: 0, freq: 880, channels: 1 });
  encodeTrack(join(dir, "C.flv"), { size: "320x180", bf: 0, freq: 880, channels: 1, keys: "0,1.48,2.48,3.48,4.48,5.48" });
  A = loadSource(join(dir, "A.flv"));
  B = loadSource(join(dir, "B.flv"));
  C = loadSource(join(dir, "C.flv"));
  delay = A.frames[0]!.cts;
}, 120_000);

afterAll(() => rmSync(dir, { recursive: true, force: true }));

let full: Full | undefined;
let client: RawRtmpClient | undefined;
afterEach(async () => {
  client?.destroy();
  client = undefined;
  await full?.stop();
  full = undefined;
});

const HLS_CFG = { partTargetMs: 500, segmentTargetMs: 1000, extraWindowSegments: 40 };

/** An engine whose store reports every change (the metadata stream's source). */
async function start(rtmp: Record<string, number> = {}): Promise<{ f: Full; changes: { ver: number; change: StoreChange }[] }> {
  const f = await startFull({ hls: HLS_CFG, rtmp });
  full = f;
  const changes: { ver: number; change: StoreChange }[] = [];
  f.store.setObserver({ change: (_c, _s, ver, change) => void changes.push({ ver, change }), removed: () => undefined });
  return { f, changes };
}

/** Publishes `msgs` as fast as the socket takes them; the connection stays open. */
async function publish(f: Full, msgs: Msg[]): Promise<RawRtmpClient> {
  const c = await RawRtmpClient.connect(f.rtmpPort);
  client = c;
  await c.handshake();
  c.startPublish(STREAM_KEY);
  await c.until(() => c.onStatus() !== undefined, "publish status");
  expect(c.onStatus()).toMatchObject({ code: "NetStream.Publish.Start" });
  for (const m of msgs) c.sendMessage(m.type === 9 ? 7 : 6, m.type, 1, m.ts, m.body);
  return c;
}

const path = (cid: string, rid: string, file: string): string => `/live/${cid}/${rid === "0" ? "" : `r${rid}/`}${file}`;
const playlist = async (f: Full, cid: string, rid: string): Promise<string> => (await get(f.base, path(cid, rid, "llhls.m3u8"))).text;
const extinfs = (t: string): number => lines(t).filter((l) => l.startsWith("#EXTINF:")).length;

async function waitSegments(f: Full, cid: string, rid: string, n: number): Promise<string> {
  let text = "";
  const start = Date.now();
  while (Date.now() - start < 20000) {
    const r = await get(f.base, path(cid, rid, "llhls.m3u8"));
    text = r.text;
    if (r.status === 200 && extinfs(text) >= n) return text;
    await new Promise((res) => setTimeout(res, 30));
  }
  throw new Error(`rendition ${rid}: fewer than ${n} segments:\n${text}`);
}

interface SegInfo {
  startDts: number;
  startPts: number;
  video: number;
  audio: Buffer[];
}

/** The first video sample's DTS / PTS and the audio samples of a segment (moof + mdat pairs). */
async function readSegment(f: Full, cid: string, rid: string, msn: number): Promise<SegInfo> {
  const r = await get(f.base, path(cid, rid, `seg-${msn}.m4s`));
  expect(r.status, `rendition ${rid} seg ${msn}`).toBe(200);
  const buf = Buffer.from(r.body);
  const info: SegInfo = { startDts: -1, startPts: -1, video: 0, audio: [] };
  for (let p = 0; p + 8 <= buf.length; ) {
    const size = buf.readUInt32BE(p);
    if (buf.toString("latin1", p + 4, p + 8) === "moof") {
      const trafs = parseMoof(buf.subarray(p));
      let off = p + size + 8; // mdat payload
      for (const t of trafs) {
        for (const s of t.samples) {
          if (t.trackId === 1) {
            if (info.startDts < 0) {
              info.startDts = t.baseDts;
              info.startPts = t.baseDts + (s.cts ?? 0);
            }
            info.video++;
          } else {
            info.audio.push(Buffer.from(buf.subarray(off, off + s.size)));
          }
          off += s.size;
        }
      }
    }
    p += size;
  }
  return info;
}

const pdt = (t: string): string[] => lines(t).filter((l) => l.startsWith("#EXT-X-PROGRAM-DATE-TIME:"));
const logsOf = (f: Full, msg: string): LogLine[] => f.logs().filter((l) => l.msg === msg);
const SEGMENTS = 5; // 6 s with a keyframe each second: msn 0..4 are complete while the stream is open

/** Asserts renditions "0" and each of `others` carry the same segments: same msn, start PTS and PROGRAM-DATE-TIME. */
async function expectAligned(f: Full, cid: string, others: string[], grid = true): Promise<void> {
  const p0 = await waitSegments(f, cid, "0", SEGMENTS);
  for (const rid of others) {
    const pr = await waitSegments(f, cid, rid, SEGMENTS);
    expect(lines(pr).find((l) => l.startsWith("#EXT-X-MEDIA-SEQUENCE:")), `rendition ${rid}`).toBe(lines(p0).find((l) => l.startsWith("#EXT-X-MEDIA-SEQUENCE:")));
    expect(pdt(pr), `rendition ${rid} PROGRAM-DATE-TIME`).toEqual(pdt(p0));
    for (let msn = 0; msn < SEGMENTS; msn++) {
      const s0 = await readSegment(f, cid, "0", msn);
      const sr = await readSegment(f, cid, rid, msn);
      expect(sr.startPts, `rendition ${rid} segment ${msn} start PTS`).toBe(s0.startPts);
      expect(sr.video, `rendition ${rid} segment ${msn} frames`).toBe(s0.video);
      if (grid) expect(sr.startPts % 3600, "start PTS is on the 25 fps grid (40 ms = 3600 ticks) after the composition delay").toBe((delay * 90) % 3600);
    }
  }
}

const kinds: MultitrackKind[] = ["one", "many", "manycodecs"];

describe("V4: two tracks (A with B-frames, B without)", () => {
  for (const kind of kinds) {
    it(`${kind}: renditions "0" and "1" (role track, track 1): equal msn and segment start PTS; both playlists and master served; audio only from track 0`, async () => {
      const { f, changes } = await start();
      const o: StreamOptions = { kind, video: [{ id: 0, src: A }, { id: 1, src: B, ctsOffsetMs: delay }], audio: [{ id: 0, src: A }, { id: 1, src: B }] };
      await publish(f, buildStream(o));
      const [cid] = await waitAccepted(f);

      await expectAligned(f, cid!, ["1"]);
      expect(f.closedLogs()).toHaveLength(0);

      // the renditions
      const snap = f.store.snapshot(cid!)!;
      expect(snap.renditions.map((r) => ({ id: r.id, role: r.role, track: r.track }))).toEqual([
        { id: "0", role: "source", track: undefined },
        { id: "1", role: "track", track: 1 },
      ]);
      const added = changes.map((c) => c.change).filter((c) => c.type === "rendition_added");
      expect(added).toMatchObject([{ rendition: "1", role: "track", track: 1 }]);

      // both playlists and the master playlist are served; each rendition has its own resolution
      expect((await get(f.base, path(cid!, "0", "llhls.m3u8"))).status).toBe(200);
      expect((await get(f.base, path(cid!, "1", "llhls.m3u8"))).status).toBe(200);
      const master = await get(f.base, `/live/${cid}/master.m3u8`);
      expect(master.status).toBe(200);
      const variants = lines(master.text);
      expect(variants.filter((l) => l.startsWith("#EXT-X-STREAM-INF:"))).toHaveLength(2);
      expect(master.text).toContain("RESOLUTION=640x360");
      expect(master.text).toContain("RESOLUTION=320x180");
      expect(variants).toContain("llhls.m3u8");
      expect(variants).toContain("r1/llhls.m3u8");

      // audio: the output (both renditions) is track 0's AAC; track 1 (mono, 880 Hz) is ignored and never reconfigures the init
      const a0 = new Set(A.aac.map((x) => x.data.toString("hex")));
      const a1 = new Set(B.aac.map((x) => x.data.toString("hex")));
      for (const rid of ["0", "1"]) {
        let n = 0;
        for (let msn = 0; msn < SEGMENTS; msn++) {
          for (const s of (await readSegment(f, cid!, rid, msn)).audio) {
            expect(a0.has(s.toString("hex")), `rendition ${rid} segment ${msn}: audio sample of track 0`).toBe(true);
            expect(a1.has(s.toString("hex"))).toBe(false);
            n++;
          }
        }
        expect(n).toBeGreaterThan(100);
      }
      const inits = changes.map((c) => c.change).filter((c) => c.type === "init");
      expect(inits.length).toBeGreaterThanOrEqual(2);
      for (const i of inits) expect(i).toMatchObject({ info: { channels: 2, sampleRate: 48000 } });
      expect(logsOf(f, "track_removed")).toEqual([]);

      // end of the connection: both renditions complete and end
      client!.destroy();
      await waitFor(() => f.closedLogs()[0], 10000, "close");
      for (const rid of ["0", "1"]) {
        const t = await waitSegments(f, cid!, rid, SEGMENTS + 1);
        expect(t, `rendition ${rid}`).toContain("#EXT-X-ENDLIST");
      }
      expect(changes.map((c) => c.change.type)).not.toContain("rendition_removed"); // the end of the connection is not a removal
    }, 60_000);
  }

  it("a secondary track sent before the primary's frame of the same timestamp is held until the primary reaches it (aligned, not removed)", async () => {
    const { f } = await start();
    await publish(f, buildStream({ kind: "one", secondFirst: true, video: [{ id: 0, src: A }, { id: 1, src: B, ctsOffsetMs: delay }], audio: [{ id: 0, src: A }] }));
    const [cid] = await waitAccepted(f);
    await expectAligned(f, cid!, ["1"]);
    expect(logsOf(f, "track_removed")).toEqual([]);
  }, 60_000);

  it("the B-frame encode as a secondary track is not removed (the rule is a decreasing DTS, not a decreasing PTS)", async () => {
    for (const kind of ["one", "many"] as const) {
      const { f, changes } = await start();
      // track 0: the encode without B-frames (with A's composition delay), track 1: the encode with B-frames
      await publish(f, buildStream({ kind, video: [{ id: 0, src: B, ctsOffsetMs: delay }, { id: 1, src: A }], audio: [{ id: 0, src: B }] }));
      const [cid] = await waitAccepted(f);
      await expectAligned(f, cid!, ["1"]);
      // the secondary's samples really have a decreasing PTS (B-frames): composition offsets in its parts
      expect(A.frames.some((x, i) => i > 0 && x.dts + x.cts < A.frames[i - 1]!.dts + A.frames[i - 1]!.cts)).toBe(true);
      expect(logsOf(f, "track_removed")).toEqual([]);
      expect(changes.map((c) => c.change.type)).not.toContain("rendition_removed");
      expect(f.closedLogs()).toHaveLength(0);
      client?.destroy();
      client = undefined;
      await f.stop();
      full = undefined;
    }
  }, 90_000);

  it("R3.14: timestamps that wrap at 2^32 during the stream: the secondary unwraps on its own and stays aligned", async () => {
    const { f } = await start();
    await publish(f, buildStream({ kind: "one", tsBase: 2 ** 32 - 2000, video: [{ id: 0, src: A }, { id: 1, src: B, ctsOffsetMs: delay }], audio: [{ id: 0, src: A }] }));
    const [cid] = await waitAccepted(f);
    await expectAligned(f, cid!, ["1"], false);
    expect(logsOf(f, "track_removed")).toEqual([]);
  }, 60_000);

  it("a decreasing DTS on the secondary track removes that rendition (track_removed, decreasing_dts); the stream and the primary continue", async () => {
    const { f, changes } = await start();
    // frame 60 of track 1 is stamped 100 ms early: its DTS is lower than the previous frame's
    await publish(f, buildStream({ kind: "one", video: [{ id: 0, src: A }, { id: 1, src: B, ctsOffsetMs: delay, tsOverride: new Map([[60, 60 * 40 - 100]]) }], audio: [{ id: 0, src: A }] }));
    const [cid] = await waitAccepted(f);
    await waitFor(() => logsOf(f, "track_removed")[0], 20000, "track_removed");
    expect(logsOf(f, "track_removed")[0]).toMatchObject({ level: "warn", track: 1, reason: "decreasing_dts" });
    await waitSegments(f, cid!, "0", SEGMENTS);
    expect(changes.map((c) => c.change)).toContainEqual({ type: "rendition_removed", rendition: "1" });
    expect(await playlist(f, cid!, "1")).toContain("#EXT-X-ENDLIST");
    expect(await playlist(f, cid!, "0")).not.toContain("#EXT-X-ENDLIST");
    expect(f.closedLogs()).toHaveLength(0);
  }, 60_000);
});

describe("V4: a third track with shifted keyframes", () => {
  it("is removed at its first misaligned segment: rendition_removed, its playlist ends, track_removed (warn, track 2); tracks 0 and 1 and the stream continue", async () => {
    const { f, changes } = await start();
    await publish(f, buildStream({ kind: "one", video: [{ id: 0, src: A }, { id: 1, src: B, ctsOffsetMs: delay }, { id: 2, src: C, ctsOffsetMs: delay }], audio: [{ id: 0, src: A }, { id: 1, src: B }] }));
    const [cid] = await waitAccepted(f);

    await waitFor(() => logsOf(f, "track_removed")[0], 20000, "track_removed");
    const removed = logsOf(f, "track_removed");
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ level: "warn", track: 2, reason: "not_keyframe" });

    // the metadata stream: rendition 2 was added, then removed; rendition 1 was not
    const msgs = changes.map((c) => changeMessage(cid!, c.ver, c.change));
    expect(msgs.filter((m) => m["type"] === "rendition_removed")).toEqual([{ type: "rendition_removed", ver: expect.any(Number), connectionId: cid, rendition: "2" }]);
    expect(msgs.filter((m) => m["type"] === "rendition_added").map((m) => [m["rendition"], m["role"], m["track"]])).toEqual([["1", "track", 1], ["2", "track", 2]]);
    const pos = (type: string, r: string): number => msgs.findIndex((m) => m["type"] === type && m["rendition"] === r);
    expect(pos("rendition_added", "2")).toBeLessThan(pos("rendition_removed", "2"));

    // its playlist ends (and stays readable); the master playlist lists the others only
    const p2 = await get(f.base, path(cid!, "2", "llhls.m3u8"));
    expect(p2.status).toBe(200);
    expect(p2.text).toContain("#EXT-X-ENDLIST");
    const master = await get(f.base, `/live/${cid}/master.m3u8`);
    expect(master.text).not.toContain("r2/");
    expect(master.text).toContain("r1/llhls.m3u8");
    expect(f.store.snapshot(cid!)!.renditions.map((r) => [r.id, r.removed, r.ended])).toEqual([["0", false, false], ["1", false, false], ["2", true, true]]);

    // the stream continues: the primary and the remaining track go on with equal segments, no ENDLIST
    await expectAligned(f, cid!, ["1"]);
    expect(await playlist(f, cid!, "0")).not.toContain("#EXT-X-ENDLIST");
    expect(await playlist(f, cid!, "1")).not.toContain("#EXT-X-ENDLIST");
    expect(f.closedLogs()).toHaveLength(0);
    // C's first segment (its keyframe at 0 did align) completed before the misalignment was seen
    expect(extinfs(p2.text)).toBe(1);
    expect(p2.text).not.toContain("EXTINF:0.00000"); // no zero-length segment of the outage the removal began in
  }, 60_000);
});

describe("V4: no track 0", () => {
  for (const kind of ["one", "many"] as const) {
    it(`${kind}: only track 1 is sent: the stream never becomes ready and closes with reason timeout at the startup timeout (not protocol_error)`, async () => {
      const { f, changes } = await start({ startupTimeoutMs: 1500 });
      const t0 = Date.now();
      await publish(f, buildStream({ kind, video: [{ id: 1, src: B, ctsOffsetMs: delay }], audio: [{ id: 0, src: A }] }));
      const closed = await waitFor(() => f.closedLogs()[0], 20000, "connection closed");
      expect(closed).toMatchObject({ reason: "timeout", detail: "startup" });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
      expect(f.logs().filter((l) => l.msg === "media_pipeline_fail")).toEqual([]);
      expect(changes).toEqual([]); // nothing was ever visible
      const [cid] = await waitAccepted(f);
      expect((await get(f.base, `/live/${cid}/llhls.m3u8`)).status).toBe(404);
      expect((await get(f.base, `/live/${cid}/r1/llhls.m3u8`)).status).toBe(404);
    }, 30_000);
  }
});

/** Pipeline-level behaviors without a network: the multitrack flag, a bare output, errors inside secondary tracks. */
describe("V4: pipeline", () => {
  const plainOutput = (): PipelineOutput & { parts: number } => {
    const o = { parts: 0, init: () => undefined, segmentStart: () => undefined, part: () => void o.parts++, hint: () => undefined, segmentEnd: () => undefined, end: () => undefined };
    return o;
  };
  const make = (extra: Partial<Parameters<typeof createMediaPipeline>[0]> = {}) => {
    const events: string[] = [];
    const logs: Record<string, unknown>[] = [];
    const output = plainOutput();
    const sink = createMediaPipeline({ hls: HLS, logger: createLogger((l) => logs.push(JSON.parse(l) as Record<string, unknown>)), output, ...extra }, { ready: () => void events.push("ready"), fail: (d) => void events.push(`fail:${d}`), limitExceeded: (d) => void events.push(`limit:${d}`) });
    return { sink, events, logs, output };
  };
  const feedAll = (sink: { onAudio(ts: number, b: Buffer): void; onVideo(ts: number, b: Buffer): void }, msgs: Msg[]): void => {
    for (const m of msgs) (m.type === 9 ? sink.onVideo : sink.onAudio).call(sink, m.ts, m.body);
  };

  it("isMultitrack is set by a Multitrack video packet only (the hook ladder is not used then)", () => {
    const legacy = make();
    expect(legacy.sink.isMultitrack).toBe(false);
    const single = make();
    feedAll(single.sink, buildStream({ kind: "one", video: [{ id: 0, src: A }], audio: [{ id: 0, src: A }], frames: 30 }));
    expect(single.sink.isMultitrack).toBe(true);
    expect(single.events).toEqual(["ready"]);
  });

  it("without a rendition factory the secondary tracks are not output; the primary publishes; nothing fails", () => {
    const m = make();
    feedAll(m.sink, buildStream({ kind: "many", video: [{ id: 0, src: A }, { id: 1, src: B, ctsOffsetMs: delay }], audio: [{ id: 0, src: A }, { id: 1, src: B }] }));
    expect(m.events).toEqual(["ready"]);
    expect(m.output.parts).toBeGreaterThan(0);
    m.sink.close("unpublished");
    expect(m.logs.filter((l) => l["msg"] === "track_removed")).toEqual([]);
  });

  it("an error inside a secondary track's packet (unsupported codec) removes that track only; an error in track 0 fails the connection", async () => {
    const { exVideoMultitrack } = await import("./helpers/codec-vectors.js");
    const m = make();
    feedAll(m.sink, buildStream({ kind: "many", video: [{ id: 0, src: A }], audio: [{ id: 0, src: A }], frames: 40 }));
    m.sink.onVideo(2000, exVideoMultitrack(1, 1, "manycodecs", [{ trackId: 0, cc: "avc1", data: Buffer.concat([Buffer.from([0, 0, 0]), A.frames[0]!.nals]) }, { trackId: 3, cc: "vp09", data: Buffer.alloc(8) }]));
    expect(m.events).toEqual(["ready"]);
    expect(m.logs.filter((l) => l["msg"] === "track_removed")).toMatchObject([{ level: "warn", track: 3, reason: "unsupported_video_codec" }]);
    m.sink.onVideo(2040, exVideoMultitrack(1, 1, "manycodecs", [{ trackId: 0, cc: "vp09", data: Buffer.alloc(8) }]));
    expect(m.events).toEqual(["ready", "fail:unsupported_video_codec"]);
  });

  it("malformed Multitrack structure fails the connection with malformed_tag", () => {
    const m = make();
    m.sink.onVideo(0, Buffer.from([0x80 | (1 << 4) | 6, 0x11, ...Buffer.from("avc1"), 0, 0, 0, 9, 1]));
    expect(m.events).toEqual(["fail:malformed_tag"]);
  });
});

describe("V4: FFmpeg commands", () => {
  it("are the ones documented in the test (aligned keyframes: same expression for A and B)", () => {
    expect(encodeArgs("x.flv", { size: "640x360", bf: 2, freq: 440, channels: 2 })).toContain(ALIGNED_KEYS);
    expect(keyIndexes(A)).toEqual([0, 25, 50, 75, 100, 125]);
    expect(keyIndexes(B)).toEqual(keyIndexes(A));
    expect(keyIndexes(C)).toEqual([0, 37, 62, 87, 112, 137]);
    expect(A.frames.some((f) => f.cts > 0)).toBe(true); // B-frames
    expect(B.frames.every((f) => f.cts === 0)).toBe(true);
    expect(delay).toBe(2 * 40);
  });
});
