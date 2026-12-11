import { spawn, spawnSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { startPlayerServer } from "../../examples/player/serve.mjs";
import { ffprobe, waitPlaylist } from "../helpers/e2e.js";
import { usingEngineBin } from "../helpers/engine-cmd.js";
import { killChildren, STREAM_KEY } from "../helpers/harness.js";
import { Subscriber } from "../helpers/metadata.js";
import { cleanupProcesses, closers, METADATA_SECRET, setup, waitEvent, type Env } from "../helpers/process.js";

/** Design P9 §6 V3: engine process + FFmpeg 6.1 Enhanced RTMP publish (HEVC hvc1, AV1 av01) with synthetic lavfi sources. */

let browser: Browser | undefined;
afterEach(async () => {
  await browser?.close().catch(() => {});
  browser = undefined;
  await cleanupProcesses();
  await killChildren();
});

const SIZE = "640x360";
/** External engine (ENGINE_BIN): no `extraWindowSegments`; `windowSec` = 3 x TD + 10 x TD with TD = 12 (default maxSegmentDurationSec). */
const HLS = usingEngineBin()
  ? { partTargetMs: 500, segmentTargetMs: 1000, windowSec: 3 * 12 + 10 * 12 }
  : { partTargetMs: 500, segmentTargetMs: 1000, extraWindowSegments: 10 };
/** HEVC / AV1 need a compatibility rendition unit: the real transcoder (`encoder: cpu`) encodes the compat H.264 rendition next to the passthrough primary. */
const TRANSCODE = { encoder: "cpu", maxEncoders: 4 };

/** Exact publish argv for FFmpeg: lavfi testsrc + sine, 30 fps, keyframe every 30 frames (1 s), AAC, enhanced FLV over RTMP. */
export function publishArgs(port: number, fourcc: "hvc1" | "av01", videoCodec: string[]): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-re",
    "-f", "lavfi", "-i", `testsrc=size=${SIZE}:rate=30`,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-pix_fmt", "yuv420p", ...videoCodec,
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-rtmp_enhanced_codecs", fourcc,
    "-f", "flv", `rtmp://127.0.0.1:${port}/live/${STREAM_KEY}`,
  ];
}

const HEVC = ["-c:v", "libx265", "-preset", "ultrafast", "-tune", "zerolatency", "-x265-params", "keyint=30:min-keyint=30:scenecut=0:log-level=error"];
const AV1 = ["-c:v", "libsvtav1", "-preset", "12", "-g", "30", "-svtav1-params", "scd=0:lp=2"];

async function publishAndWait(env: Env, fourcc: "hvc1" | "av01", video: string[]): Promise<{ cid: string; url: string; stderr: () => string; args: string[] }> {
  const args = publishArgs(env.node.rtmp, fourcc, video);
  console.log(`publish: ffmpeg ${args.join(" ")}`);
  const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
  closers.push(async () => void proc.kill("SIGKILL"));
  let err = "";
  proc.stderr.on("data", (d: Buffer) => (err += d.toString()));
  const ready = await waitEvent(env, (e) => e.type === "ready", "ready event", 30000);
  const cid = ready.connectionId as string;
  // At least two complete segments (each EXTINF line is a finished segment).
  await waitPlaylist(env.node.mediaBase, cid, (t) => (t.match(/^#EXTINF:/gm) ?? []).length >= 2, 30000, "2 complete segments");
  return { cid, url: `${env.node.mediaBase}/live/${cid}/llhls.m3u8`, stderr: () => err, args };
}

async function init(env: Env, cid: string): Promise<Record<string, unknown>> {
  const sub = await Subscriber.open(env.node.control, { streamIds: ["stream-p2"] }, { token: METADATA_SECRET });
  await sub.waitFor(() => sub.snapshotEnded(), 5000, "snapshot_end");
  const streamMsg = sub.ofType("stream").find((m) => m["connectionId"] === cid);
  const inits = [...(streamMsg === undefined ? [] : (((streamMsg["renditions"] as Array<Record<string, unknown>>)[0]!)["inits"] as Array<Record<string, unknown>>)), ...sub.ofType("init").filter((m) => m["connectionId"] === cid)];
  expect(inits.length).toBeGreaterThanOrEqual(1);
  return inits[0]!;
}

it("V3 HEVC: E-RTMP hvc1 publish; ffmpeg decodes the LL-HLS playlist without errors; init is hvc1 at the published resolution; codec string hvc1.*", async () => {
  const env = await setup(undefined, { hls: HLS, transcode: TRANSCODE });
  const p = await publishAndWait(env, "hvc1", HEVC);

  // The publish was accepted as enhanced HEVC: still publishing, no FFmpeg error output.
  expect(p.stderr()).not.toMatch(/error/i);

  const dec = spawnSync("ffmpeg", ["-hide_banner", "-v", "warning", "-i", p.url, "-t", "4", "-f", "null", "-"], { encoding: "utf8", timeout: 40000 });
  console.log(`ffmpeg decode of playlist: exit ${dec.status}, stderr: ${JSON.stringify(dec.stderr)}`);
  expect(dec.status).toBe(0);
  const errors = dec.stderr.split("\n").filter((l) => /error/i.test(l));
  expect(errors).toEqual([]);

  const pl = await (await fetch(p.url)).text();
  const mapUri = /^#EXT-X-MAP:URI="([^"]+)"/m.exec(pl)![1]!;
  for (const target of [`${env.node.mediaBase}/live/${p.cid}/${mapUri}`, p.url]) {
    const v = ffprobe(target).streams.find((s) => s.codec_type === "video")!;
    console.log(`ffprobe ${target}: codec_name=${v.codec_name} codec_tag_string=${v.codec_tag_string} ${v.width}x${v.height}`);
    expect(v).toMatchObject({ codec_name: "hevc", codec_tag_string: "hvc1", width: 640, height: 360 });
  }

  const i = await init(env, p.cid);
  console.log(`metadata init: ${JSON.stringify(i)}`);
  expect(i["codecs"]).toMatch(/^hvc1\.[^,]+,mp4a\.40\.2$/);
  expect(i).toMatchObject({ width: 640, height: 360 });
}, 60000);

it("V3 AV1: E-RTMP av01 publish; ffprobe shows av01; hls.js in Chromium plays it (currentTime advances, no fatal error); codec string av01.*", async () => {
  const env = await setup(undefined, { hls: HLS, transcode: TRANSCODE });
  const player = await startPlayerServer({ port: 0, host: "127.0.0.1" });
  closers.push(() => player.close());
  const p = await publishAndWait(env, "av01", AV1);
  expect(p.stderr()).not.toMatch(/error/i);

  const pl = await (await fetch(p.url)).text();
  const mapUri = /^#EXT-X-MAP:URI="([^"]+)"/m.exec(pl)![1]!;
  for (const target of [`${env.node.mediaBase}/live/${p.cid}/${mapUri}`, p.url]) {
    const v = ffprobe(target).streams.find((s) => s.codec_type === "video")!;
    console.log(`ffprobe ${target}: codec_name=${v.codec_name} codec_tag_string=${v.codec_tag_string} ${v.width}x${v.height}`);
    expect(v).toMatchObject({ codec_name: "av1", codec_tag_string: "av01", width: 640, height: 360 });
  }

  const i = await init(env, p.cid);
  console.log(`metadata init: ${JSON.stringify(i)}`);
  expect(i["codecs"]).toMatch(/^av01\.[^,]+,mp4a\.40\.2$/);

  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${player.port}/?src=${encodeURIComponent(p.url)}`);
  const time = (): Promise<number> => page.evaluate(() => (document.getElementById("video") as HTMLVideoElement).currentTime);
  await page.waitForFunction(() => (document.getElementById("video") as HTMLVideoElement).currentTime > 0, undefined, { timeout: 30000 });
  const t0 = await time();
  await page.waitForTimeout(5000);
  const t1 = await time();
  const s = await page.evaluate(() => ({ width: (document.getElementById("video") as HTMLVideoElement).videoWidth, height: (document.getElementById("video") as HTMLVideoElement).videoHeight, fatalErrors: window.__player.fatalErrors, partLoads: window.__player.partLoads }));
  console.log(`hls.js AV1: currentTime ${t0.toFixed(2)} -> ${t1.toFixed(2)} s, video ${s.width}x${s.height}, partLoads ${s.partLoads}, fatalErrors ${JSON.stringify(s.fatalErrors)}`);
  expect(t1 - t0).toBeGreaterThanOrEqual(3.5);
  expect(s).toMatchObject({ width: 640, height: 360, fatalErrors: [] });
}, 60000);

declare global {
  interface Window {
    __player: { fatalErrors: unknown[]; partLoads: number; latency: number | null };
  }
}
