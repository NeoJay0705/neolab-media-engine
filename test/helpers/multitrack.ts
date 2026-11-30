import { spawnSync } from "node:child_process";
import { exAudioMultitrack, exVideoMultitrack, si24, type MtTrack, type MultitrackKind } from "./codec-vectors.js";
import { readFlv } from "./media.js";

/** V4 helpers: FFmpeg encodes of one synthetic source, and their packaging as E-RTMP multitrack messages. */

export const FRAME_MS = 40; // 25 fps
export const SECONDS = 6;

export interface EncodeOptions {
  size: string;
  /** B-frames (`-bf`). */
  bf: number;
  /** `-force_key_frames` argument; default: a keyframe every second (the same frames in every aligned encode). */
  keys?: string;
  /** Test tone frequency / AAC channel count of the track's audio. */
  freq: number;
  channels: number;
}

export const ALIGNED_KEYS = "expr:gte(t,n_forced*1)";

/** The FFmpeg command line of one encode (video + AAC audio, FLV). */
export function encodeArgs(out: string, o: EncodeOptions): string[] {
  return [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `testsrc=size=${o.size}:rate=25`,
    "-f", "lavfi", "-i", `sine=frequency=${o.freq}:sample_rate=48000`,
    "-t", String(SECONDS),
    "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-bf", String(o.bf), "-g", "1000",
    "-force_key_frames", o.keys ?? ALIGNED_KEYS, "-sc_threshold", "0",
    "-c:a", "aac", "-ac", String(o.channels), "-f", "flv", out,
  ];
}

export function encodeTrack(out: string, o: EncodeOptions): void {
  const r = spawnSync("ffmpeg", encodeArgs(out, o), { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
}

export interface SourceFrame {
  dts: number;
  cts: number;
  key: boolean;
  /** AVCC NAL units. */
  nals: Buffer;
}

/** The packets of an FFmpeg-written FLV (legacy H.264 / AAC tags). */
export interface Source {
  avcC: Buffer;
  asc: Buffer;
  frames: SourceFrame[];
  aac: { ts: number; data: Buffer }[];
}

export function loadSource(path: string): Source {
  const src: Source = { avcC: Buffer.alloc(0), asc: Buffer.alloc(0), frames: [], aac: [] };
  for (const t of readFlv(path)) {
    if (t.type === 9) {
      if (t.body[1] === 0) src.avcC = Buffer.from(t.body.subarray(5));
      else if (t.body[1] === 1) src.frames.push({ dts: t.ts, cts: (t.body.readUIntBE(2, 3) << 8) >> 8, key: t.body[0]! >> 4 === 1, nals: Buffer.from(t.body.subarray(5)) });
    } else if (t.type === 8) {
      if (t.body[1] === 0) src.asc = Buffer.from(t.body.subarray(2));
      else if (t.body[1] === 1) src.aac.push({ ts: t.ts, data: Buffer.from(t.body.subarray(2)) });
    }
  }
  // FFmpeg's FLV muxer starts the timestamps at the earliest packet (the audio priming): the video starts at 0 here
  const shift = src.frames[0]?.dts ?? 0;
  for (const f of src.frames) f.dts -= shift;
  for (const a of src.aac) a.ts = Math.max(0, a.ts - shift);
  return src;
}

export const keyIndexes = (s: Source): number[] => s.frames.flatMap((f, i) => (f.key ? [i] : []));

export interface Msg {
  type: 8 | 9;
  ts: number;
  body: Buffer;
}

export interface StreamOptions {
  /** How the tracks of one timestamp are packed: "one" = a OneTrack message each; "many" / "manycodecs" = one message for all tracks. */
  kind: MultitrackKind;
  video: {
    id: number;
    src: Source;
    /** Added to every composition time: gives an encode without B-frames the PTS of one with (equal keyframe PTS). */
    ctsOffsetMs?: number;
    /** Replaces a frame's packet timestamp (index -> ms relative to the stream start): misbehaving encoders. */
    tsOverride?: Map<number, number>;
  }[];
  audio: { id: number; src: Source }[];
  /** Added to every RTMP timestamp (mod 2^32). */
  tsBase?: number;
  /** "one": a secondary track's frame is sent before the primary's frame of the same timestamp. */
  secondFirst?: boolean;
  /** Number of video frames to send (default: all). */
  frames?: number;
}

/**
 * The message sequence of a multitrack stream: configurations, then video frames (all tracks at one timestamp together
 * for "many" / "manycodecs") interleaved with audio frames by timestamp. Track frames at the same index share DTS; the
 * frame type of a message is the first track's (the tracks of a "many" message must agree on keyframes).
 */
export function buildStream(o: StreamOptions): Msg[] {
  const base = o.tsBase ?? 0;
  const at = (ms: number): number => (base + ms) >>> 0;
  const out: Msg[] = [];
  const cfgV: MtTrack[] = o.video.map((v) => ({ trackId: v.id, cc: "avc1", data: v.src.avcC }));
  const cfgA: MtTrack[] = o.audio.map((a) => ({ trackId: a.id, cc: "mp4a", data: a.src.asc }));
  const pack = (kind: MultitrackKind, tracks: MtTrack[]): MtTrack[][] => (kind === "one" ? tracks.map((t) => [t]) : [tracks]);
  for (const t of pack(o.kind, cfgA)) out.push({ type: 8, ts: at(0), body: exAudioMultitrack(0, o.kind, t) });
  for (const t of pack(o.kind, cfgV)) out.push({ type: 9, ts: at(0), body: exVideoMultitrack(1, 0, o.kind, t) });

  const n = o.frames ?? o.video[0]!.src.frames.length;
  const timed: { ms: number; order: number; msg: Msg }[] = [];
  for (let i = 0; i < n; i++) {
    const dts = o.video[0]!.src.frames[i]!.dts;
    const perTrack = o.video.map((v) => {
      const f = v.src.frames[i]!;
      if (f.dts !== dts) throw new Error(`frame ${i}: DTS ${f.dts} != ${dts}`);
      return { v, f, track: { trackId: v.id, cc: "avc1", data: Buffer.concat([si24(f.cts + (v.ctsOffsetMs ?? 0)), f.nals]) } satisfies MtTrack };
    });
    if (o.kind !== "one" && perTrack.some((t) => t.f.key !== perTrack[0]!.f.key)) throw new Error(`frame ${i}: tracks of one message disagree on the keyframe`);
    if (o.kind === "one") {
      const ordered = o.secondFirst ? [...perTrack.slice(1), perTrack[0]!] : perTrack;
      for (const t of ordered) timed.push({ ms: dts, order: 0, msg: { type: 9, ts: at(t.v.tsOverride?.get(i) ?? dts), body: exVideoMultitrack(t.f.key ? 1 : 2, 1, "one", [t.track]) } });
    } else {
      timed.push({ ms: dts, order: 0, msg: { type: 9, ts: at(dts), body: exVideoMultitrack(perTrack[0]!.f.key ? 1 : 2, 1, o.kind, perTrack.map((t) => t.track)) } });
    }
  }
  const frames = o.audio[0]?.src.aac.length ?? 0;
  const lastMs = timed.length === 0 ? 0 : timed[timed.length - 1]!.ms;
  for (let j = 0; j < frames; j++) {
    const ts = o.audio[0]!.src.aac[j]!.ts;
    if (ts > lastMs) break;
    const tracks: MtTrack[] = o.audio.map((a) => ({ trackId: a.id, cc: "mp4a", data: a.src.aac[j]!.data }));
    for (const t of pack(o.kind, tracks)) timed.push({ ms: ts, order: 1, msg: { type: 8, ts: at(ts), body: exAudioMultitrack(1, o.kind, t) } });
  }
  timed.sort((a, b) => a.ms - b.ms || a.order - b.order); // stable
  return [...out, ...timed.map((t) => t.msg)];
}
