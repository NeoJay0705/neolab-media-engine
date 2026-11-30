import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { playLevel, report, startHls } from "../helpers/hls-page.js";
import { startPlayerServer } from "../../examples/player/serve.mjs";
import { ffmpegFlv, readFlv } from "../helpers/media.js";
import { killChildren, waitFor } from "../helpers/harness.js";
import { parseProm } from "../helpers/prom.js";
import { RawRtmpClient } from "../helpers/rtmp-client.js";
import { cleanupProcesses, closers, setup, waitEvent, type Env } from "../helpers/process.js";
import { audioSourceMessages, buildAudioSource, publishMessages, type AudioPublisher, type AudioSource, type SourceAudio } from "../helpers/audio-source.js";
import {
  audioPeak, concatSegments, encoderPids, ent, fetchMedia, fetchText, HLS, LADDER_KEY, masterUrl, packetStats, parseMaster, probeAudioFile, probeVideo, publish, segmentStart, sleep, TRANSCODE, waitAsync, waitVariants,
  type MediaPl, type Variant,
} from "../helpers/transcode-e2e.js";

/**
 * Design P9 §6 V10 (P9c T8a): engine process with `transcode.encoder: "cpu"` and real FFmpeg; hook ladders; hls.js in Chromium and
 * ffprobe read the output. Every case logs its evidence lines (`V10 ...`).
 */

let browser: Browser | undefined;
afterEach(async () => {
  await browser?.close().catch(() => {});
  browser = undefined;
  await cleanupProcesses();
  await killChildren();
});

const start = async (ladder: unknown[], keyExtra: Record<string, unknown> = {}): Promise<Env> =>
  setup(undefined, { hls: HLS, transcode: TRANSCODE }, { [LADDER_KEY]: { streamId: "stream-v10", transcode: ladder }, ...keyExtra });

const ready = async (env: Env): Promise<string> =>
  (
    await waitEvent(env, (e) => e.type === "ready", "ready event", 30000).catch((e: unknown) => {
      console.log(env.node.out().filter((l) => l.level !== "debug" || l.msg === "ffmpeg").map((l) => JSON.stringify(l).slice(0, 600)).join("\n"));
      throw e;
    })
  ).connectionId as string;

/** A page with hls.js loaded (served by the example player's static server) and `window.__t` helpers. */
async function hlsPage(): Promise<Page> {
  const player = await startPlayerServer({ port: 0, host: "127.0.0.1" });
  closers.push(() => player.close());
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${player.port}/`);
  return page;
}

/** Segment start PTS (tfdt) per variant for the msns every playlist still has; compares them to the first variant's. */
async function startPtsByMsn(pls: MediaPl[]): Promise<Map<number, number[]>> {
  const common = pls[0]!.segs.map((s) => s.msn).filter((m) => pls.every((p) => p.segs.some((s) => s.msn === m && !s.gap)));
  const out = new Map<number, number[]>();
  for (const m of common) out.set(m, await Promise.all(pls.map((p) => segmentStart(p.segs.find((s) => s.msn === m)!.uri))));
  return out;
}

const bytesOf = (v: Variant): string => `${v.resolution} ${v.codecs} ${v.bandwidth}`;

it("V10-1: 1080p H.264+AAC with a 720/480/360 ladder: hls.js plays master.m3u8, a forced level switch plays every level; segment start PTS are equal across renditions per msn", async () => {
  const env = await start([ent(720, 2_500_000), ent(480, 1_200_000), ent(360, 700_000)]);
  const page = await hlsPage();
  const p = publish(env, { size: "1920x1080", fps: 30, gop: 30 });
  const cid = await ready(env);
  const variants = await waitVariants(env, cid, 4, 4, 45000);
  console.log(`V10-1 master variants: ${variants.map(bytesOf).join(" | ")}`);
  expect(variants.map((v) => v.resolution)).toEqual(expect.arrayContaining(["1920x1080", "1280x720", "854x480", "640x360"]));
  expect(variants.filter((v) => v.codecs.startsWith("avc1.")).length).toBe(4);
  expect(p.stderr()).toBe("");

  await startHls(page, masterUrl(env, cid));
  const lv = (await report(page)).levels;
  expect(lv).toHaveLength(4);
  // every level by force, in a mixed order (a switch up and down)
  const order = [0, 3, 1, 2];
  for (const i of order) await playLevel(page, i);
  const r = await report(page);
  console.log(`V10-1 hls.js levels played (FRAG_CHANGED per level index): ${JSON.stringify(r.played)}; levels ${JSON.stringify(r.levels.map((l) => `${l.index}:${l.height}p`))}; fatal ${JSON.stringify(r.fatal)}`);
  expect(r.fatal).toEqual([]);
  expect(Object.keys(r.played).filter((k) => r.played[k]! > 0).length).toBeGreaterThanOrEqual(2);
  for (const i of order) expect(r.played[String(i)]).toBeGreaterThan(0);

  // segment start PTS across renditions
  const pls = await Promise.all(variants.map((v) => fetchMedia(v.uri)));
  const byMsn = await startPtsByMsn(pls);
  expect(byMsn.size).toBeGreaterThanOrEqual(4);
  const lines: string[] = [];
  for (const [msn, pts] of byMsn) {
    lines.push(`msn ${msn}: ${pts.join(" / ")}`);
    expect(new Set(pts).size, `msn ${msn} tfdt ${pts.join(",")}`).toBe(1);
  }
  console.log(`V10-1 tfdt (90 kHz) of the segment start per msn, ${variants.length} renditions:\n  ${lines.join("\n  ")}`);
  const pdt = (m: number): (string | undefined)[] => pls.map((pl) => pl.segs.find((s) => s.msn === m)?.programDateTime);
  const first = [...byMsn.keys()][0]!;
  expect(new Set(pdt(first)).size).toBe(1);
  console.log(`V10-1 PROGRAM-DATE-TIME msn ${first}: ${pdt(first).join(" / ")}`);
  for (const pl of pls) expect(pl.segs.every((s) => !s.gap && !s.discontinuity)).toBe(true);
}, 120000);

it("V10-2: 60 fps source, a rendition capped at 30 fps: about 30 fps and a bit rate within 15 % of the target over at least 10 s", async () => {
  const TARGET = 1_000_000;
  const env = await start([ent(360, TARGET, 30)]);
  // noise keeps the encoder at its target (a flat test pattern would not reach it)
  const p = publish(env, {
    size: "1280x720", fps: 60, gop: 60, vf: "noise=alls=12:allf=t",
    video: ["-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-b:v", "6M", "-maxrate", "6M", "-bufsize", "6M", "-g", "60", "-keyint_min", "60", "-sc_threshold", "0"],
  });
  const cid = await ready(env);
  const variants = await waitVariants(env, cid, 2, 4, 45000);
  const transcoded = variants.find((v) => v.resolution === "640x360")!;
  console.log(`V10-2 variants: ${variants.map(bytesOf).join(" | ")}; frame rates ${variants.map((v) => v.frameRate)}`);
  // wait for >= 12 s of media after the first segments
  const pl = await waitAsync(async () => {
    const m = await fetchMedia(transcoded.uri);
    return m.segs.reduce((n, s) => n + s.duration, 0) >= 12 ? m : undefined;
  }, 40000, "12 s of media").catch((e: unknown) => {
    console.log(env.node.out().filter((l) => l.level !== "debug").map((l) => JSON.stringify(l).slice(0, 400)).join("\n"));
    throw e;
  });
  const segs = pl.segs.slice(2); // skip the encoder's start-up
  const file = await concatSegments(pl.maps[0]!, segs);
  const stats = packetStats(file);
  const fps = stats.frames / stats.seconds;
  const bitrate = (stats.bytes * 8) / stats.seconds;
  const ratio = (bitrate / TARGET - 1) * 100;
  console.log(`V10-2 30 fps cap: ${stats.frames} frames in ${stats.seconds.toFixed(2)} s = ${fps.toFixed(2)} fps; video payload ${(bitrate / 1000).toFixed(0)} kbit/s vs target ${TARGET / 1000} kbit/s = ${ratio >= 0 ? "+" : ""}${ratio.toFixed(1)} %; segments ${segs.map((s) => s.msn).join(",")}`);
  expect(stats.seconds).toBeGreaterThanOrEqual(9.99);
  expect(fps).toBeGreaterThan(29);
  expect(fps).toBeLessThan(31);
  expect(Math.abs(bitrate / TARGET - 1)).toBeLessThanOrEqual(0.15);
  const src = variants.find((v) => v.resolution === "1280x720")!;
  const srcStats = packetStats(await concatSegments((await fetchMedia(src.uri)).maps[0]!, (await fetchMedia(src.uri)).segs.slice(2, 8)));
  console.log(`V10-2 source rendition: ${(srcStats.frames / srcStats.seconds).toFixed(2)} fps`);
  expect(srcStats.frames / srcStats.seconds).toBeGreaterThan(58);
  expect(p.stderr()).toBe("");
}, 120000);

it("V10-3: 10-bit SDR HEVC source: a compatibility H.264 rendition exists, ffprobe shows yuv420p 8-bit H.264, hls.js plays it", async () => {
  const env = await start([]);
  const page = await hlsPage();
  const p = publish(env, {
    size: "1280x720", fps: 30, gop: 30, fourcc: "hvc1",
    video: ["-pix_fmt", "yuv420p10le", "-c:v", "libx265", "-preset", "ultrafast", "-tune", "zerolatency", "-x265-params", "keyint=30:min-keyint=30:scenecut=0:log-level=error"],
  });
  const cid = await ready(env);
  const variants = await waitVariants(env, cid, 2, 3, 45000);
  console.log(`V10-3 variants: ${variants.map(bytesOf).join(" | ")}`);
  const compat = variants.find((v) => v.codecs.startsWith("avc1."))!;
  const source = variants.find((v) => v.codecs.startsWith("hvc1."))!;
  expect(compat).toBeDefined();
  expect(source).toBeDefined();
  const src = probeVideo(source.uri);
  const out = probeVideo(compat.uri);
  console.log(`V10-3 ffprobe source: ${JSON.stringify(src)}`);
  console.log(`V10-3 ffprobe compat: codec_name=${out.codec_name} profile=${out.profile} pix_fmt=${out.pix_fmt} bits_per_raw_sample=${out.bits_per_raw_sample ?? "n/a"} ${out.width}x${out.height}`);
  expect(src).toMatchObject({ codec_name: "hevc", pix_fmt: "yuv420p10le" });
  expect(out).toMatchObject({ codec_name: "h264", pix_fmt: "yuv420p", width: 1280, height: 720 });
  expect(Number(out.bits_per_raw_sample ?? 8)).toBe(8);
  await startHls(page, masterUrl(env, cid));
  const levels = (await report(page)).levels;
  console.log(`V10-3 hls.js levels: ${JSON.stringify(levels)}`);
  const idx = levels.findIndex((l) => l.codecs.includes("avc1"));
  expect(idx).toBeGreaterThanOrEqual(0);
  await playLevel(page, idx, 2, false); // hls.js drops the HEVC level (Chromium without HEVC): the only level is the compat one
  const r = await report(page);
  console.log(`V10-3 hls.js played level ${idx} (${r.levels[idx]!.codecs}): ${JSON.stringify(r.played)}; fatal ${JSON.stringify(r.fatal)}`);
  expect(r.fatal).toEqual([]);
  expect(p.stderr()).toBe("");
}, 120000);

const failureLogs = (env: Env): Record<string, unknown>[] => env.node.out().filter((l) => l.msg === "transcoder session failed");
const startLogs = (env: Env): Record<string, unknown>[] => env.node.out().filter((l) => l.msg === "transcoder session start");
const tsOf = (l: Record<string, unknown>): number => Date.parse(l.ts as string);

it("V10-4: SIGKILL of the encoder mid-run: the ingest continues, the source has no gap, transcoded renditions get gap parts and recover at a later segment start without a discontinuity; metrics count; a second kill soon after doubles the delay", async () => {
  const env = await start([ent(360, 800_000), ent(240, 400_000)]);
  const p = publish(env, { size: "1280x720", fps: 30, gop: 30 });
  const cid = await ready(env);
  const variants = await waitVariants(env, cid, 3, 4, 45000);
  const source = variants.find((v) => v.resolution === "1280x720")!;
  const tr = variants.filter((v) => v !== source);
  await waitFor(() => (encoderPids(env).length >= 1 ? true : undefined), 10000, "encoder process");
  const pid1 = encoderPids(env)[0]!;
  const gapMsns = async (v: Variant): Promise<number[]> => (await fetchMedia(v.uri)).segs.filter((s) => s.gap).map((s) => s.msn);
  const lastBefore = (await fetchMedia(source.uri)).segs.at(-1)!.msn;

  process.kill(pid1, "SIGKILL");
  const tKill1 = Date.now();
  console.log(`V10-4 SIGKILL ffmpeg pid ${pid1} at source msn ~${lastBefore}`);
  const f1 = await waitFor(() => failureLogs(env)[0], 10000, "failure log");
  expect(f1).toMatchObject({ level: "warn", cause: "exit", restartDelayMs: 1000, connectionId: cid });
  expect(String(f1.detail)).toContain("SIGKILL");
  const s2 = await waitFor(() => startLogs(env).find((l) => l.restart === true), 30000, "restart log");
  const wait1 = tsOf(s2) - tsOf(f1);
  console.log(`V10-4 first failure at +${tsOf(f1) - tKill1} ms; restart delay ${f1.restartDelayMs} ms; session restarted ${wait1} ms after the failure (source msn at restart start: ${s2.startMsn ?? s2.msn ?? "n/a"})`);
  expect(wait1).toBeGreaterThanOrEqual(1000);
  const pid2 = await waitFor(() => encoderPids(env).find((x) => x !== pid1), 10000, "new encoder process");

  // the second kill right after the restart: before any segment completed on every output -> the delay doubles
  const tKill2 = Date.now();
  process.kill(pid2, "SIGKILL");
  const f2 = await waitFor(() => failureLogs(env)[1], 10000, "second failure log");
  expect(f2).toMatchObject({ cause: "exit", restartDelayMs: 2000 });
  const s3 = await waitFor(() => startLogs(env).filter((l) => l.restart === true)[1], 40000, "second restart log");
  const wait2 = tsOf(s3) - tsOf(f2);
  console.log(`V10-4 second kill (pid ${pid2}) +${tsOf(f2) - tKill2} ms; delays ${failureLogs(env).map((l) => l.restartDelayMs)}; restart ${wait2} ms after the second failure (first: ${wait1} ms)`);
  expect(wait2).toBeGreaterThanOrEqual(2000);

  // recovery
  const recovered = await waitAsync(async () => {
    const pl = await fetchMedia(tr[0]!.uri);
    const gaps = pl.segs.filter((s) => s.gap);
    const after = gaps.length > 0 ? pl.segs.filter((s) => s.msn > gaps.at(-1)!.msn && !s.gap) : [];
    return after.length >= 3 ? true : undefined;
  }, 60000, "recovered segments");
  expect(recovered).toBe(true);
  await sleep(500);
  const pls = await Promise.all(variants.map((v) => fetchMedia(v.uri)));
  const srcPl = pls[variants.indexOf(source)]!;
  expect(srcPl.segs.every((s) => !s.gap && !s.discontinuity)).toBe(true);
  expect(srcPl.discontinuitySequence).toBe(0);
  const rows: string[] = [];
  for (const v of tr) {
    const pl = pls[variants.indexOf(v)]!;
    const gaps = pl.segs.filter((s) => s.gap).map((s) => s.msn);
    const firstGood = pl.segs.find((s) => !s.gap && s.msn > gaps.at(-1)!)!.msn;
    rows.push(`${v.resolution}: gap msn [${gaps.join(",")}], recovered at msn ${firstGood}`);
    expect(gaps.length).toBeGreaterThanOrEqual(1);
    expect(pl.segs.every((s) => !s.discontinuity)).toBe(true);
    expect(pl.text).not.toContain("#EXT-X-DISCONTINUITY\n");
    expect(pl.text).toContain("#EXT-X-GAP");
    expect(pl.text).toMatch(/GAP=YES/);
    // contiguous msns, aligned to the source, and equal segment start PTS after the recovery
    expect(pl.segs.map((s) => s.msn)).toEqual(srcPl.segs.map((s) => s.msn).filter((m) => pl.segs.some((x) => x.msn === m)));
  }
  console.log(`V10-4 source msn ${srcPl.segs[0]!.msn}..${srcPl.segs.at(-1)!.msn}, no gap; ${rows.join("; ")}`);
  const byMsn = await startPtsByMsn(pls);
  const afterRecovery = [...byMsn.entries()].filter(([, pts]) => pts.length === variants.length);
  expect(afterRecovery.length).toBeGreaterThanOrEqual(3);
  for (const [msn, pts] of afterRecovery) expect(new Set(pts).size, `msn ${msn}`).toBe(1);
  console.log(`V10-4 msns with equal tfdt in all renditions: ${afterRecovery.map(([m]) => m).join(",")}`);

  // metrics
  const text = await (await fetch(`http://127.0.0.1:${env.node.metrics}/metrics`)).text();
  const prom = parseProm(text);
  const failures = prom.get("engine_transcoder_failures_total");
  const restarts = prom.get("engine_transcoder_restarts_total");
  console.log(`V10-4 metrics: engine_transcoder_failures_total ${failures}, engine_transcoder_restarts_total ${restarts}`);
  expect(failures).toBe(2);
  expect(restarts).toBe(2);
  expect(env.node.exited()).toBe(false);
  expect(p.proc.exitCode).toBeNull(); // the publisher was never disconnected
  void gapMsns;
}, 150000);

/** Tags of two FLV files sent as one RTMP stream (the second file's time continues the first's), in real time. */
async function sendSpliced(port: number, key: string, files: string[], abort: () => boolean): Promise<RawRtmpClient> {
  const c = await RawRtmpClient.connect(port);
  await c.handshake();
  c.startPublish(key);
  await c.until(() => c.onStatus() !== undefined, "publish status");
  const tags: { type: number; ts: number; body: Buffer }[] = [];
  let offset = 0;
  for (const f of files) {
    const t = readFlv(f).filter((x) => x.type === 8 || x.type === 9);
    for (const x of t) tags.push({ type: x.type, ts: x.ts + offset, body: x.body });
    offset = Math.max(...t.map((x) => x.ts)) + offset + 40;
  }
  const t0 = Date.now();
  void (async () => {
    for (const t of tags) {
      const wait = t0 + t.ts - Date.now();
      if (wait > 0) await sleep(wait);
      if (abort() || c.closed) return;
      c.sendMessage(t.type === 8 ? 6 : 7, t.type, 1, t.ts, t.body);
    }
  })();
  return c;
}

it("V10-5: the source resolution changes mid-stream on one connection: the session restarts and every rendition has a discontinuity at the same msn", async () => {
  const env = await start([ent(240, 500_000), ent(180, 300_000)]);
  const dir = mkdtempSync(join(tmpdir(), "v10-5-"));
  const a = join(dir, "a.flv");
  const b = join(dir, "b.flv");
  ffmpegFlv(a, { size: "640x360", fps: 30, rate: 48000, seconds: 8, gop: 30 });
  ffmpegFlv(b, { size: "960x540", fps: 30, rate: 48000, seconds: 12, gop: 30 });
  let stop = false;
  const c = await sendSpliced(env.node.rtmp, LADDER_KEY, [a, b], () => stop);
  closers.push(async () => {
    stop = true;
    c.destroy();
  });
  const cid = await ready(env);
  const variants = await waitVariants(env, cid, 3, 4, 45000);
  console.log(`V10-5 before the change: ${variants.map(bytesOf).join(" | ")}`);
  expect(variants.map((v) => v.resolution)).toEqual(expect.arrayContaining(["640x360", "426x240", "320x180"]));

  // after the change: a discontinuity in every playlist
  const disc = await waitAsync(async () => {
    const vs = parseMaster(await fetchText(masterUrl(env, cid)), masterUrl(env, cid));
    const pls = await Promise.all(vs.map((v) => fetchMedia(v.uri)));
    if (!pls.every((p) => p.segs.some((s) => s.discontinuity) && p.segs.filter((s) => s.msn >= (p.segs.find((x) => x.discontinuity)?.msn ?? 1e9) && !s.gap).length >= 3)) return undefined;
    return { vs, pls };
  }, 60000, "discontinuity in every rendition");
  const { vs, pls } = disc;
  const msns = pls.map((p) => p.segs.filter((s) => s.discontinuity).map((s) => s.msn));
  console.log(`V10-5 variants after: ${vs.map(bytesOf).join(" | ")}; discontinuity msns per playlist: ${JSON.stringify(msns)}; DISCONTINUITY-SEQUENCE ${pls.map((p) => p.discontinuitySequence)}`);
  for (const m of msns) expect(m).toEqual(msns[0]);
  expect(msns[0]).toHaveLength(1);
  const m = msns[0]![0]!;
  const pts = await Promise.all(pls.map((p) => segmentStart(p.segs.find((s) => s.msn === m)!.uri)));
  console.log(`V10-5 segment start PTS at msn ${m}: ${pts.join(" / ")}`);
  expect(new Set(pts).size).toBe(1);
  expect(new Set(pls.map((p) => p.segs.find((s) => s.msn === m)!.programDateTime)).size).toBe(1);
  // before the change the renditions had no gaps; the msn before the discontinuity exists everywhere with the old picture size
  for (const p of pls) expect(p.segs.filter((s) => s.msn < m).every((s) => !s.gap)).toBe(true);
  expect(vs.map((v) => v.resolution)).toEqual(expect.arrayContaining(["960x540", "426x240", "320x180"]));
  // two sessions, the second without a failure
  expect(startLogs(env).map((l) => l.restart)).toEqual([false, false]);
  expect(failureLogs(env)).toEqual([]);
  const after = probeVideo(vs.find((v) => v.resolution === "426x240")!.uri);
  expect(after).toMatchObject({ codec_name: "h264", width: 426, height: 240 });
}, 150000);

// ---------------------------------------------------------------------------------------------------------------------------
// P9c T8b: Opus / FLAC / AC-3 source audio transcoded to AAC (R3.18, R5.12, D18)

const sources = new Map<string, AudioSource>();
const sourceOf = (codec: SourceAudio, o: Parameters<typeof buildAudioSource>[1] = {}): AudioSource => {
  const key = `${codec}:${JSON.stringify(o)}`;
  if (!sources.has(key)) sources.set(key, buildAudioSource(codec, { seconds: 45, ...o }));
  return sources.get(key)!;
};

const publishAudio = async (env: Env, src: AudioSource, o: Parameters<typeof audioSourceMessages>[1] = {}): Promise<AudioPublisher> => {
  const p = await publishMessages(env.node.rtmp, LADDER_KEY, audioSourceMessages(src, o));
  closers.push(async () => p.stop());
  return p;
};

/** Audio as the browser sees it: the decoded byte count of the media element (muted audio is decoded too) and the levels' audio codec. */
const audioState = (page: Page): Promise<{ decoded: number; videoDecoded: number; levelAudio: (string | undefined)[]; currentTime: number }> =>
  page.evaluate(() => {
    const v = document.getElementById("v10") as HTMLVideoElement & { webkitAudioDecodedByteCount?: number; webkitVideoDecodedByteCount?: number };
    const t = (window as any).__t;
    return { decoded: v.webkitAudioDecodedByteCount ?? -1, videoDecoded: v.webkitVideoDecodedByteCount ?? -1, levelAudio: t.hls.levels.map((l: any) => l.audioCodec), currentTime: v.currentTime };
  });

/**
 * One source codec end to end: every rendition's init (master CODECS, init + segments through ffprobe) has AAC-LC, hls.js plays
 * master.m3u8 with decoded audio on every level, and the audio of a fetched segment decodes (a tone, not silence).
 */
async function audioCase(label: string, codec: SourceAudio, ladder: unknown[], srcOpts: Parameters<typeof buildAudioSource>[1] = {}, msgOpts: Parameters<typeof audioSourceMessages>[1] = {}): Promise<void> {
  const variantsExpected = ladder.length + 1;
  const env = await start(ladder);
  const page = await hlsPage();
  const src = sourceOf(codec, srcOpts);
  await publishAudio(env, src, msgOpts);
  const cid = await ready(env);
  const variants = await waitVariants(env, cid, variantsExpected, 4, 45000);
  expect(variants).toHaveLength(variantsExpected);
  console.log(`${label} master: ${variants.map(bytesOf).join(" | ")}`);
  const rows: string[] = [];
  for (const v of variants) {
    expect(v.codecs, v.uri).toMatch(/^avc1\.[0-9a-f]{6},mp4a\.40\.2$/);
    const pl = await fetchMedia(v.uri);
    const file = await concatSegments(pl.maps[0]!, pl.segs.filter((s) => !s.gap).slice(1, 4));
    const a = probeAudioFile(file);
    const peak = audioPeak(file);
    rows.push(`${v.resolution}: CODECS ${v.codecs}; init+3 segments ffprobe audio ${a.codec_name}/${a.profile} ${a.sample_rate} Hz ${a.channels} ch (tag ${a.codec_tag_string}), peak ${peak} dB`);
    expect(a).toMatchObject({ codec_name: "aac", profile: "LC", channels: srcOpts.channels ?? 2 });
    expect(Number(a.sample_rate)).toBe(srcOpts.rate ?? 48000);
    expect(peak).toBeGreaterThan(-40); // the 440 Hz tone, not silence
  }
  console.log(`${label} init codecs per rendition:\n  ${rows.join("\n  ")}`);

  await startHls(page, masterUrl(env, cid));
  const lv = await report(page);
  expect(lv.levels).toHaveLength(variantsExpected);
  const perLevel: string[] = [];
  for (const i of variants.length > 1 ? [0, variantsExpected - 1, 1] : [0]) {
    const before = (await audioState(page)).decoded;
    await playLevel(page, i, 2.5, variants.length > 1);
    const st = await audioState(page);
    perLevel.push(`level ${i} (${lv.levels[i]!.height}p): audio decoded bytes ${before} -> ${st.decoded}, t=${st.currentTime.toFixed(1)}`);
    expect(st.decoded, `audio decoded on level ${i}`).toBeGreaterThan(before);
  }
  const fin = await audioState(page);
  const r = await report(page);
  console.log(`${label} hls.js: levels ${JSON.stringify(r.levels.map((l) => `${l.height}p ${l.codecs}`))}; audioCodec per level ${JSON.stringify(fin.levelAudio)}; ${perLevel.join("; ")}; fatal ${JSON.stringify(r.fatal)}`);
  expect(r.fatal).toEqual([]);
  expect(fin.levelAudio.every((c) => c === "mp4a.40.2")).toBe(true);
  expect(failureLogs(env)).toEqual([]);
}

it("V10-6 (Opus, ladder 480/360 + 720p source): AAC-LC in all 3 renditions, hls.js plays master.m3u8 with audio on every level", async () => {
  await audioCase("V10-6 opus+ladder", "opus", [ent(480, 1_200_000), ent(360, 700_000)]);
}, 150000);

it("V10-7 (FLAC 44.1 kHz, no ladder): an audio-only session; AAC-LC 44.1 kHz in the one rendition, hls.js plays with audio", async () => {
  await audioCase("V10-7 flac no ladder", "flac", [], { rate: 44100 });
}, 150000);

it("V10-8 (AC-3, ladder 480/360 + 720p source): AAC-LC in all 3 renditions, hls.js plays master.m3u8 with audio on every level", async () => {
  await audioCase("V10-8 ac3+ladder", "ac3", [ent(480, 1_200_000), ent(360, 700_000)]);
}, 150000);

it("V10-9 (Opus, empty SequenceStart + MultichannelConfig 1 channel, no ladder): the synthesized OpusHead is mono: AAC-LC mono plays", async () => {
  await audioCase("V10-9 opus mono synthesized head", "opus", [], { channels: 1 }, { emptyOpusHead: true, multichannel: 1 });
}, 150000);

it("V10-10: SIGKILL of FFmpeg in the audio-only case (H.264 + Opus, no ladder): ingest continues, the primary rendition has gap parts / EXT-X-GAP, and recovers at a later segment start without a discontinuity", async () => {
  const env = await start([]);
  const src = sourceOf("opus");
  const pub = await publishAudio(env, src, { emptyOpusHead: true });
  const cid = await ready(env);
  const variants = await waitVariants(env, cid, 1, 4, 45000);
  const primary = variants[0]!;
  expect(primary.codecs).toMatch(/mp4a\.40\.2$/);
  await waitFor(() => (encoderPids(env).length >= 1 ? true : undefined), 10000, "encoder process");
  const pids = encoderPids(env);
  expect(pids).toHaveLength(1); // one session: audio only
  expect(startLogs(env)[0]).toMatchObject({ restart: false, renditions: [], audio: { source: "opus", channels: 2 } });
  const before = await fetchMedia(primary.uri);
  expect(before.segs.every((s) => !s.gap)).toBe(true);
  const lastBefore = before.segs.at(-1)!.msn;
  process.kill(pids[0]!, "SIGKILL");
  console.log(`V10-10 SIGKILL ffmpeg pid ${pids[0]} (audio-only session); primary msn ${before.segs[0]!.msn}..${lastBefore} without gaps`);
  const f1 = await waitFor(() => failureLogs(env)[0], 10000, "failure log");
  expect(f1).toMatchObject({ level: "warn", cause: "exit", restartDelayMs: 1000, connectionId: cid });
  const recovered = await waitAsync(async () => {
    const pl = await fetchMedia(primary.uri);
    const gaps = pl.segs.filter((s) => s.gap);
    const after = gaps.length > 0 ? pl.segs.filter((s) => s.msn > gaps.at(-1)!.msn && !s.gap) : [];
    return after.length >= 3 ? pl : undefined;
  }, 60000, "recovered segments on the primary");
  await sleep(500);
  const pl = await fetchMedia(primary.uri);
  const gaps = pl.segs.filter((s) => s.gap).map((s) => s.msn);
  const firstGood = pl.segs.find((s) => !s.gap && s.msn > gaps.at(-1)!)!.msn;
  console.log(`V10-10 primary playlist msn ${pl.segs[0]!.msn}..${pl.segs.at(-1)!.msn}: gap msn [${gaps.join(",")}], recovered at msn ${firstGood}; ingest: publisher socket closed=${pub.client.closed}, engine exited=${env.node.exited()}`);
  expect(recovered.segs.length).toBeGreaterThan(0);
  expect(gaps.length).toBeGreaterThanOrEqual(1);
  expect(pl.text).toContain("#EXT-X-GAP");
  expect(pl.text).toMatch(/GAP=YES/);
  expect(pl.segs.every((s) => !s.discontinuity)).toBe(true);
  expect(pl.text).not.toContain("#EXT-X-DISCONTINUITY\n");
  expect(pl.discontinuitySequence).toBe(0);
  // contiguous msns: the gap segments are in the playlist between the media segments (the EXTINF timeline stays continuous)
  expect(pl.segs.map((s) => s.msn)).toEqual(pl.segs.map((_, i) => pl.segs[0]!.msn + i));
  for (const g of pl.segs.filter((s) => s.gap)) expect((await fetch(g.uri)).status).toBe(404);
  // the source kept going during the outage and the media after the recovery has AAC again
  expect(pl.segs.at(-1)!.msn).toBeGreaterThan(lastBefore + gaps.length);
  const good = pl.segs.filter((s) => !s.gap && s.msn > gaps.at(-1)!).slice(0, 2);
  const a = probeAudioFile(await concatSegments(pl.maps[pl.maps.length - 1]!, good));
  console.log(`V10-10 after the recovery: ffprobe audio ${a.codec_name}/${a.profile}; session starts: ${JSON.stringify(startLogs(env).map((l) => ({ restart: l.restart, msn: l.msn })))}`);
  expect(a).toMatchObject({ codec_name: "aac", profile: "LC" });
  expect(startLogs(env).map((l) => l.restart)).toEqual([false, true]);
  expect(pub.client.closed).toBe(false);
  expect(env.node.exited()).toBe(false);
  const text = await (await fetch(`http://127.0.0.1:${env.node.metrics}/metrics`)).text();
  const prom = parseProm(text);
  expect(prom.get("engine_transcoder_failures_total")).toBe(1);
  expect(prom.get("engine_transcoder_restarts_total")).toBe(1);
}, 150000);
