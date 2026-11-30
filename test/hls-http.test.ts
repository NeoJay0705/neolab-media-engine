import { afterEach, describe, expect, it } from "vitest";
import { bytesOf, CID, get, lines, Producer, SID, startHls, tick, type HlsFixture, type Res } from "./helpers/hls.js";
import { waitFor } from "./helpers/harness.js";

let fx: HlsFixture | undefined;
afterEach(async () => {
  await fx?.stop();
  fx = undefined;
});

async function setup(hls: Record<string, number> = {}): Promise<{ f: HlsFixture; p: Producer; url: (f: string) => string }> {
  fx = await startHls(hls);
  const p = new Producer(fx.store.output(CID, SID));
  return { f: fx, p, url: (file) => `/live/${CID}/${file}` };
}

const PL = "llhls.m3u8";
const ACAO = "access-control-allow-origin";

/** Starts a request and returns its promise, once the server holds it. */
async function held(f: HlsFixture, path: string, init: RequestInit = {}): Promise<{ promise: Promise<Res> }> {
  const before = f.http.heldRequests();
  const p = get(f.base, path, init);
  await waitFor(() => f.http.heldRequests() === before + 1, 2000, "request held");
  return { promise: p };
}

const extinfs = (t: string): number[] => lines(t).filter((l) => l.startsWith("#EXTINF:")).map((l) => parseFloat(l.slice(8)));

describe("V3 playlist rendering", () => {
  it("tags and values, relative URIs, INDEPENDENT, preload hint", async () => {
    const { f, p, url } = await setup();
    p.upTo(2);
    p.part(2, 0);
    p.hint(2, 1);
    const r = await get(f.base, url(PL));
    expect(r.status).toBe(200);
    const l = lines(r.text);
    expect(l[0]).toBe("#EXTM3U");
    expect(l).toContain("#EXT-X-VERSION:6");
    expect(l).toContain("#EXT-X-TARGETDURATION:4");
    expect(l).toContain("#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.50000"); // 3 x PART-TARGET
    expect(l).toContain("#EXT-X-PART-INF:PART-TARGET=0.50000");
    expect(l).toContain("#EXT-X-MEDIA-SEQUENCE:0");
    expect(l).toContain("#EXT-X-DISCONTINUITY-SEQUENCE:0");
    expect(l.filter((x) => x.startsWith("#EXT-X-VERSION"))).toHaveLength(1);
    expect(l[l.indexOf("#EXT-X-VERSION:6") + 1]).toBe("#EXT-X-INDEPENDENT-SEGMENTS"); // R5.1
    expect(l.filter((x) => x === "#EXT-X-INDEPENDENT-SEGMENTS")).toHaveLength(1);
    // MAP and PROGRAM-DATE-TIME precede the first part of the first segment
    const iMap = l.indexOf('#EXT-X-MAP:URI="init-0.mp4"');
    const iPdt = l.indexOf("#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00.000Z");
    const iPart = l.findIndex((x) => x.startsWith("#EXT-X-PART:"));
    expect(iMap).toBeGreaterThan(0);
    expect(iPdt).toBeGreaterThan(iMap);
    expect(iPart).toBeGreaterThan(iPdt);
    expect(l.filter((x) => x.startsWith("#EXT-X-MAP"))).toHaveLength(1);
    expect(l.filter((x) => x.startsWith("#EXT-X-PROGRAM-DATE-TIME"))).toHaveLength(1);
    expect(l.filter((x) => x === "#EXT-X-DISCONTINUITY")).toHaveLength(0);
    // parts of segment 0 and the first part of the open segment 2
    expect(l).toContain('#EXT-X-PART:DURATION=0.50000,URI="part-0.0.m4s",INDEPENDENT=YES');
    expect(l).toContain('#EXT-X-PART:DURATION=0.50000,URI="part-0.1.m4s"');
    expect(l).toContain('#EXT-X-PART:DURATION=0.50000,URI="part-2.0.m4s",INDEPENDENT=YES');
    expect(l.filter((x) => x.includes("INDEPENDENT=YES")).length).toBe(3); // only the first part of each segment
    expect(l).toContain("#EXTINF:2.00000,");
    expect(l).toContain("seg-0.m4s");
    expect(l).toContain("seg-1.m4s");
    expect(l).not.toContain("seg-2.m4s"); // open: no EXTINF / URI yet
    // the hint is the next part and is the last line
    expect(l.at(-1)).toBe('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part-2.1.m4s"');
    expect(l.filter((x) => x.startsWith("#EXT-X-PRELOAD-HINT"))).toHaveLength(1);
    expect(l).not.toContain("#EXT-X-ENDLIST");
    // relative URIs only
    const uris = [...r.text.matchAll(/URI="([^"]*)"/g)].map((m) => m[1]!);
    const bare = l.filter((x) => !x.startsWith("#"));
    expect(uris.length + bare.length).toBeGreaterThan(5);
    for (const u of [...uris, ...bare]) expect(u).toMatch(/^(init-\d+\.mp4|seg-\d+\.m4s|part-\d+\.\d+\.m4s)$/);
    expect(r.text).not.toMatch(/https?:|\/\//);
  });

  it("an open segment without parts yet shows the hint of its part 0", async () => {
    const { f, p, url } = await setup();
    p.upTo(1);
    const l = lines((await get(f.base, url(PL))).text);
    expect(l.at(-1)).toBe('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part-1.0.m4s"');
    expect(l.filter((x) => x.startsWith("#EXT-X-PART:"))).toHaveLength(4);
  });

  it("EXTINF rounded to an integer is <= TARGETDURATION", async () => {
    const { f, p, url } = await setup({ maxSegmentDurationSec: 4 });
    p.init(0);
    p.segmentStart(0);
    p.complete(0, 2, { durationSec: 4.4 }); // rounds to 4
    p.complete(1, 4, { durationSec: 3.97, last: true });
    const t = (await get(f.base, url(PL))).text;
    const td = Number(/#EXT-X-TARGETDURATION:(\d+)/.exec(t)![1]);
    const d = extinfs(t);
    expect(d).toEqual([4.4, 3.97]);
    for (const x of d) expect(Math.round(x)).toBeLessThanOrEqual(td);
  });

  it("a discontinuity renders DISCONTINUITY, a new MAP and PROGRAM-DATE-TIME before the first part of its segment", async () => {
    const { f, p, url } = await setup();
    p.init(0);
    p.segmentStart(0);
    p.init(1);
    p.complete(0, 4, { next: { initVersion: 1, discontinuity: true } });
    p.part(1, 0);
    const l = lines((await get(f.base, url(PL))).text);
    const iDisc = l.indexOf("#EXT-X-DISCONTINUITY");
    expect(iDisc).toBeGreaterThan(0);
    expect(l[iDisc + 1]).toBe('#EXT-X-MAP:URI="init-1.mp4"');
    expect(l[iDisc + 2]).toMatch(/^#EXT-X-PROGRAM-DATE-TIME:/);
    expect(l[iDisc + 3]).toMatch(/^#EXT-X-PART:.*part-1\.0\.m4s/);
    expect(l[iDisc - 1]).toBe("seg-0.m4s");
    expect((await get(f.base, url("init-1.mp4"))).body.toString()).toBe("INIT-1");
  });

  it("parts are listed only for segments within 3 x TARGETDURATION of the playlist end", async () => {
    const { f, p, url } = await setup({ maxSegmentDurationSec: 2, extraWindowSegments: 10 });
    p.upTo(6); // segments 0..5 complete (2 s each), 6 open
    const l = lines((await get(f.base, url(PL))).text);
    const partsOf = (m: number): number => l.filter((x) => x.startsWith("#EXT-X-PART:") && x.includes(`part-${m}.`)).length;
    // media after segment k: (5 - k) x 2 s; parts kept while <= 6 s
    expect([0, 1, 2, 3, 4, 5].map(partsOf)).toEqual([0, 0, 4, 4, 4, 4]);
    expect(l).toContain("seg-0.m4s"); // the segments themselves stay listed
  });
});

describe("V3 HTTP: headers (§6.5), methods, routing", () => {
  it("headers on every response kind", async () => {
    const { f, p, url } = await setup();
    p.upTo(1);
    p.part(1, 0);
    p.hint(1, 1);
    const check = (r: Res, status: number, ct: string | null, cc: string): void => {
      expect(r.status).toBe(status);
      if (ct !== null) expect(r.headers.get("content-type")).toBe(ct);
      expect(r.headers.get("cache-control")).toBe(cc);
      expect(r.headers.get(ACAO)).toBe("*");
    };
    const MP = "application/vnd.apple.mpegurl";
    check(await get(f.base, url(PL)), 200, MP, "no-cache");
    check(await get(f.base, url(`${PL}?_HLS_msn=0`)), 200, MP, "public, max-age=1");
    check(await get(f.base, url(`${PL}?_HLS_msn=1&_HLS_part=0`)), 200, MP, "public, max-age=1");
    const IMM = "public, max-age=31536000, immutable";
    check(await get(f.base, url("init-0.mp4")), 200, "video/mp4", IMM);
    check(await get(f.base, url("seg-0.m4s")), 200, "video/mp4", IMM);
    check(await get(f.base, url("part-0.1.m4s")), 200, "video/mp4", IMM);
    check(await get(f.base, url("master.m3u8")), 200, MP, "no-cache"); // P9 D12: the connection's master playlist
    // errors: no-store
    check(await get(f.base, url(`${PL}?_HLS_part=1`)), 400, null, "no-store");
    check(await get(f.base, url(`${PL}?_HLS_msn=99`)), 400, null, "no-store");
    check(await get(f.base, url("part-1.9.m4s")), 404, null, "no-store");
    check(await get(f.base, url("seg-1.m4s")), 404, null, "no-store");
    check(await get(f.base, "/live/nope/llhls.m3u8"), 404, null, "no-store");
    check(await get(f.base, "/live/nope/master.m3u8"), 404, null, "no-store");
    check(await get(f.base, `/live/${CID}/r0/${PL}`), 404, null, "no-store"); // rendition 0 is the primary at the connection's path only
    check(await get(f.base, `/live/${CID}/r1/${PL}`), 404, null, "no-store"); // no such rendition
    check(await get(f.base, "/elsewhere"), 404, null, "no-store");
    check(await get(f.base, url(PL), { method: "POST" }), 405, null, "no-store");
    check(await get(f.base, url(PL), { method: "DELETE" }), 405, null, "no-store");
    check(await get(f.base, url(`${PL}?_HLS_msn=2&_HLS_part=0`)), 503, null, "no-store"); // hold timeout (300 ms)
    expect((await get(f.base, url(PL), { method: "POST" })).headers.get("allow")).toBe("GET");
  });

  it("media bytes: part, segment = concatenation of its parts, init", async () => {
    const { f, p, url } = await setup();
    p.upTo(2);
    expect((await get(f.base, url("part-1.2.m4s"))).body).toEqual(bytesOf(1, 2));
    const seg = await get(f.base, url("seg-1.m4s"));
    expect(seg.body).toEqual(Buffer.concat([0, 1, 2, 3].map((i) => bytesOf(1, i))));
    expect((await get(f.base, url("init-0.mp4"))).body.toString()).toBe("INIT-0");
  });

  it("non-canonical or malformed media URLs are 404", async () => {
    const { f, p, url } = await setup();
    p.upTo(1);
    for (const file of ["seg-00.m4s", "seg-0.mp4", "part-0.m4s", "part-0.01.m4s", "init-.mp4", "init-1.mp4", "x/y", "seg--1.m4s", "llhls.m3u8x"]) {
      const r = await get(f.base, url(file));
      expect(r.status, file).toBe(404);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("unknown connection and a connection that has not announced a segment yet are 404", async () => {
    const { f, p, url } = await setup();
    expect((await get(f.base, "/live/other/llhls.m3u8")).status).toBe(404);
    p.init(0);
    expect((await get(f.base, url(PL))).status).toBe(404);
    expect((await get(f.base, url("init-0.mp4"))).status).toBe(404);
  });
});

describe("V3 blocking reload (§6.3)", () => {
  it("400 for invalid parameters, _HLS_part without _HLS_msn", async () => {
    const { f, p, url } = await setup();
    p.upTo(1);
    for (const q of ["_HLS_msn=abc", "_HLS_msn=-1", "_HLS_msn=1.5", "_HLS_msn=", "_HLS_msn=01", "_HLS_msn=1&_HLS_msn=2", "_HLS_msn=1&_HLS_part=x", "_HLS_msn=1&_HLS_part=-1", "_HLS_part=0"]) {
      const r = await get(f.base, url(`${PL}?${q}`));
      expect(r.status, q).toBe(400);
      expect(r.headers.get("cache-control"), q).toBe("no-store");
    }
    expect(f.http.heldRequests()).toBe(0);
  });

  it("400 when _HLS_msn is beyond last msn + 2 and when _HLS_part is beyond the Advance Part Limit (3 / 0.5 s = 6)", async () => {
    const { f, p, url } = await setup();
    p.upTo(1); // last listed msn = 1 (open), last part = (0,3)
    expect((await get(f.base, url(`${PL}?_HLS_msn=4`))).status).toBe(400);
    expect((await get(f.base, url(`${PL}?_HLS_msn=3&_HLS_part=0`))).status).toBe(503); // msn = last + 2 is accepted (held)
    // distance from (0,3) to (1,p) is at least p + 1 parts: 6 is at the limit, 7 is beyond it
    expect((await get(f.base, url(`${PL}?_HLS_msn=1&_HLS_part=7`))).status).toBe(400);
    expect((await get(f.base, url(`${PL}?_HLS_msn=1&_HLS_part=5`))).status).toBe(503);
    expect((await get(f.base, url(`${PL}?_HLS_msn=3`))).status).toBe(503);
  });

  it("Advance Part Limit is measured from the last produced part: a trailing request after the next segment started is answered at once", async () => {
    const { f, p, url } = await setup();
    p.init(0);
    p.segmentStart(0);
    p.complete(0, 10); // 10-part segment 0, then segment 1 started and hinted
    p.part(1, 0);
    p.hint(1, 1);
    const t0 = Date.now();
    const r = await get(f.base, url(`${PL}?_HLS_msn=0&_HLS_part=8`)); // already satisfied (0,8) < (0,9): not a 400
    expect(r.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(250);
    expect(r.headers.get("cache-control")).toBe("public, max-age=1");
    expect((await get(f.base, url(`${PL}?_HLS_msn=0&_HLS_part=9`))).status).toBe(200);
    expect((await get(f.base, url(`${PL}?_HLS_msn=1&_HLS_part=0`))).status).toBe(200);
    // far ahead in the next segment: from (1,0) to (1,8) is 8 parts > 6
    expect((await get(f.base, url(`${PL}?_HLS_msn=1&_HLS_part=8`))).status).toBe(400);
    // within the limit: held
    expect((await get(f.base, url(`${PL}?_HLS_msn=1&_HLS_part=6`))).status).toBe(503);
    expect(f.http.heldRequests()).toBe(0);
  });

  it("Advance Part Limit: next segment from a 10-part segment's last part", async () => {
    const { f, p, url } = await setup();
    p.init(0);
    p.segmentStart(0);
    for (let i = 0; i < 10; i++) {
      p.part(0, i);
      if (i < 9) p.hint(0, i + 1);
    }
    // last produced (0,9), segment 0 still open
    expect((await get(f.base, url(`${PL}?_HLS_msn=0&_HLS_part=8`))).status).toBe(200);
    expect((await get(f.base, url(`${PL}?_HLS_msn=0&_HLS_part=15`))).status).toBe(503); // 6 ahead: at the limit, held
    expect((await get(f.base, url(`${PL}?_HLS_msn=0&_HLS_part=16`))).status).toBe(400); // 7 ahead
    expect((await get(f.base, url(`${PL}?_HLS_msn=1&_HLS_part=7`))).status).toBe(400); // >= 8 parts ahead
  });

  it("_HLS_msn only: held until the segment is complete", async () => {
    const { f, p, url } = await setup();
    p.upTo(1);
    p.part(1, 0);
    p.hint(1, 1);
    const pending = await held(f, url(`${PL}?_HLS_msn=1`));
    p.part(1, 1);
    p.hint(1, 2);
    await tick();
    expect(f.http.heldRequests()).toBe(1); // parts alone do not complete the segment
    p.part(1, 2);
    p.hint(1, 3);
    p.part(1, 3);
    p.segmentEnd(1, 2);
    p.segmentStart(2);
    p.hint(2, 0);
    const r = await pending.promise;
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("public, max-age=1");
    expect(lines(r.text)).toContain("seg-1.m4s");
    expect(f.http.heldRequests()).toBe(0);
  });

  it("_HLS_msn only: an already complete segment is answered at once; an older msn too", async () => {
    const { f, p, url } = await setup();
    p.upTo(3);
    const t0 = Date.now();
    expect((await get(f.base, url(`${PL}?_HLS_msn=2`))).status).toBe(200);
    expect((await get(f.base, url(`${PL}?_HLS_msn=0`))).status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(250);
  });

  it("_HLS_msn + _HLS_part: held until that part exists; the playlist then lists it (and the new hint)", async () => {
    const { f, p, url } = await setup();
    p.upTo(1);
    p.part(1, 0);
    p.hint(1, 1);
    const pending = await held(f, url(`${PL}?_HLS_msn=1&_HLS_part=2`));
    p.part(1, 1);
    p.hint(1, 2);
    await tick();
    expect(f.http.heldRequests()).toBe(1);
    p.part(1, 2);
    p.hint(1, 3);
    const r = await pending.promise;
    expect(r.status).toBe(200);
    const l = lines(r.text);
    expect(l).toContain('#EXT-X-PART:DURATION=0.50000,URI="part-1.2.m4s"');
    expect(l.at(-1)).toBe('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part-1.3.m4s"'); // never a part without its following hint
  });

  it("a Part Index beyond the final part of a segment is treated as part 0 of the next segment (spec §6.2.5.2)", async () => {
    const { f, p, url } = await setup();
    p.upTo(1);
    p.part(1, 0);
    p.hint(1, 1);
    p.part(1, 1);
    p.hint(1, 2);
    const pending = await held(f, url(`${PL}?_HLS_msn=1&_HLS_part=3`));
    // segment 1 completes with only 2 parts; the hint is for (2,0)
    p.segmentEnd(1, 1);
    p.segmentStart(2);
    p.hint(2, 0);
    await tick(60);
    expect(f.http.heldRequests()).toBe(1); // spec: not released before (2,0) exists (design said: released at once)
    p.part(2, 0);
    p.hint(2, 1);
    const r = await pending.promise;
    expect(r.status).toBe(200);
    expect(lines(r.text)).toContain('#EXT-X-PART:DURATION=0.50000,URI="part-2.0.m4s",INDEPENDENT=YES');
    expect(lines(r.text)).toContain("seg-1.m4s");
  });

  it("a hinted part is held until produced, then served with immutable headers", async () => {
    const { f, p, url } = await setup();
    p.upTo(1);
    p.part(1, 0);
    p.hint(1, 1);
    const pending = await held(f, url("part-1.1.m4s"));
    p.part(1, 1);
    p.hint(1, 2);
    const r = await pending.promise;
    expect(r.status).toBe(200);
    expect(r.body).toEqual(bytesOf(1, 1));
    expect(r.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it("any other unknown part or segment is 404 (not the hint, not produced)", async () => {
    const { f, p, url } = await setup();
    p.upTo(1);
    p.part(1, 0);
    p.hint(1, 1);
    for (const file of ["part-1.2.m4s", "part-2.0.m4s", "part-9.9.m4s", "seg-1.m4s", "seg-7.m4s", "init-3.mp4"]) {
      expect((await get(f.base, url(file))).status, file).toBe(404);
    }
    expect(f.http.heldRequests()).toBe(0);
  });

  it("hold timeout: 503 no-store, waiter and timer removed", async () => {
    const { f, p, url } = await setup({ holdTimeoutMs: 150 });
    p.upTo(1);
    const t0 = Date.now();
    const r = await get(f.base, url(`${PL}?_HLS_msn=1&_HLS_part=0`));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(130);
    expect(r.status).toBe(503);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(f.http.heldRequests()).toBe(0);
    const r2 = await get(f.base, url("part-1.0.m4s")); // hinted, never produced
    expect(r2.status).toBe(503);
    expect(r2.headers.get("cache-control")).toBe("no-store");
    expect(f.http.heldRequests()).toBe(0);
  });

  it("the default hold timeout is 3 x TARGETDURATION when holdTimeoutMs is absent", async () => {
    const { f, p, url } = await setup({ holdTimeoutMs: 0, maxSegmentDurationSec: 1, segmentTargetMs: 1000 });
    expect(f.config.hls.holdTimeoutMs).toBeUndefined();
    p.upTo(1);
    const t0 = Date.now();
    const r = await get(f.base, url(`${PL}?_HLS_msn=1&_HLS_part=0`));
    const dt = Date.now() - t0;
    expect(r.status).toBe(503);
    expect(dt).toBeGreaterThanOrEqual(2900);
    expect(dt).toBeLessThan(4500);
  }, 10000);

  it("client disconnect removes the waiter", async () => {
    const { f, p, url } = await setup({ holdTimeoutMs: 20000 });
    p.upTo(1);
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const w1 = await held(f, url(`${PL}?_HLS_msn=1&_HLS_part=0`), { signal: ac1.signal });
    w1.promise.catch(() => undefined);
    const w2 = await held(f, url("part-1.0.m4s"), { signal: ac2.signal });
    w2.promise.catch(() => undefined);
    expect(f.http.heldRequests()).toBe(2);
    ac1.abort();
    await waitFor(() => f.http.heldRequests() === 1, 2000, "first waiter removed");
    ac2.abort();
    await waitFor(() => f.http.heldRequests() === 0, 2000, "second waiter removed");
    // the stream is unaffected
    p.part(1, 0);
    p.hint(1, 1);
    expect((await get(f.base, url(PL))).status).toBe(200);
  });

  it("_HLS_skip is ignored (CAN-SKIP-UNTIL is not advertised)", async () => {
    const { f, p, url } = await setup();
    p.upTo(2);
    const r = await get(f.base, url(`${PL}?_HLS_skip=YES`));
    expect(r.status).toBe(200);
    expect(r.text).not.toContain("EXT-X-SKIP");
    expect(r.text).not.toContain("CAN-SKIP-UNTIL");
    expect(r.headers.get("cache-control")).toBe("no-cache");
    expect(r.text).toBe((await get(f.base, url(PL))).text);
  });
});

describe("V3 window (§6.2)", () => {
  async function runWindow(extra: number): Promise<{ f: HlsFixture; p: Producer; url: (f: string) => string }> {
    const s = await setup({ maxSegmentDurationSec: 2, extraWindowSegments: extra }); // 3 x TD = 6 s = 3 segments of 2 s
    s.p.init(0);
    s.p.segmentStart(0);
    return s;
  }
  const plan = (m: number): { initVersion?: number; discontinuity?: boolean } => (m === 0 ? { initVersion: 1, discontinuity: true } : { initVersion: 1 });

  it("keeps >= 3 x TARGETDURATION of complete segments after every eviction; MEDIA-SEQUENCE, DISCONTINUITY-SEQUENCE and MAP stay consistent", async () => {
    const { f, p, url } = await runWindow(0);
    for (let m = 0; m < 9; m++) {
      if (m === 0) p.init(1);
      p.complete(m, 4, { next: plan(m) });
      const t = (await get(f.base, url(PL))).text;
      const l = lines(t);
      const d = extinfs(t);
      const sum = d.reduce((a, b) => a + b, 0);
      const first = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(t)![1]);
      const dseq = Number(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/.exec(t)![1]);
      if (m >= 2) expect(sum, `after segment ${m}`).toBeGreaterThanOrEqual(6); // fewer than 3 segments exist before that
      expect(sum - d[0]!, `after segment ${m}: nothing more could be evicted`).toBeLessThan(6);
      expect(first + d.length - 1).toBe(m); // contiguous; last complete segment is m
      expect(l.indexOf(`seg-${first}.m4s`)).toBeGreaterThan(0);
      // the active MAP precedes the first listed segment (and its parts)
      const iMap = l.findIndex((x) => x.startsWith("#EXT-X-MAP"));
      const iFirst = l.findIndex((x) => /^#EXT-X-PART:|^seg-/.test(x));
      expect(iMap).toBeGreaterThan(0);
      expect(iMap).toBeLessThan(iFirst);
      expect(l[iMap]).toBe(`#EXT-X-MAP:URI="init-${first >= 1 ? 1 : 0}.mp4"`);
      // segment 1 carries the only discontinuity; DISCONTINUITY-SEQUENCE counts it once it is evicted
      expect(dseq).toBe(first > 1 ? 1 : 0);
      expect(l.filter((x) => x === "#EXT-X-DISCONTINUITY")).toHaveLength(first <= 1 ? 1 : 0);
    }
    const t = (await get(f.base, url(PL))).text;
    expect(t).toContain("#EXT-X-MEDIA-SEQUENCE:6"); // 6,7,8 remain
    expect(extinfs(t)).toHaveLength(3);
  });

  it("extraWindowSegments keeps more segments", async () => {
    const { f, p, url } = await runWindow(2);
    for (let m = 0; m < 9; m++) {
      if (m === 0) p.init(1);
      p.complete(m, 4, { next: plan(m) });
    }
    const t = (await get(f.base, url(PL))).text;
    expect(t).toContain("#EXT-X-MEDIA-SEQUENCE:4"); // 4..8 = 3 + 2
    expect(extinfs(t)).toHaveLength(5);
  });

  it("nothing is evicted while the remaining segments would total < 3 x TARGETDURATION", async () => {
    const { f, p, url } = await runWindow(0);
    p.complete(0, 4); // 2 s
    p.complete(1, 4); // 4 s
    p.complete(2, 4); // 6 s: exactly 3 x TD, nothing evicted
    const t = (await get(f.base, url(PL))).text;
    expect(t).toContain("#EXT-X-MEDIA-SEQUENCE:0");
    expect(extinfs(t)).toHaveLength(3);
    p.complete(3, 4);
    expect((await get(f.base, url(PL))).text).toContain("#EXT-X-MEDIA-SEQUENCE:1");
  });

  it("evicted media stays downloadable for 3 x TARGETDURATION (spec §6.2.2), then 404; unused init versions are dropped", async () => {
    const { f, p, url } = await runWindow(0);
    for (let m = 0; m < 6; m++) {
      if (m === 0) p.init(1);
      p.complete(m, 4, { next: plan(m) });
    }
    // segment 0 was evicted (window 3..5), but is still served within the grace period
    expect((await get(f.base, url("part-0.0.m4s"))).status).toBe(200);
    expect((await get(f.base, url("seg-0.m4s"))).status).toBe(200);
    expect((await get(f.base, url("init-0.mp4"))).status).toBe(200);
    f.clock.now += 6000 + 1; // 3 x TD
    expect((await get(f.base, url("part-0.0.m4s"))).status).toBe(404);
    expect((await get(f.base, url("seg-0.m4s"))).status).toBe(404);
    expect((await get(f.base, url("part-3.0.m4s"))).status).toBe(200); // in the window
    p.complete(6, 4, { next: plan(6) }); // eviction runs: init-0 no longer referenced
    expect((await get(f.base, url("init-0.mp4"))).status).toBe(404);
    expect((await get(f.base, url("init-1.mp4"))).status).toBe(200);
  });
});

describe("V3 close behavior (§6.4) and retention", () => {
  it("held playlist requests get the final playlist, held part requests get 404 no-store; ENDLIST, no hint", async () => {
    const { f, p, url } = await setup({ holdTimeoutMs: 20000 });
    const out = f.store.output(CID, SID);
    p.upTo(1);
    p.part(1, 0);
    p.hint(1, 1);
    const a = await held(f, url(`${PL}?_HLS_msn=3`));
    const b = await held(f, url(`${PL}?_HLS_msn=1&_HLS_part=3`));
    const c = await held(f, url("part-1.1.m4s"));
    // final flush of the pipeline: the open segment is finalized, then end()
    p.segmentEnd(1, 0.5);
    out.end();
    const [ra, rb, rc] = await Promise.all([a.promise, b.promise, c.promise]);
    for (const r of [ra, rb]) {
      expect(r.status).toBe(200);
      const l = lines(r.text);
      expect(l.at(-1)).toBe("#EXT-X-ENDLIST");
      expect(r.text).not.toContain("EXT-X-PRELOAD-HINT");
      expect(l).toContain("seg-1.m4s");
    }
    expect(rc.status).toBe(404);
    expect(rc.headers.get("cache-control")).toBe("no-store");
    expect(f.http.heldRequests()).toBe(0);
    // afterwards: the directives are ignored (spec §6.2.5.2) and the output stays readable
    const late = await get(f.base, url(`${PL}?_HLS_msn=999&_HLS_part=5`));
    expect(late.status).toBe(200);
    expect(late.text).toBe(ra.text);
    expect((await get(f.base, url(`${PL}?_HLS_part=1`))).status).toBe(400);
    expect((await get(f.base, url("part-0.0.m4s"))).status).toBe(200);
    expect((await get(f.base, url("seg-1.m4s"))).status).toBe(200);
    expect((await get(f.base, url("part-1.1.m4s"))).status).toBe(404); // the hint was never produced
  });

  it("closed before ready: every request is 404 at once and the state is gone", async () => {
    const { f, p, url } = await setup();
    const out = f.store.output(CID, SID);
    p.init(0); // the pipeline emits nothing else before ready
    out.end();
    for (const file of [PL, "init-0.mp4", "seg-0.m4s", "part-0.0.m4s"]) {
      const r = await get(f.base, url(file));
      expect(r.status, file).toBe(404);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
    expect(f.store.size).toBe(0);
  });

  it("closed before ready: a held request cannot exist; closing with nothing at all is harmless", async () => {
    const { f } = await setup();
    f.store.output("never-started", SID).end();
    expect(f.store.size).toBe(0);
  });

  it("after retention the output returns 404 no-store, and the state is removed", async () => {
    const { f, p, url } = await setup({ retentionMs: 250 });
    const out = f.store.output(CID, SID);
    p.upTo(1);
    p.complete(1, 2, { last: true });
    out.end();
    expect((await get(f.base, url(PL))).status).toBe(200);
    await tick(120);
    expect((await get(f.base, url("part-1.0.m4s"))).status).toBe(200);
    await waitFor(() => f.store.size === 0, 3000, "retention expiry");
    for (const file of [PL, "init-0.mp4", "seg-0.m4s", "part-0.0.m4s"]) {
      const r = await get(f.base, url(file));
      expect(r.status, file).toBe(404);
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("two connections are isolated; ending one does not affect the other", async () => {
    const { f, p, url } = await setup();
    const p2 = new Producer(f.store.output("conn-2", SID));
    p.upTo(1);
    p2.upTo(1);
    f.store.output(CID, SID).end();
    expect((await get(f.base, url(PL))).text).toContain("#EXT-X-ENDLIST");
    const other = await get(f.base, `/live/conn-2/${PL}`);
    expect(other.text).not.toContain("#EXT-X-ENDLIST");
    p2.part(1, 0);
    expect((await get(f.base, `/live/conn-2/${PL}?_HLS_msn=1&_HLS_part=0`)).text).toContain("part-1.0.m4s");
  });
});
