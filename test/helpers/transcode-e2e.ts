import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { usingEngineBin } from "./engine-cmd.js";
import { parseMoof } from "./moof.js";
import { closers, type Env } from "./process.js";

/** P9c T8a V10: helpers for the real-FFmpeg transcoding e2e tests (engine as a process, HLS read over HTTP). */

export const LADDER_KEY = "KEY-ladder-V10";
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** External engine (ENGINE_BIN): no `extraWindowSegments`; `windowSec` = 3 x TD + 30 x TD with TD = 12 (default maxSegmentDurationSec; no user of HLS overrides it). */
export const HLS = usingEngineBin()
  ? { partTargetMs: 500, segmentTargetMs: 1000, windowSec: 3 * 12 + 30 * 12 }
  : { partTargetMs: 500, segmentTargetMs: 1000, extraWindowSegments: 30 };
export const TRANSCODE = { encoder: "cpu", maxEncoders: 8, restartMaxDelayMs: 30000 };

export const ent = (height: number, bitrate: number, maxFrameRate = 30): { height: number; bitrate: number; maxFrameRate: number } => ({ height, bitrate, maxFrameRate });

export interface Variant {
  uri: string;
  bandwidth: number;
  codecs: string;
  resolution: string;
  frameRate: number | undefined;
}

export interface MediaSeg {
  msn: number;
  uri: string;
  duration: number;
  gap: boolean;
  discontinuity: boolean;
  programDateTime: string | undefined;
}

export interface MediaPl {
  text: string;
  mediaSequence: number;
  discontinuitySequence: number;
  /** Complete segments only. */
  segs: MediaSeg[];
  maps: string[];
  base: string;
}

export const fetchText = async (url: string): Promise<string> => {
  const r = await fetch(url);
  if (r.status !== 200) throw new Error(`GET ${url} -> ${r.status}`);
  return r.text();
};

export function parseMaster(text: string, base: string): Variant[] {
  const lines = text.split("\n");
  const out: Variant[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.startsWith("#EXT-X-STREAM-INF:")) continue;
    const a = l.slice("#EXT-X-STREAM-INF:".length);
    out.push({
      uri: new URL(lines[i + 1]!, base).href,
      bandwidth: Number(/BANDWIDTH=(\d+)/.exec(a)![1]),
      codecs: /CODECS="([^"]+)"/.exec(a)![1]!,
      resolution: /RESOLUTION=(\d+x\d+)/.exec(a)![1]!,
      frameRate: /FRAME-RATE=([\d.]+)/.exec(a)?.[1] === undefined ? undefined : Number(/FRAME-RATE=([\d.]+)/.exec(a)![1]),
    });
  }
  return out;
}

export function parseMedia(text: string, base: string): MediaPl {
  const mediaSequence = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text)![1]);
  const segs: MediaSeg[] = [];
  const maps: string[] = [];
  let disc = false;
  let gap = false;
  let pdt: string | undefined;
  let duration = 0;
  let n = 0;
  for (const l of text.split("\n")) {
    if (l.startsWith("#EXT-X-DISCONTINUITY") && !l.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE")) disc = true;
    else if (l === "#EXT-X-GAP") gap = true;
    else if (l.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) pdt = l.slice(25);
    else if (l.startsWith("#EXT-X-MAP:")) maps.push(new URL(/URI="([^"]+)"/.exec(l)![1]!, base).href);
    else if (l.startsWith("#EXTINF:")) duration = Number.parseFloat(l.slice(8));
    else if (l !== "" && !l.startsWith("#")) {
      segs.push({ msn: mediaSequence + n++, uri: new URL(l, base).href, duration, gap, discontinuity: disc, programDateTime: pdt });
      disc = false;
      gap = false;
    }
  }
  return { text, mediaSequence, discontinuitySequence: Number(/#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)/.exec(text)?.[1] ?? 0), segs, maps, base };
}

export async function fetchMedia(url: string): Promise<MediaPl> {
  return parseMedia(await fetchText(url), url);
}

/** Video start time (tfdt of track 1, 90 kHz) of a segment. */
export async function segmentStart(uri: string): Promise<number> {
  const r = await fetch(uri);
  if (r.status !== 200) throw new Error(`GET ${uri} -> ${r.status}`);
  const t = parseMoof(Buffer.from(await r.arrayBuffer())).find((x) => x.trackId === 1);
  return t!.baseDts;
}

/** The connection's master playlist URL once a ready event arrived. */
export function masterUrl(env: Env, connectionId: string): string {
  return `${env.node.mediaBase}/live/${connectionId}/master.m3u8`;
}

export interface Publisher {
  proc: ReturnType<typeof spawn>;
  stderr(): string;
  args: string[];
}

export interface PublishOpts {
  size: string;
  fps: number;
  /** Keyframe interval in frames. */
  gop: number;
  /** Source filter graph appended after testsrc2 (e.g. "noise=..."). */
  vf?: string;
  video?: string[];
  fourcc?: string;
  key?: string;
}

/** FFmpeg publish at real time: testsrc2 + sine, AAC, E-RTMP when `fourcc` is given. */
export function publish(env: Env, o: PublishOpts): Publisher {
  const args = [
    "-hide_banner", "-loglevel", "error", "-re",
    "-f", "lavfi", "-i", `testsrc2=size=${o.size}:rate=${o.fps}${o.vf === undefined ? "" : `,${o.vf}`}`,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    ...(o.video ?? ["-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-g", String(o.gop), "-keyint_min", String(o.gop), "-sc_threshold", "0"]),
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    ...(o.fourcc === undefined ? [] : ["-rtmp_enhanced_codecs", o.fourcc]),
    "-f", "flv", `rtmp://127.0.0.1:${env.node.rtmp}/live/${o.key ?? LADDER_KEY}`,
  ];
  const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
  closers.push(async () => void proc.kill("SIGKILL"));
  let err = "";
  proc.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  return { proc, stderr: () => err, args };
}

/** Waits until every variant has at least `n` complete segments; returns the connection's variants. */
export async function waitVariants(env: Env, cid: string, variants: number, segments: number, timeoutMs = 40000): Promise<Variant[]> {
  const url = masterUrl(env, cid);
  const t0 = Date.now();
  for (;;) {
    try {
      const vs = parseMaster(await fetchText(url), url);
      if (vs.length >= variants) {
        const pls = await Promise.all(vs.map((v) => fetchMedia(v.uri)));
        if (pls.every((p) => p.segs.length >= segments)) return vs;
      }
    } catch {
      /* not there yet */
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${variants} variants with ${segments} segments`);
    await sleep(200);
  }
}

/** Process ids of the FFmpeg children of the engine process (the transcoder sessions). */
export function encoderPids(env: Env): number[] {
  const r = spawnSync("pgrep", ["-P", String(env.node.proc.pid), "-x", "ffmpeg"], { encoding: "utf8" });
  return r.stdout.split("\n").filter((l) => l !== "").map(Number);
}

/** FFprobe of a playlist URL: first video stream. */
export function probeVideo(url: string): Record<string, string | number> {
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,profile,pix_fmt,width,height,bits_per_raw_sample,r_frame_rate,avg_frame_rate,level", "-of", "json", url], { encoding: "utf8", timeout: 30000 });
  if (r.status !== 0) throw new Error(`ffprobe ${url}: ${r.stderr}`);
  return (JSON.parse(r.stdout) as { streams: Record<string, string | number>[] }).streams[0]!;
}

/** Downloads the init segment and the given segments to one file; returns its path. */
export async function concatSegments(init: string, segs: MediaSeg[]): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "v10-"));
  const bufs = [Buffer.from(await (await fetch(init)).arrayBuffer())];
  for (const s of segs) bufs.push(Buffer.from(await (await fetch(s.uri)).arrayBuffer()));
  const p = join(dir, "r.mp4");
  writeFileSync(p, Buffer.concat(bufs));
  return p;
}

/** Packet statistics of the first video stream of a local file: count, summed payload bytes, first / last pts (s). */
export function packetStats(file: string): { frames: number; bytes: number; seconds: number } {
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,size", "-of", "csv=p=0", file], { encoding: "utf8", maxBuffer: 64 << 20 });
  const rows = r.stdout.split("\n").filter((l) => l !== "").map((l) => l.split(",").map(Number) as [number, number]);
  const pts = rows.map((x) => x[0]).sort((a, b) => a - b);
  const seconds = pts[pts.length - 1]! - pts[0]! + (pts[1]! - pts[0]!);
  return { frames: rows.length, bytes: rows.reduce((n, x) => n + x[1], 0), seconds };
}

/** Polls an async predicate until it returns a value (errors count as "not yet"). */
export async function waitAsync<T>(fn: () => Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(300);
  }
}

/** FFprobe of a local file: first audio stream (T8b). */
export function probeAudioFile(file: string): Record<string, string | number> {
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_name,profile,sample_rate,channels,codec_tag_string", "-of", "json", file], { encoding: "utf8", timeout: 30000 });
  if (r.status !== 0) throw new Error(`ffprobe ${file}: ${r.stderr}`);
  return (JSON.parse(r.stdout) as { streams: Record<string, string | number>[] }).streams[0] ?? {};
}

/** Decodes the audio of a local file: the overall peak level in dB (a tone is not silence; NaN when it does not decode). */
export function audioPeak(file: string): number {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vn", "-af", "astats=metadata=1:reset=0,ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-", "-f", "null", "-"], { encoding: "utf8", timeout: 30000 });
  if (r.status !== 0) return Number.NaN;
  const peaks = [...r.stdout.matchAll(/Peak_level=(-?[\d.]+|-inf)/g)].map((m) => Number(m[1]));
  return peaks.length === 0 ? Number.NaN : Math.max(...peaks);
}
