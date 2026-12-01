import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, posix, sep } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { startPlayerServer } from "../../examples/player/serve.mjs";
import { closers, type Env } from "./process.js";
import { LADDER_KEY } from "./transcode-e2e.js";

/** P10 V7 helpers: index reading, VOD playlist building from the index only, a static server, hls.js playback in headless Chrome. */

export interface InitRef {
  rendition: string;
  version: number;
  key: string;
}
export interface SegRef {
  rendition: string;
  msn: number;
  status: "uploaded" | "dropped" | "gap";
  key?: string;
  initVersion: number;
  discontinuity: boolean;
  /** Epoch milliseconds (the index stores a number). */
  programDateTime: number;
  durationSec: number;
}
export interface IndexObj {
  version: number;
  nodeId: string;
  bootId: string;
  connectionId: string;
  streamId: string;
  seq: number;
  complete: boolean;
  total?: number;
  inits: InitRef[];
  segments: SegRef[];
}

/** All index objects of a connection (`<root>/<prefix>live/<cid>/index-*.json`), by seq. */
export function readIndexes(root: string, prefix: string, cid: string): IndexObj[] {
  const d = join(root, prefix, "live", cid);
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => /^index-\d+\.json$/.test(f))
    .map((f) => JSON.parse(readFileSync(join(d, f), "utf8")) as IndexObj)
    .sort((a, b) => a.seq - b.seq);
}

export interface Union {
  inits: InitRef[];
  segments: SegRef[];
  /** Number of entries before de-duplication. */
  rawSegments: number;
}

/** Union of all index objects, de-duplicated by (rendition, msn) and (rendition, version). */
export function unionOf(indexes: IndexObj[]): Union {
  const inits = new Map<string, InitRef>();
  const segs = new Map<string, SegRef>();
  let raw = 0;
  for (const ix of indexes) {
    for (const i of ix.inits) inits.set(`${i.rendition}/${i.version}`, i);
    for (const s of ix.segments) {
      raw++;
      segs.set(`${s.rendition}/${s.msn}`, s);
    }
  }
  return { inits: [...inits.values()], segments: [...segs.values()], rawSegments: raw };
}

export interface BuiltVod {
  /** Object key of the playlist (relative to the store root), next to the rendition's objects. */
  path: string;
  text: string;
  maxExtinf: number;
  sumExtinf: number;
}

/** A VOD media playlist of one rendition from the index only; URIs relative to the playlist's directory (the rendition directory). */
export function buildVod(u: Union, rendition: string, fileName = "vod.m3u8"): BuiltVod {
  const segs = u.segments.filter((s) => s.rendition === rendition).sort((a, b) => a.msn - b.msn);
  if (segs.length === 0) throw new Error(`no segments of rendition ${rendition}`);
  const initOf = (v: number): InitRef => {
    const i = u.inits.find((x) => x.rendition === rendition && x.version === v);
    if (i === undefined) throw new Error(`rendition ${rendition}: no init version ${v} in the index`);
    return i;
  };
  const dir = posix.dirname(initOf(segs[0]!.initVersion).key);
  const rel = (key: string): string => {
    const r = posix.relative(dir, key);
    if (r.startsWith("..")) throw new Error(`key ${key} is not below ${dir}`);
    return r;
  };
  const maxExtinf = Math.max(...segs.map((s) => s.durationSec));
  const sumExtinf = segs.reduce((n, s) => n + s.durationSec, 0);
  const lines = ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-PLAYLIST-TYPE:VOD", `#EXT-X-TARGETDURATION:${Math.ceil(maxExtinf)}`, `#EXT-X-MEDIA-SEQUENCE:${segs[0]!.msn}`];
  let prevVersion: number | undefined;
  segs.forEach((s, n) => {
    const discontinuity = n > 0 && s.discontinuity;
    if (discontinuity) lines.push("#EXT-X-DISCONTINUITY");
    if (n === 0 || discontinuity || s.initVersion !== prevVersion) lines.push(`#EXT-X-MAP:URI="${rel(initOf(s.initVersion).key)}"`);
    prevVersion = s.initVersion;
    if (Number.isFinite(s.programDateTime)) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(s.programDateTime).toISOString()}`);
    if (s.status !== "uploaded") lines.push("#EXT-X-GAP");
    lines.push(`#EXTINF:${s.durationSec.toFixed(5)},`);
    lines.push(s.status === "uploaded" ? rel(s.key!) : `seg-${s.msn}.m4s`);
  });
  lines.push("#EXT-X-ENDLIST", "");
  return { path: posix.join(dir, fileName), text: lines.join("\n"), maxExtinf, sumExtinf };
}

const TYPES: Record<string, string> = { ".m3u8": "application/vnd.apple.mpegurl", ".mp4": "video/mp4", ".m4s": "video/iso.segment", ".json": "application/json" };

/** Static file server over `root` (GET/HEAD, CORS `*`). */
export async function startStaticServer(root: string): Promise<{ base: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const cors = { "access-control-allow-origin": "*" };
    const rel = normalize(decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname));
    const file = join(root, rel);
    if (req.method === "OPTIONS") return void res.writeHead(204, { ...cors, "access-control-allow-methods": "GET, HEAD", "access-control-allow-headers": "*" }).end();
    if ((file !== root && !file.startsWith(root + sep)) || !existsSync(file) || !statSync(file).isFile()) return void res.writeHead(404, cors).end("not found");
    const body = readFileSync(file);
    res.writeHead(200, { ...cors, "content-type": TYPES[extname(file)] ?? "application/octet-stream", "content-length": body.length, "cache-control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

/** FFmpeg publish (testsrc2 + sine, H.264 + AAC) at real time for exactly `seconds` of media; resolves with its exit code. */
export function publishFor(env: Env, o: { size: string; fps: number; gop: number; seconds: number }): { exit: Promise<number | null>; stderr(): string } {
  const args = [
    "-hide_banner", "-loglevel", "error", "-re",
    "-f", "lavfi", "-i", `testsrc2=size=${o.size}:rate=${o.fps}`,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
    "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-g", String(o.gop), "-keyint_min", String(o.gop), "-sc_threshold", "0",
    "-c:a", "aac", "-ar", "48000", "-ac", "2",
    "-t", String(o.seconds),
    "-f", "flv", `rtmp://127.0.0.1:${env.node.rtmp}/live/${LADDER_KEY}`,
  ];
  const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
  closers.push(async () => void proc.kill("SIGKILL"));
  let err = "";
  proc.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  return { exit: new Promise((r) => proc.on("close", (c) => r(c))), stderr: () => err };
}

export interface Played {
  duration: number;
  currentTime: number;
  ended: boolean;
  fatal: unknown[];
  errors: string[];
  levels: number;
}

/** Plays a VOD playlist URL in a new page of `browser` with hls.js until `ended` (rate 4 to keep the test short). */
export async function playVod(browser: Browser, playerBase: string, url: string, timeoutMs = 60000): Promise<Played> {
  const page: Page = await browser.newPage();
  try {
    await page.goto(playerBase + "/");
    await page.evaluate((u) => {
      const w = window as any;
      const video = document.createElement("video");
      video.id = "vod";
      video.muted = true;
      video.playsInline = true;
      document.body.appendChild(video);
      const hls = new w.Hls({ lowLatencyMode: false });
      const t = (w.__v = { hls, fatal: [] as unknown[], errors: [] as string[] });
      hls.on(w.Hls.Events.ERROR, (_e: unknown, d: any) => {
        t.errors.push(`${d.type}/${d.details}${d.fatal ? " (fatal)" : ""} ${d.error?.message ?? ""} ${d.frag ? `sn ${d.frag.sn}` : ""}`);
        if (d.fatal) t.fatal.push({ type: d.type, details: d.details });
      });
      hls.on(w.Hls.Events.MANIFEST_PARSED, () => {
        video.playbackRate = 4;
        video.play().catch(() => {});
      });
      hls.loadSource(u);
      hls.attachMedia(video);
    }, url);
    await page.waitForFunction(() => {
      const w = window as any;
      const v = document.getElementById("vod") as HTMLVideoElement;
      return v.ended || w.__v.fatal.length > 0;
    }, undefined, { timeout: timeoutMs }).catch(() => {});
    return await page.evaluate(() => {
      const w = window as any;
      const v = document.getElementById("vod") as HTMLVideoElement;
      return { duration: v.duration, currentTime: v.currentTime, ended: v.ended, fatal: w.__v.fatal, errors: w.__v.errors, levels: w.__v.hls.levels.length };
    });
  } finally {
    await page.close().catch(() => {});
  }
}

export const launchChrome = (): Promise<Browser> => chromium.launch({ channel: "chrome", headless: true });
export { startPlayerServer };
