import { beforeAll, afterEach, describe, expect, it } from "vitest";
import { renderMaster } from "../src/hls/playlist.js";
import type { PipelineOutput } from "../src/media/pipeline.js";
import { waitFor } from "./helpers/harness.js";
import { bytesOf, CID, get, lines, Producer, SID, startHls, tick, type HlsFixture } from "./helpers/hls.js";
import { infoOf, replay } from "./helpers/replay.js";
import { makeConfigs, makeFrames, Rig, type Configs } from "./helpers/renditions.js";

/**
 * P9 V6 (HTTP part, in-process): renditions in the store and the engine's HTTP output (D12, D13). Real scheduler and a real
 * delayed follower (test rig) produce the events, which are replayed into the store.
 */

let configs: Configs;
beforeAll(() => {
  configs = makeConfigs();
}, 60_000);

let fx: HlsFixture | undefined;
afterEach(async () => {
  await fx?.stop();
  fx = undefined;
});

const PL = "llhls.m3u8";
const live = (file: string): string => `/live/${CID}/${file}`;
const r = (id: number | string, file: string): string => `/live/${CID}/r${id}/${file}`;

/** Per EXTINF: [msn, effective discontinuity number = EXT-X-DISCONTINUITY-SEQUENCE + discontinuity tags up to and including the segment's]. */
function effectiveDiscontinuities(text: string): [number, number][] {
  const l = lines(text);
  const ms = Number(l.find((x) => x.startsWith("#EXT-X-MEDIA-SEQUENCE:"))!.split(":")[1]);
  let disc = Number(l.find((x) => x.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:"))!.split(":")[1]);
  const out: [number, number][] = [];
  let msn = ms;
  for (const x of l) {
    if (x === "#EXT-X-DISCONTINUITY") disc++;
    if (x.startsWith("#EXTINF:")) out.push([msn++, disc]);
  }
  return out;
}

const tagValue = (text: string, tag: string): string => lines(text).find((x) => x.startsWith(`${tag}:`))!.slice(tag.length + 1);

/** The primary's and a delayed follower's recorded events (the follower joins at `joinAt` ms wall time, after frame index `joinIndex`). */
function twoRenditionRun(o: { count: number; jumps: { atIndex: number; by: number }[]; joinIndex?: number; outage?: [number, number?] }): { rig: Rig; fol: ReturnType<Rig["addFollower"]> } {
  const rig = new Rig({ configs });
  const frames = makeFrames({ count: o.count, jumps: o.jumps });
  const join = o.joinIndex ?? 0;
  const jump = (atIndex: number): void => rig.at(frames[atIndex]!.wall, () => rig.scheduler.sourceDiscontinuity("jump"));
  for (const j of o.jumps) if (j.atIndex < join) jump(j.atIndex);
  rig.feedPrimary(frames.slice(0, join));
  rig.run();
  for (const j of o.jumps) if (j.atIndex >= join) jump(j.atIndex);
  const fol = rig.addFollower(300);
  if (o.outage) {
    rig.at(o.outage[0], () => fol.r.setOutage(true));
    if (o.outage[1] !== undefined) rig.at(o.outage[1], () => fol.r.setOutage(false));
  }
  rig.feedPrimary(frames.slice(join));
  rig.feed(fol, frames);
  rig.run();
  rig.close();
  return { rig, fol };
}

describe("V6 HTTP: a second rendition created after a discontinuity", () => {
  it("has the primary's msn and a matching EXT-X-DISCONTINUITY-SEQUENCE (also after the window evicted the discontinuity)", async () => {
    fx = await startHls();
    const info = infoOf(configs);
    // short: nothing evicted; the follower joins after the first discontinuity (msn 2), at msn 3
    const { rig, fol } = twoRenditionRun({ count: 240, jumps: [{ atIndex: 100, by: 500 }, { atIndex: 175, by: 500 }], joinIndex: 125 });
    const out = fx.store.output(CID, SID);
    const ro = out.addRendition({ role: "transcode", targetBitrate: 800_000 });
    expect(ro.id).toBe("1");
    replay(out, rig.primary.rec.events.filter((e) => e.e !== "end"), info);
    replay(ro, fol.rec.events.filter((e) => e.e !== "end"), info);
    const p = (await get(fx.base, live(PL))).text;
    const f = (await get(fx.base, r(1, PL))).text;
    expect(tagValue(p, "#EXT-X-MEDIA-SEQUENCE")).toBe("0");
    expect(tagValue(p, "#EXT-X-DISCONTINUITY-SEQUENCE")).toBe("0");
    expect(tagValue(f, "#EXT-X-MEDIA-SEQUENCE")).toBe("3");
    expect(tagValue(f, "#EXT-X-DISCONTINUITY-SEQUENCE")).toBe("1"); // discBefore of its first segment: msn 2 is a discontinuity
    const pe = new Map(effectiveDiscontinuities(p));
    const fe = effectiveDiscontinuities(f);
    expect(fe.map(([msn]) => msn)).toEqual([3, 4, 5]);
    for (const [msn, d] of fe) expect(pe.get(msn), `msn ${msn}`).toBe(d);
    expect(fe.map(([, d]) => d)).toEqual([1, 2, 2]);
  });

  it("long stream: both windows evict and end with the same MEDIA-SEQUENCE and DISCONTINUITY-SEQUENCE", async () => {
    fx = await startHls();
    const info = infoOf(configs);
    const { rig, fol } = twoRenditionRun({ count: 700, jumps: [{ atIndex: 100, by: 500 }, { atIndex: 175, by: 500 }], joinIndex: 125 });
    const out = fx.store.output(CID, SID);
    const ro = out.addRendition({ role: "transcode" });
    replay(out, rig.primary.rec.events.filter((e) => e.e !== "end"), info);
    replay(ro, fol.rec.events.filter((e) => e.e !== "end"), info);
    const p = (await get(fx.base, live(PL))).text;
    const f = (await get(fx.base, r(1, PL))).text;
    expect(Number(tagValue(p, "#EXT-X-MEDIA-SEQUENCE"))).toBeGreaterThan(3); // the first segments are gone
    expect(tagValue(f, "#EXT-X-MEDIA-SEQUENCE")).toBe(tagValue(p, "#EXT-X-MEDIA-SEQUENCE"));
    expect(tagValue(f, "#EXT-X-DISCONTINUITY-SEQUENCE")).toBe(tagValue(p, "#EXT-X-DISCONTINUITY-SEQUENCE"));
    expect(tagValue(p, "#EXT-X-DISCONTINUITY-SEQUENCE")).toBe("2");
    expect(effectiveDiscontinuities(f)).toEqual(effectiveDiscontinuities(p));
  });
});

describe("V6 HTTP: gaps (D13)", () => {
  async function gapRun(): Promise<{ rig: Rig; fol: ReturnType<Rig["addFollower"]>; ro: ReturnType<ReturnType<HlsFixture["store"]["output"]>["addRendition"]>; firstGap: number }> {
    fx = await startHls();
    const info = infoOf(configs);
    const { rig, fol } = twoRenditionRun({ count: 200, jumps: [], outage: [2700] });
    const out = fx.store.output(CID, SID);
    const ro = out.addRendition({ role: "transcode" });
    replay(out, rig.primary.rec.events.filter((e) => e.e !== "end"), info);
    const firstGap = fol.rec.events.findIndex((e) => e.e === "part" && e.gap === true);
    expect(firstGap).toBeGreaterThan(0);
    // up to and including the first gap part: in outage
    replay(ro, fol.rec.events, info, 0, firstGap + 1);
    return { rig, fol, ro, firstGap };
  }

  it("a gap part is EXT-X-PART ... GAP=YES and there is no preload hint while in outage", async () => {
    const { fol, firstGap } = await gapRun();
    const mid = (await get(fx!.base, r(1, PL))).text;
    expect(mid).toMatch(/^#EXT-X-PART:DURATION=[0-9.]+,URI="part-1\.\d+\.m4s",GAP=YES$/m);
    expect(mid).not.toContain("EXT-X-PRELOAD-HINT");
    expect(mid).not.toContain("ENDLIST");
    // the follower sent hints before the outage, none after: the store invents none
    expect(fol.rec.events.slice(firstGap).some((e) => e.e === "hint")).toBe(false);
  });

  it("a segment with any gap part has #EXT-X-GAP right before its EXTINF; its segment and gap part URIs answer 404 no-store", async () => {
    const { fol, ro, firstGap } = await gapRun();
    replay(ro, fol.rec.events, infoOf(configs), firstGap + 1);
    const text = (await get(fx!.base, r(1, PL))).text;
    const l = lines(text);
    const extinf = l.flatMap((x, i) => (x.startsWith("#EXTINF:") ? [i] : []));
    expect(extinf).toHaveLength(4);
    expect(extinf.map((i) => l[i - 1] === "#EXT-X-GAP")).toEqual([false, true, true, true]);
    // GAP tags occur nowhere else, and nowhere in the primary
    expect(l.filter((x) => x === "#EXT-X-GAP")).toHaveLength(3);
    expect((await get(fx!.base, live(PL))).text).not.toMatch(/GAP/);
    // gap segment: the segment URI after the last part line; segments 1..3 are gaps, 0 is media
    expect((await get(fx!.base, r(1, "seg-0.m4s"))).status).toBe(200);
    for (const msn of [1, 2, 3]) {
      const s = await get(fx!.base, r(1, `seg-${msn}.m4s`));
      expect(s.status, `seg-${msn}`).toBe(404);
      expect(s.headers.get("cache-control")).toBe("no-store");
    }
    // every gap part answers 404 no-store, every media part 200 (segment 1 has both)
    let gaps = 0;
    let media = 0;
    for (const x of l.filter((y) => y.startsWith("#EXT-X-PART:"))) {
      const uri = /URI="([^"]+)"/.exec(x)![1]!;
      const res = await get(fx!.base, r(1, uri));
      if (x.includes("GAP=YES")) {
        gaps++;
        expect(res.status, uri).toBe(404);
        expect(res.headers.get("cache-control"), uri).toBe("no-store");
      } else {
        media++;
        expect(res.status, uri).toBe(200);
      }
    }
    expect(gaps).toBeGreaterThan(3);
    expect(media).toBeGreaterThan(4);
    // the init and the primary's media are unaffected
    expect((await get(fx!.base, r(1, "init-0.mp4"))).status).toBe(200);
    expect((await get(fx!.base, live("seg-1.m4s"))).status).toBe(200);
  });

  it("a held request for a part that becomes a gap part gets 404 no-store at once; a held request for a media part is served", async () => {
    fx = await startHls({ holdTimeoutMs: 20000 });
    const f = fx;
    const out = f.store.output(CID, SID);
    new Producer(out).upTo(1);
    const ro = out.addRendition({ role: "transcode" });
    const p = new Producer(ro);
    p.init(0);
    p.segmentStart(0);
    p.part(0, 0);
    p.hint(0, 1);
    const asked = (file: string): { promise: Promise<Awaited<ReturnType<typeof get>>> } => {
      const promise = get(f.base, r(1, file));
      return { promise };
    };
    const a = asked("part-0.1.m4s");
    await waitFor(() => f.http.heldRequests() === 1, 2000, "held");
    const t0 = Date.now();
    ro.part({ msn: 0, index: 1, durationSec: 0.5, independent: false, bytes: Buffer.alloc(0), gap: true });
    const res = await a.promise;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    // a held request for a media part still works
    ro.hint({ msn: 0, index: 2 });
    const b = asked("part-0.2.m4s");
    await waitFor(() => f.http.heldRequests() === 1, 2000, "held again");
    p.part(0, 2);
    expect((await b.promise).status).toBe(200);
    // a gap part is never held: a request for a gap part that is not the hint is 404 at once
    expect((await get(f.base, r(1, "part-0.1.m4s"))).status).toBe(404);
  });
});

describe("V6 HTTP: removal (D12)", () => {
  it("releases a held playlist request (ENDLIST) and a held part request (404) at once; the rendition leaves master.m3u8 but its media stays readable", async () => {
    fx = await startHls({ holdTimeoutMs: 20000 });
    const f = fx;
    const out = f.store.output(CID, SID);
    const pp = new Producer(out);
    pp.upTo(2);
    const ro = out.addRendition({ role: "transcode", targetBitrate: 500_000 });
    const p = new Producer(ro);
    p.upTo(1); // r1: segment 0 complete, segment 1 open with its hint (1, 0)
    p.part(1, 0);
    p.hint(1, 1);
    expect((await get(f.base, live("master.m3u8"))).text.match(/#EXT-X-STREAM-INF/g)).toHaveLength(2);

    const held = (path: string): Promise<Awaited<ReturnType<typeof get>>> => get(f.base, path);
    const n0 = f.http.heldRequests();
    const pl = held(r(1, `${PL}?_HLS_msn=1&_HLS_part=3`));
    const pt = held(r(1, "part-1.1.m4s"));
    const other = held(live(`${PL}?_HLS_msn=2`)); // the primary: stays held
    await waitFor(() => f.http.heldRequests() === n0 + 3, 2000, "three held");
    const t0 = Date.now();
    ro.end();
    const [a, b] = await Promise.all([pl, pt]);
    expect(Date.now() - t0).toBeLessThan(1000); // the hold timeout is 20 s
    expect(a.status).toBe(200);
    expect(lines(a.text).at(-1)).toBe("#EXT-X-ENDLIST");
    expect(a.text).not.toContain("PRELOAD-HINT");
    expect(a.text).toContain("seg-1.m4s"); // the open segment was completed by the removal
    expect(b.status).toBe(404);
    expect(b.headers.get("cache-control")).toBe("no-store");
    expect(f.http.heldRequests()).toBe(1); // the primary's request is not affected

    // gone from master.m3u8, still readable
    const master = (await get(f.base, live("master.m3u8"))).text;
    expect(master.match(/#EXT-X-STREAM-INF/g)).toHaveLength(1);
    expect(master).not.toContain("r1/");
    const pl2 = await get(f.base, r(1, PL));
    expect(pl2.status).toBe(200);
    expect(lines(pl2.text).at(-1)).toBe("#EXT-X-ENDLIST");
    for (const file of ["init-0.mp4", "seg-0.m4s", "seg-1.m4s", "part-0.0.m4s", "part-1.0.m4s"]) expect((await get(f.base, r(1, file))).status, file).toBe(200);
    // later feeding of the removed rendition is ignored; removing again is a no-op
    p.part(1, 1);
    expect((await get(f.base, r(1, "part-1.1.m4s"))).status).toBe(404);
    expect(f.store.removeRendition(CID, "1")).toBe(false);
    expect(f.store.removeRendition(CID, "0")).toBe(false);
    expect(f.store.removeRendition(CID, "9")).toBe(false);
    // the primary goes on and ends with its own request
    pp.complete(2, 4, { last: true });
    expect((await other).status).toBe(200);
    // the connection's end does not touch the removed rendition's playlist (still one ENDLIST, no extra segment)
    out.end();
    expect((await get(f.base, r(1, PL))).text).toBe(pl2.text);
  });

  it("store.removeRendition(cid, id) does the same as the rendition's end()", async () => {
    fx = await startHls({ holdTimeoutMs: 20000 });
    const f = fx;
    const out = f.store.output(CID, SID);
    new Producer(out).upTo(1);
    const ro = out.addRendition({ role: "compat" });
    const p = new Producer(ro);
    p.upTo(1);
    p.part(1, 0);
    p.hint(1, 1);
    const pt = get(f.base, r(1, "part-1.1.m4s"));
    await waitFor(() => f.http.heldRequests() === 1, 2000, "held");
    expect(f.store.removeRendition(CID, ro.id)).toBe(true);
    expect((await pt).status).toBe(404);
    expect(f.store.get(CID)!.masterEntries().map((e) => e.dir)).toEqual([""]);
  });

  it("a rendition that never announced a segment can be removed silently and is never served", async () => {
    fx = await startHls();
    const out = fx.store.output(CID, SID);
    new Producer(out).upTo(1);
    const ro = out.addRendition({ role: "transcode" });
    ro.init(0, Buffer.from("x"), infoOf(configs));
    ro.end();
    expect((await get(fx.base, r(1, PL))).status).toBe(404);
    expect((await get(fx.base, r(1, "init-0.mp4"))).status).toBe(404);
    expect(fx.store.snapshot(CID)!.renditions.map((x) => x.id)).toEqual(["0"]);
  });
});

describe("V6 HTTP: master.m3u8 (D12)", () => {
  const info = (codecs: string, width: number, height: number) => ({ codecs, width, height, channels: 2, sampleRate: 48000 });
  /** A segment of `msn` with parts of the given byte sizes (0.5 s each) and, when `complete`, its end with `frameRate`. */
  function seg(out: PipelineOutput, msn: number, sizes: number[], o: { complete?: boolean; frameRate?: number; gap?: boolean } = {}): void {
    out.segmentStart({ msn, initVersion: 0, discontinuity: false, programDateTime: Date.UTC(2026, 0, 1, 0, 0, msn) });
    sizes.forEach((n, i) => out.part({ msn, index: i, durationSec: 0.5, independent: i === 0, bytes: Buffer.alloc(n), ...(o.gap ? { gap: true as const } : {}) }));
    if (o.complete) out.segmentEnd({ msn, durationSec: sizes.length * 0.5, frameRate: o.frameRate ?? 0, ...(o.gap ? { gap: true as const } : {}) });
  }

  it("BANDWIDTH: highest complete segment, else the target, else the emitted parts; CODECS, RESOLUTION, FRAME-RATE; relative URIs; cache headers", async () => {
    fx = await startHls();
    const f = fx;
    expect((await get(f.base, live("master.m3u8"))).status).toBe(404); // no output yet
    const out = f.store.output(CID, SID);
    out.init(0, Buffer.from("i"), info("avc1.640028,mp4a.40.2", 1920, 1080));
    expect((await get(f.base, live("master.m3u8"))).status).toBe(404); // an init alone is no output
    seg(out, 0, [10000, 5000], { complete: true, frameRate: 29.97 }); // 15000 B in 1 s = 120000
    seg(out, 1, [30000, 20000], { complete: true, frameRate: 30 }); //  50000 B in 1 s = 400000
    seg(out, 2, [100]); // open
    const a = out.addRendition({ role: "transcode", targetBitrate: 800_000 });
    a.init(0, Buffer.from("i"), info("avc1.4d401f,mp4a.40.2", 1280, 720));
    seg(a, 0, [1000]); // no complete segment: the target
    const b = out.addRendition({ role: "track", track: 1 });
    b.init(0, Buffer.from("i"), info("avc1.42c01e,mp4a.40.2", 640, 360));
    seg(b, 0, [1000, 1000]); // no target, no complete segment: (2000 B * 8) / 1 s = 16000
    const c = out.addRendition({ role: "compat", targetBitrate: 6_000_000 });
    c.init(0, Buffer.from("i"), info("avc1.640028,mp4a.40.2", 1920, 1080));
    seg(c, 0, [1000, 1000], { complete: true, frameRate: 25 }); // 2000 B in 1 s = 16000: a complete segment beats the target
    const d = out.addRendition({ role: "transcode" });
    d.init(0, Buffer.from("i"), info("avc1.42c00d,mp4a.40.2", 320, 180));
    seg(d, 0, [0, 0], { gap: true }); // gap parts only, no target: no bandwidth, not listed
    const res = await get(f.base, live("master.m3u8"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.text).toBe(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:6",
        "#EXT-X-INDEPENDENT-SEGMENTS",
        '#EXT-X-STREAM-INF:BANDWIDTH=400000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080,FRAME-RATE=30.000',
        "llhls.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=1280x720',
        "r1/llhls.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=16000,CODECS="avc1.42c01e,mp4a.40.2",RESOLUTION=640x360',
        "r2/llhls.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=16000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080,FRAME-RATE=25.000',
        "r3/llhls.m3u8",
        "",
      ].join("\n"),
    );
    // the renderer is what the store's entries produce; a prefix goes before every URI
    expect(renderMaster(f.store.get(CID)!.masterEntries(), "http://m/")).toContain("\nhttp://m/r3/llhls.m3u8\n");
    // r4 (d) has no playlist problem: it is served, just not listed
    expect((await get(f.base, r(4, PL))).status).toBe(200);
    // a rendition that has output later joins the list; after the connection ended the non-removed ones stay listed
    seg(d, 1, [4000, 4000], { complete: true });
    out.end();
    const after = (await get(f.base, live("master.m3u8"))).text;
    expect(after.match(/#EXT-X-STREAM-INF/g)).toHaveLength(5);
    expect(after).toContain('BANDWIDTH=64000,CODECS="avc1.42c00d,mp4a.40.2",RESOLUTION=320x180\nr4/llhls.m3u8');
    // master is only at the connection level, and the codec of a later init is used
    expect((await get(f.base, r(1, "master.m3u8"))).status).toBe(404);
    expect((await get(f.base, `/live/unknown/master.m3u8`)).status).toBe(404);
  });
});

describe("V6 HTTP: paths", () => {
  it("r0/ is 404 (no alias); unknown, non-canonical and not yet started renditions are 404; rendition paths serve their own media", async () => {
    fx = await startHls();
    const f = fx;
    const out = f.store.output(CID, SID);
    new Producer(out).upTo(1);
    const ro = out.addRendition({ role: "transcode" });
    const p = new Producer(ro, 0.5);
    p.init(0);
    for (const path of [r(0, PL), r(0, "init-0.mp4"), r(0, "part-0.0.m4s"), r(0, "seg-0.m4s"), r(1, PL), r(1, "init-0.mp4"), r(1, "part-0.0.m4s")]) {
      const res = await get(f.base, path);
      expect(res.status, path).toBe(404); // r1 has no segment yet
      expect(res.headers.get("cache-control"), path).toBe("no-store");
    }
    p.segmentStart(0);
    p.part(0, 0);
    expect((await get(f.base, r(1, PL))).status).toBe(200);
    expect((await get(f.base, r(1, "part-0.0.m4s"))).body.equals(bytesOf(0, 0))).toBe(true);
    expect((await get(f.base, r(1, "init-0.mp4"))).body.toString()).toBe("INIT-0");
    for (const path of [r(0, PL), r("01", PL), r(2, PL), `/live/${CID}/r1`, `/live/${CID}/r/${PL}`, `/live/${CID}/r1/r1/${PL}`]) expect((await get(f.base, path)).status, path).toBe(404);
    // the primary is unchanged at its own path
    expect((await get(f.base, live(PL))).status).toBe(200);
    await tick(1);
  });

  it("renditions are numbered in creation order, whatever order they announce their first segment", async () => {
    fx = await startHls();
    const out = fx.store.output(CID, SID);
    new Producer(out).upTo(1);
    const a = out.addRendition({ role: "transcode" });
    const b = out.addRendition({ role: "transcode" });
    expect([a.id, b.id]).toEqual(["1", "2"]);
    const pb = new Producer(b);
    pb.init(0);
    pb.segmentStart(0);
    const pa = new Producer(a);
    pa.init(0);
    pa.segmentStart(0);
    expect(fx.store.snapshot(CID)!.renditions.map((x) => x.id)).toEqual(["0", "1", "2"]);
  });
});

describe("V6 HTTP: connection end", () => {
  it("ends every rendition: ENDLIST on each, held requests of each released", async () => {
    fx = await startHls({ holdTimeoutMs: 20000 });
    const f = fx;
    const out = f.store.output(CID, SID);
    new Producer(out).upTo(1);
    const ro = out.addRendition({ role: "transcode" });
    const p = new Producer(ro);
    p.upTo(1);
    p.part(1, 0);
    p.hint(1, 1);
    const pl = get(f.base, r(1, `${PL}?_HLS_msn=3`));
    const pt = get(f.base, r(1, "part-1.1.m4s"));
    await waitFor(() => f.http.heldRequests() === 2, 2000, "held");
    out.end();
    const [a, b] = await Promise.all([pl, pt]);
    expect(lines(a.text).at(-1)).toBe("#EXT-X-ENDLIST");
    expect(b.status).toBe(404);
    expect(b.headers.get("cache-control")).toBe("no-store");
    expect(lines((await get(f.base, live(PL))).text).at(-1)).toBe("#EXT-X-ENDLIST");
    // events after the connection ended are ignored
    p.part(1, 1);
    expect((await get(f.base, r(1, "part-1.1.m4s"))).status).toBe(404);
    const late = f.store.output(CID, SID).addRendition({ role: "track" });
    expect(late.id).toBe("");
  });
});
