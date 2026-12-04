import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildCompatPlan, heAacAsc, isAudioConfig, isVideoConfig, type ReplayItem } from "../helpers/ingest-compat.js";
import { readFlv, type FlvTag } from "../helpers/media.js";
import { PARAMS } from "./params.js";

/** FFmpeg-generated FLV inputs and the tag sequences (ReplayItem lists) of the scenarios. Files are generated once per run in DIFF_OUT/inputs. */

export interface FlvOpts {
  size: string;
  fps: number;
  rate: number;
  seconds: number;
  gop: number;
  channels?: number;
  /** libx264 `-bf` (default: the preset's, 0 for ultrafast). */
  bf?: number;
  videoCodec?: string[];
  audioCodec?: string[];
}

const dirIn = (): string => {
  const d = join(PARAMS.out, "inputs");
  mkdirSync(d, { recursive: true });
  return d;
};

export function makeFlv(name: string, o: FlvOpts): string {
  const out = join(dirIn(), `${name}.flv`);
  if (existsSync(out)) return out;
  const r = spawnSync(
    "ffmpeg",
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `testsrc=size=${o.size}:rate=${o.fps}`,
      "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=${o.rate}`,
      "-t", String(o.seconds),
      ...(o.videoCodec ?? ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", String(o.gop), "-sc_threshold", "0", ...(o.bf === undefined ? [] : ["-bf", String(o.bf)])]),
      ...(o.audioCodec ?? ["-c:a", "aac"]),
      ...(o.channels === undefined ? [] : ["-ac", String(o.channels)]),
      "-f", "flv", out,
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${name}: ${r.stderr}`);
  return out;
}

/** Audio/video tags as replay items due at their own timestamp (script data is not replayed). */
export function itemsOf(tags: FlvTag[], shift = 0): ReplayItem[] {
  return tags.filter((t) => t.type === 8 || t.type === 9).map((t) => ({ at: t.ts + shift, type: t.type as 8 | 9, ts: t.ts + shift, body: t.body }));
}

const flvItems = (path: string): ReplayItem[] => itemsOf(readFlv(path));

/** Items with `at` up to `ms` (inclusive), the configuration tags included. */
export const upTo = (items: ReplayItem[], ms: number): ReplayItem[] => items.filter((i) => i.at <= ms);

const cache = new Map<string, ReplayItem[]>();
const memo = (k: string, f: () => ReplayItem[]): ReplayItem[] => {
  let v = cache.get(k);
  if (v === undefined) cache.set(k, (v = f()));
  return v;
};

export const S1 = (): ReplayItem[] => memo("s1", () => flvItems(makeFlv("s1", { size: "1280x720", fps: 30, rate: 48000, seconds: 20, gop: 60, channels: 2 })));
export const S2 = (): ReplayItem[] => memo("s2", () => flvItems(makeFlv("s2", { size: "1280x720", fps: 60, rate: 44100, seconds: 15, gop: 120, channels: 2, bf: 2 })));
export const S3 = (): ReplayItem[] => memo("s3", () => flvItems(makeFlv("s3", { size: "640x360", fps: 30, rate: 48000, seconds: 20, gop: 250, channels: 2 })));

/** S4: mono source, the audio configuration replaced by the type-5 HE-AAC one (as in buildCompatPlan). */
export const S4 = (): ReplayItem[] =>
  memo("s4", () => {
    const tags = readFlv(makeFlv("s4", { size: "640x360", fps: 30, rate: 24000, seconds: 15, gop: 60, channels: 1 }));
    const cfg = tags.find(isAudioConfig)!;
    const audioConfig = Buffer.concat([Buffer.from([cfg.body[0]!, 0]), heAacAsc()]);
    return itemsOf(tags).map((i) => (i.type === 8 && i.body[0]! >> 4 === 10 && i.body[1] === 0 ? { ...i, body: audioConfig } : i));
  });

/** S5: the plan of test/golden-replay.test.ts. */
export const S5 = (): ReplayItem[] =>
  memo("s5", () =>
    buildCompatPlan(readFlv(makeFlv("s5", { size: "320x240", fps: 30, rate: 24000, seconds: 20, gop: 30, channels: 2 })), {
      backStepAtMs: 4000, backStepMs: 50,
      resendConfigAtMs: 7000,
      jumpAtMs: 10000, jumpMs: 60000,
      restartAtMs: 15000,
      aggFromMs: 3000, aggToMs: 12000, aggBatchMs: 200,
    }),
  );

/** S6: 1280x720 for 10 s, then 854x480 for 10 s with continuous timestamps; the second video configuration tag is the switch. */
export const S6 = (): ReplayItem[] =>
  memo("s6", () => {
    const a = readFlv(makeFlv("s6a", { size: "1280x720", fps: 30, rate: 48000, seconds: 10, gop: 60, channels: 2 }));
    const b = readFlv(makeFlv("s6b", { size: "854x480", fps: 30, rate: 48000, seconds: 10, gop: 60, channels: 2 }));
    const offset = 10000;
    const second = itemsOf(b, offset).filter((i) => !(i.type === 8 && isAudioConfig({ type: 8, ts: 0, body: i.body })));
    return [...itemsOf(a), ...second];
  });

/** S7 (P8): 30 fps without B-frames; the video timestamps follow a repeating gap pattern; audio unchanged. */
export const S7 = (): ReplayItem[] =>
  memo("s7", () => {
    const gaps = [20, 45, 33, 60, 25];
    const items = flvItems(makeFlv("s7", { size: "640x360", fps: 30, rate: 48000, seconds: 20, gop: 60, channels: 2, bf: 0 }));
    let t = 0;
    let n = 0;
    const out = items.map((i) => {
      if (i.type !== 9 || isVideoConfig({ type: 9, ts: 0, body: i.body })) return i;
      const ts = t;
      t += gaps[n++ % gaps.length]!;
      return { ...i, at: ts, ts };
    });
    // Stable merge by due time (the video track now drifts away from the audio track).
    return out.map((v, i) => ({ v, i })).sort((x, y) => x.v.at - y.v.at || x.i - y.i).map((x) => x.v);
  });

/** S9 inputs. */
export const S9 = {
  pq: (): ReplayItem[] => flvItems("test/fixtures/h264_pq.flv"),
  hlg: (): ReplayItem[] => flvItems("test/fixtures/h264_hlg.flv"),
  /** The AVC sequence header truncated to 8 bytes (the tag body incl. the 5-byte video header keeps 3 bytes of the record). */
  malformed: (): ReplayItem[] =>
    memo("s9-malformed", () => upTo(S1(), 2000).map((i) => (i.type === 9 && isVideoConfig({ type: 9, ts: 0, body: i.body }) ? { ...i, body: i.body.subarray(0, 8) } : i))),
  gop600: (): ReplayItem[] => memo("s9-gop600", () => flvItems(makeFlv("s9-gop600", { size: "320x240", fps: 30, rate: 48000, seconds: 15, gop: 600, channels: 2 }))),
  videoCodec: (): ReplayItem[] => memo("s9-vcodec", () => flvItems(makeFlv("s9-vcodec", { size: "320x240", fps: 30, rate: 48000, seconds: 3, gop: 60, videoCodec: ["-c:v", "flv"] }))),
  audioCodec: (): ReplayItem[] => memo("s9-acodec", () => flvItems(makeFlv("s9-acodec", { size: "320x240", fps: 30, rate: 48000, seconds: 3, gop: 60, audioCodec: ["-c:a", "libmp3lame"] }))),
};

/** S10: video tags only (no audio), 5 s. */
export const S10VideoOnly = (): ReplayItem[] => memo("s10-vo", () => upTo(S1(), 5000).filter((i) => i.type === 9));
/** S10: the second publisher of the same-key pair (another resolution). */
export const S10Small = (): ReplayItem[] => memo("s10-small", () => upTo(flvItems(makeFlv("s10-640", { size: "640x360", fps: 30, rate: 48000, seconds: 20, gop: 60, channels: 2 })), 5000));
