import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exAudio, si24 } from "./codec-vectors.js";
import { RawRtmpClient } from "./rtmp-client.js";

/**
 * P9c T8b: sources with Opus / FLAC / AC-3 audio. FFmpeg 6.1 cannot write them into FLV, so the packets are built into mp4
 * and read back (ffprobe's packet table for position / size / time, the boxes for the configuration) and sent as E-RTMP
 * enhanced audio next to legacy H.264 video tags.
 */

export type SourceAudio = "opus" | "flac" | "ac3";

export interface AudioSource {
  codec: SourceAudio;
  avcC: Buffer;
  /** The enhanced SequenceStart payload (OpusHead / `fLaC` + STREAMINFO); none for AC-3. */
  audioConfig: Buffer | null;
  video: { ts: number; cts: number; key: boolean; nals: Buffer }[];
  audio: { ts: number; data: Buffer }[];
  seconds: number;
  path: string;
}

export interface AudioSourceOpts {
  seconds?: number;
  size?: string;
  fps?: number;
  /** Keyframe interval in frames. */
  gop?: number;
  channels?: number;
  rate?: number;
  /** A tone with a different frequency per channel count is not needed: a sine is enough for "audio is present". */
  freq?: number;
}

const ENCODER: Record<SourceAudio, string[]> = { opus: ["-c:a", "libopus", "-b:a", "96k"], flac: ["-c:a", "flac"], ac3: ["-c:a", "ac3", "-b:a", "192k"] };

function box(buf: Buffer, type: string): Buffer {
  const i = buf.indexOf(type, 0, "latin1");
  if (i < 4) throw new Error(`no ${type} box`);
  return buf.subarray(i + 4, i - 4 + buf.readUInt32BE(i - 4));
}

/** OpusHead (RFC 7845 §5.1), mapping family 0 (1 or 2 channels). */
export function opusHead(channels: number, preSkip = 312): Buffer {
  const h = Buffer.alloc(19);
  h.write("OpusHead", 0, "latin1");
  h[8] = 1;
  h[9] = channels;
  h.writeUInt16LE(preSkip, 10);
  h.writeUInt32LE(48000, 12);
  return h;
}

export function buildAudioSource(codec: SourceAudio, o: AudioSourceOpts = {}): AudioSource {
  const dir = mkdtempSync(join(tmpdir(), "audio-src-"));
  const path = join(dir, `src_${codec}.mp4`);
  const seconds = o.seconds ?? 30;
  const fps = o.fps ?? 25;
  const channels = o.channels ?? 2;
  const r = spawnSync(
    "ffmpeg",
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `testsrc2=size=${o.size ?? "1280x720"}:rate=${fps}`,
      "-f", "lavfi", "-i", `sine=frequency=${o.freq ?? 440}:sample_rate=${o.rate ?? 48000}`,
      "-t", String(seconds),
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-bf", "0", "-g", String(o.gop ?? fps), "-keyint_min", String(o.gop ?? fps), "-sc_threshold", "0",
      ...ENCODER[codec], "-ac", String(channels), ...(o.rate === undefined ? [] : ["-ar", String(o.rate)]),
      path,
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
  const buf = readFileSync(path);
  const probe = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_packets", "-show_entries", "stream=index,codec_type,time_base:packet=stream_index,pts,dts,pos,size,flags", "-of", "json", path], { maxBuffer: 1 << 28 }).toString(),
  ) as { streams: { index: number; codec_type: string; time_base: string }[]; packets: { stream_index: number; pts: string; dts: string; pos: string; size: string; flags: string }[] };
  const tb = new Map(probe.streams.map((s) => [s.index, Number(s.time_base.split("/")[0]) / Number(s.time_base.split("/")[1])]));
  const type = new Map(probe.streams.map((s) => [s.index, s.codec_type]));
  const ms = (v: string, i: number): number => Math.round(Number(v) * tb.get(i)! * 1000);
  const video: AudioSource["video"] = [];
  const audio: AudioSource["audio"] = [];
  for (const p of probe.packets) {
    const data = buf.subarray(Number(p.pos), Number(p.pos) + Number(p.size));
    if (type.get(p.stream_index) === "video") {
      const dts = ms(p.dts, p.stream_index);
      video.push({ ts: dts, cts: ms(p.pts, p.stream_index) - dts, key: p.flags.startsWith("K"), nals: data });
    } else audio.push({ ts: ms(p.pts, p.stream_index), data });
  }
  const shift = video[0]!.ts;
  for (const v of video) v.ts -= shift;
  const kept = audio.map((a) => ({ ts: a.ts - shift, data: a.data })).filter((a) => a.ts >= 0);
  const audioConfig = codec === "opus" ? opusHead(channels) : codec === "flac" ? Buffer.concat([Buffer.from("fLaC"), box(buf, "dfLa").subarray(4)]) : null;
  return { codec, avcC: Buffer.from(box(buf, "avcC")), audioConfig, video, audio: kept, seconds, path };
}

const CC: Record<SourceAudio, string> = { opus: "Opus", flac: "fLaC", ac3: "ac-3" };

export interface Msg {
  type: 8 | 9;
  ts: number;
  body: Buffer;
}

export interface MessageOpts {
  /** Opus: an empty SequenceStart (the header is synthesized from MultichannelConfig / stereo). */
  emptyOpusHead?: boolean;
  /** Opus: send a MultichannelConfig packet with this channel count before the SequenceStart. */
  multichannel?: number;
}

/** The message sequence of the source: configurations, then video and audio frames interleaved by timestamp. */
export function audioSourceMessages(s: AudioSource, o: MessageOpts = {}): Msg[] {
  const out: Msg[] = [];
  const cc = CC[s.codec];
  if (o.multichannel !== undefined) out.push({ type: 8, ts: 0, body: exAudio(4, cc, Buffer.from([2, o.multichannel, ...Array.from({ length: o.multichannel }, (_, i) => i)])) });
  if (s.audioConfig !== null) out.push({ type: 8, ts: 0, body: exAudio(0, cc, o.emptyOpusHead === true ? Buffer.alloc(0) : s.audioConfig) });
  out.push({ type: 9, ts: 0, body: Buffer.concat([Buffer.from([0x17, 0, 0, 0, 0]), s.avcC]) });
  const timed: { ts: number; order: number; msg: Msg }[] = [];
  for (const v of s.video) timed.push({ ts: v.ts, order: 0, msg: { type: 9, ts: v.ts, body: Buffer.concat([Buffer.from([v.key ? 0x17 : 0x27, 1]), si24(v.cts), v.nals]) } });
  for (const a of s.audio) timed.push({ ts: a.ts, order: 1, msg: { type: 8, ts: a.ts, body: exAudio(1, cc, a.data) } });
  timed.sort((a, b) => a.ts - b.ts || a.order - b.order);
  return [...out, ...timed.map((t) => t.msg)];
}

export interface AudioPublisher {
  client: RawRtmpClient;
  stop(): void;
  /** True once every message was sent. */
  done(): boolean;
}

/** Publishes the messages at real time over RTMP. */
export async function publishMessages(port: number, key: string, msgs: Msg[]): Promise<AudioPublisher> {
  const c = await RawRtmpClient.connect(port);
  await c.handshake();
  c.startPublish(key);
  await c.until(() => c.onStatus() !== undefined, "publish status");
  let stop = false;
  let finished = false;
  const t0 = Date.now();
  void (async () => {
    for (const m of msgs) {
      const wait = t0 + m.ts - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (stop || c.closed) return;
      c.sendMessage(m.type === 8 ? 6 : 7, m.type, 1, m.ts, m.body);
    }
    finished = true;
  })();
  return { client: c, stop: () => ((stop = true), c.destroy()), done: () => finished };
}

// ---- synthetic configurations (parser vectors, V9) ----

/** `fLaC` + the STREAMINFO block (type 0, last-block flag set, length 34) of the given rate / channels / bit depth. */
export function flacHeader(rate: number, channels: number, bits = 16): Buffer {
  const info = Buffer.alloc(34);
  info.writeUInt16BE(4096, 0); // min / max block size
  info.writeUInt16BE(4096, 2);
  // 20 bits rate, 3 bits channels - 1, 5 bits bits per sample - 1, 36 bits total samples
  const packed = BigInt(rate) << 44n | BigInt(channels - 1) << 41n | BigInt(bits - 1) << 36n;
  info.writeBigUInt64BE(packed, 10);
  return Buffer.concat([Buffer.from("fLaC"), Buffer.from([0x80, 0, 0, 34]), info]);
}

const AC3_ACMOD_CHANNELS = [2, 1, 2, 3, 3, 4, 4, 5];
export const ac3Layout = (acmod: number, lfeon: number): number => AC3_ACMOD_CHANNELS[acmod]! + lfeon;

/** An AC-3 frame header (syncinfo + the BSI up to `lfeon`) followed by filler bytes; only the header is meaningful. */
export function ac3Frame(o: { fscod: number; acmod: number; lfeon: number; frmsizecod?: number; bsid?: number }): Buffer {
  const bits: number[] = [];
  const put = (n: number, v: number): void => void Array.from({ length: n }, (_, i) => bits.push((v >> (n - 1 - i)) & 1));
  put(3, o.acmod);
  if ((o.acmod & 1) !== 0 && o.acmod !== 1) put(2, 1); // cmixlev
  if ((o.acmod & 4) !== 0) put(2, 1); // surmixlev
  if (o.acmod === 2) put(2, 0); // dsurmod
  put(1, o.lfeon);
  while (bits.length % 8 !== 0 || bits.length < 24) bits.push(0);
  const bsi = Buffer.alloc(bits.length / 8);
  bits.forEach((b, i) => (bsi[i >> 3]! |= b << (7 - (i & 7))));
  return Buffer.concat([Buffer.from([0x0b, 0x77, 0, 0, (o.fscod << 6) | (o.frmsizecod ?? 20), ((o.bsid ?? 8) << 3) | 0]), bsi, Buffer.alloc(64)]);
}
