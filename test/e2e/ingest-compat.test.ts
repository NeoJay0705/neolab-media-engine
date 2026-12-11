import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { waitPlaylist } from "../helpers/e2e.js";
import { usingEngineBin } from "../helpers/engine-cmd.js";
import { STREAM_KEY } from "../helpers/harness.js";
import { buildCompatPlan, replay } from "../helpers/ingest-compat.js";
import { ffmpegFlv, readFlv } from "../helpers/media.js";
import { Subscriber } from "../helpers/metadata.js";
import { cleanupProcesses, closers, dir, METADATA_SECRET, setup, waitEvent } from "../helpers/process.js";
import { RawRtmpClient } from "../helpers/rtmp-client.js";

/** Design P6 §6 V6: engine process + hls.js; digest handshake, AMF3 commands, aggregates, HE-AAC type 5, wrap, small step, config re-send, +60 s jump, jump back to 0. */

let browser: Browser | undefined;
const tmp = mkdtempSync(join(tmpdir(), "ingest-compat-"));

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});
afterEach(async () => {
  await browser?.close().catch(() => {});
  browser = undefined;
  await cleanupProcesses();
});

// The player page of this test exposes the hls.js instance and records the fragment changes (cc and start of the playing fragment).
const PAGE = `<!doctype html><html><body><video id="video" muted autoplay playsinline></video>
<script src="/hls.min.js"></script>
<script>
  var state = (window.__t = { fatal: [], errors: [], changes: [] });
  var hls = new Hls({ lowLatencyMode: true });
  hls.on(Hls.Events.ERROR, function (_e, d) { state.errors.push(d.type + "/" + d.details + (d.fatal ? " (fatal)" : "")); if (d.fatal) state.fatal.push(d.type + "/" + d.details); });
  hls.on(Hls.Events.FRAG_CHANGED, function (_e, d) { state.changes.push({ cc: d.frag.cc, start: d.frag.start, msn: d.frag.sn }); });
  hls.on(Hls.Events.MANIFEST_PARSED, function () { document.getElementById("video").play().catch(function () {}); });
  hls.loadSource(new URLSearchParams(location.search).get("src"));
  hls.attachMedia(document.getElementById("video"));
</script></body></html>`;

// A real (non-intercepted) origin: a route-fulfilled page gets an "unknown" address space and Chrome blocks its requests to the engine.
async function startPageServer(): Promise<{ port: number; close(): Promise<void> }> {
  const hlsJs = readFileSync(createRequire(import.meta.url).resolve("hls.js/dist/hls.min.js"));
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/hls.min.js")) res.writeHead(200, { "content-type": "text/javascript" }).end(hlsJs);
    else res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

declare global {
  interface Window {
    __t: { fatal: string[]; errors: string[]; changes: Array<{ cc: number; start: number; msn: number }> };
  }
}

it("V6: the engine process accepts a digest-handshake, AMF3, aggregate publish with HE-AAC type 5 and wrapped/jumping timestamps; two discontinuities, one init; hls.js plays past both", async () => {
  // Source: FFmpeg H.264 (320x240, 30 fps, keyframe every second) + AAC-LC 24 kHz stereo, 20 s.
  const flv = join(tmp, "source.flv");
  ffmpegFlv(flv, { size: "320x240", fps: 30, rate: 24000, seconds: 20, gop: 30, channels: 2 });
  const plan = buildCompatPlan(readFlv(flv), {
    backStepAtMs: 4000, backStepMs: 50, // small video step back (tolerance 100 ms)
    resendConfigAtMs: 7000, // after the wrap at 5 s
    jumpAtMs: 10000, jumpMs: 60000, // +60 s on both tracks
    restartAtMs: 15000, // both tracks back to 0
    aggFromMs: 3000, aggToMs: 12000, aggBatchMs: 200, // aggregates across the wrap, the config re-send and the first jump
  });

  // External engine (ENGINE_BIN): no `extraWindowSegments`; `windowSec` = 3 x TD + 40 x TD with TD = 12 (default maxSegmentDurationSec).
  const hls = usingEngineBin()
    ? { partTargetMs: 500, segmentTargetMs: 1000, windowSec: 3 * 12 + 40 * 12 }
    : { partTargetMs: 500, segmentTargetMs: 1000, extraWindowSegments: 40 };
  const env = await setup(undefined, { hls });
  const node = env.node;
  const sub = await Subscriber.open(node.control, { streamIds: ["stream-p2"] }, { token: METADATA_SECRET });
  await sub.waitFor(() => sub.snapshotEnded(), 5000, "snapshot_end");
  const srv = await startPageServer();
  closers.push(() => srv.close());

  // Digest handshake (scheme 8: the engine tries 772 first), AMF3 commands.
  const client = await RawRtmpClient.connect(node.rtmp);
  closers.push(async () => client.destroy());
  const hs = await client.handshakeDigest(8);
  expect(hs.s1, "S1 digest").toBe(true);
  expect(hs.s2, "S2 digest").toBe(true);
  expect(hs.s1Version, "digest S1 carries a non-zero version").not.toBe(0);
  client.amf3Commands = true;
  client.startPublish(STREAM_KEY);
  await client.until(() => client.onStatus() !== undefined, "publish status");
  expect(client.onStatus()).toMatchObject({ code: "NetStream.Publish.Start" });

  const started = performance.now();
  const replaying = replay(client, plan, 1);
  replaying.catch(() => {}); // observed below
  const ready = await waitEvent(env, (e) => e.type === "ready", "ready event");
  const cid = ready.connectionId as string;

  await waitPlaylist(node.mediaBase, cid, (t) => t.includes("#EXTINF:") && t.includes("#EXT-X-PRELOAD-HINT"));

  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${srv.port}/?src=${encodeURIComponent(`${node.mediaBase}/live/${cid}/llhls.m3u8`)}`);
  const time = (): Promise<number> => page.evaluate(() => (document.getElementById("video") as HTMLVideoElement).currentTime);

  const sent = await replaying.catch((e: Error) => {
    throw new Error(`${e.message}; engine: ${JSON.stringify(node.out().filter((l) => l.msg === "connection closed"))}`);
  });
  console.log(`replay: ${sent.plain} plain messages, ${sent.aggregates} aggregates in ${((performance.now() - started) / 1000).toFixed(1)} s`);
  expect(sent.aggregates).toBeGreaterThan(10);

  // No close: the engine kept the connection through wrap, step, re-sent configuration and both jumps.
  expect(client.closed).toBe(false);
  expect(node.out().filter((l) => l.msg === "connection closed")).toEqual([]);
  expect(env.receiver.events().filter((e) => e.type === "closed")).toEqual([]);

  // Media playlist: exactly two discontinuities, one init version.
  const pl = await (await fetch(`${node.mediaBase}/live/${cid}/llhls.m3u8`)).text();
  console.log(pl.split("\n").filter((l) => /DISCONTINUITY|EXT-X-MAP|MEDIA-SEQUENCE/.test(l)).join("\n"));
  expect(pl.match(/^#EXT-X-DISCONTINUITY$/gm)).toHaveLength(2);
  expect(pl).toContain("#EXT-X-MEDIA-SEQUENCE:0");
  expect([...new Set(pl.match(/^#EXT-X-MAP:URI="([^"]+)"/gm))]).toEqual(['#EXT-X-MAP:URI="init-0.mp4"']);

  // Metadata: one init (version 0) with mp4a.40.5; every discontinuity ever announced = 2, all on init version 0.
  await sub.waitFor(() => sub.ofType("segment_start").length >= 18, 5000, "segment_start messages");
  const streamMsg = sub.ofType("stream").find((m) => m["connectionId"] === cid);
  const inits = [...(streamMsg === undefined ? [] : (((streamMsg["renditions"] as Array<Record<string, unknown>>)[0]!)["inits"] as Array<Record<string, unknown>>)), ...sub.ofType("init").filter((m) => m["connectionId"] === cid)];
  expect(inits.map((i) => i["version"])).toEqual([0]);
  expect(inits[0]!["codecs"]).toMatch(/,mp4a\.40\.5$/);
  expect(inits[0]).toMatchObject({ channels: 2, sampleRate: 48000 });
  const starts = [...sub.ofType("segment_start"), ...(streamMsg === undefined ? [] : (((streamMsg["renditions"] as Array<Record<string, unknown>>)[0]!)["segments"] as Array<Record<string, unknown>>))].filter((m) => m["connectionId"] === undefined || m["connectionId"] === cid);
  expect(starts.filter((m) => m["discontinuity"] === true)).toHaveLength(2);
  expect(new Set(starts.map((m) => m["initVersion"]))).toEqual(new Set([0]));
  expect(sub.error).toBeUndefined();

  // hls.js: the fragment after the second discontinuity (cc 2) was played, and currentTime moved on beyond its start.
  await page.waitForFunction(() => window.__t.changes.some((c) => c.cc >= 2), undefined, { timeout: 30000 });
  const disc2 = await page.evaluate(() => window.__t.changes.find((c) => c.cc >= 2)!.start);
  await page.waitForFunction((p) => (document.getElementById("video") as HTMLVideoElement).currentTime > p + 1.5, disc2, { timeout: 30000 });
  const state = await page.evaluate(() => ({ ...window.__t, width: (document.getElementById("video") as HTMLVideoElement).videoWidth }));
  console.log(`hls.js: second discontinuity at ${disc2.toFixed(2)} s, currentTime ${(await time()).toFixed(2)} s, ccs played ${[...new Set(state.changes.map((c) => c.cc))].join(",")}, non-fatal errors: ${state.errors.join("; ") || "none"}`);
  expect(new Set(state.changes.map((c) => c.cc))).toEqual(new Set([0, 1, 2]));
  expect(state.width).toBe(320);
  expect(state.fatal).toEqual([]);
  expect(client.closed).toBe(false);

  client.destroy();
  await waitEvent(env, (e) => e.type === "closed", "closed event after the test client left");
}, 90000);
