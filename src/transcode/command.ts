import type { VideoCodec } from "../media/avc.js";

/**
 * FFmpeg arguments of one transcoding session (P9 design D15, with the V11 spike's follow-up for the per-output frame-rate
 * cap). Everything that reaches the argument list is a validated number or a fixed string: no value from the hook or the
 * stream is ever spliced in as text.
 */

/** The source as the session sees it. `fps` is the source frame rate measured at session start. */
export interface CommandSource {
  readonly codec: VideoCodec;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
}

export interface CommandVideoOutput {
  /** Plan key (`compat`, `t0`, ...): returned in `videoOutputs` to map an fd back. */
  readonly key: string;
  /** Output height in pixels; rounded to an even number. */
  readonly height: number;
  /** bit/s */
  readonly bitrate: number;
  /** Frame rate cap; null = the source frame rate. */
  readonly maxFrameRate: number | null;
}

export interface CommandOptions {
  readonly encoder: "cpu" | "gpu";
  readonly source: CommandSource;
  readonly outputs: readonly CommandVideoOutput[];
  /** AAC output of the audio track (T8b): `-map 0:a:0` as an FLV on its own fd. */
  readonly audio?: { readonly bitrate: number };
}

export interface BuiltVideoOutput {
  readonly key: string;
  /** Output fd (the child's stdio index). */
  readonly fd: number;
  readonly width: number;
  readonly height: number;
  /** The effective frame rate after the cap (e). */
  readonly fps: number;
  /** The `-b:v` given to the encoder (GPU: scaled by source fps / e). */
  readonly encoderBitrate: number;
}

export interface BuiltCommand {
  readonly args: string[];
  readonly videoOutputs: BuiltVideoOutput[];
  readonly audioFd: number | undefined;
}

/** First fd of the outputs (0 stdin, 1 stdout, 2 stderr). */
export const FIRST_OUTPUT_FD = 3;

/** Output dimensions are even (4:2:0). */
const even = (x: number): number => Math.max(2, Math.round(x / 2) * 2);

function check(ok: boolean, what: string, v: unknown): void {
  if (!ok) throw new RangeError(`transcode command: invalid ${what}: ${String(v)}`);
}

/**
 * D15: `e = src / ceil(src / maxFrameRate - 0.01)`. The 0.01 absorbs the jitter of a measured rate (a 30.1 fps source with
 * a cap of 30 is not thinned). `maxFrameRate` null or at least the source rate gives `src`.
 */
export function effectiveFrameRate(src: number, maxFrameRate: number | null): number {
  if (maxFrameRate === null) return src;
  const k = Math.max(1, Math.ceil(src / maxFrameRate - 0.01));
  return src / k;
}

/** Output width: the even height times the source aspect, rounded to even. */
export function outputSize(source: Pick<CommandSource, "width" | "height">, height: number): { width: number; height: number } {
  const h = even(height);
  return { width: even((h * source.width) / source.height), height: h };
}

/** A decimal that is safe as an argument: integers as they are, others with 3 decimals. */
const num = (v: number): string => (Number.isInteger(v) ? String(v) : v.toFixed(3));

export function buildFfmpegArgs(o: CommandOptions): BuiltCommand {
  const s = o.source;
  check(o.encoder === "cpu" || o.encoder === "gpu", "encoder", o.encoder);
  check(Number.isInteger(s.width) && s.width >= 2 && s.width <= 16384, "source width", s.width);
  check(Number.isInteger(s.height) && s.height >= 2 && s.height <= 16384, "source height", s.height);
  check(Number.isFinite(s.fps) && s.fps >= 1 && s.fps <= 1000, "source frame rate", s.fps);
  check(o.outputs.length >= 1 || o.audio !== undefined, "outputs", o.outputs.length);
  const gpu = o.encoder === "gpu";
  const args: string[] = ["-hide_banner", "-loglevel", "warning", "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "1"];
  // CUDA decoding only when some video output uses it: an audio-only session has no video to decode (the input has no video track).
  if (gpu && o.outputs.length > 0) args.push("-hwaccel", "cuda", "-hwaccel_output_format", "cuda");
  args.push("-f", "matroska", "-i", "pipe:0", "-copyts");

  const videoOutputs: BuiltVideoOutput[] = [];
  let fd = FIRST_OUTPUT_FD;
  for (const r of o.outputs) {
    check(Number.isInteger(r.height) && r.height >= 2 && r.height <= 8640, "output height", r.height);
    check(Number.isInteger(r.bitrate) && r.bitrate >= 1000 && r.bitrate <= 200_000_000, "output bitrate", r.bitrate);
    check(r.maxFrameRate === null || (Number.isFinite(r.maxFrameRate) && r.maxFrameRate >= 1 && r.maxFrameRate <= 240), "maxFrameRate", r.maxFrameRate);
    const size = outputSize(s, r.height);
    const e = effectiveFrameRate(s.fps, r.maxFrameRate);
    const thin = e < s.fps;
    // Keeps every key frame (so every source keyframe has an output keyframe at its PTS) and otherwise a frame once 1/e has passed.
    const select = thin ? `select='isnan(prev_selected_t)+key+gte(t-prev_selected_t\\,${(1 / e - 0.0008).toFixed(4)})',` : "";
    args.push("-map", "0:v:0", "-an");
    if (gpu) {
      // NVENC takes its rate-control frame rate from the (unthinned) filter graph: the bitrate is scaled to give the target.
      const bitrate = Math.round((r.bitrate * s.fps) / e);
      args.push(
        "-vf", `${select}scale_cuda=${size.width}:${size.height}:format=nv12`,
        "-c:v", "h264_nvenc", "-preset", "p4", "-tune", "ll", "-rc", "cbr", "-b:v", String(bitrate),
        "-bf", "0", "-rc-lookahead", "0", "-zerolatency", "1", "-forced-idr", "1",
      );
      videoOutputs.push({ key: r.key, fd, ...size, fps: e, encoderBitrate: bitrate });
    } else {
      args.push(
        "-vf", `${select}scale=${size.width}:${size.height}`, "-pix_fmt", "yuv420p",
        "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-bf", "0", "-sc_threshold", "0",
        "-b:v", String(r.bitrate), "-maxrate", String(r.bitrate), "-bufsize", String(r.bitrate),
      );
      videoOutputs.push({ key: r.key, fd, ...size, fps: e, encoderBitrate: r.bitrate });
    }
    args.push("-force_key_frames", "source", "-g", "100000", "-enc_time_base", "1/1000");
    if (!gpu) args.push("-x264-params", `fps=${num(e)}`);
    args.push("-flush_packets", "1", "-flvflags", "no_duration_filesize", "-f", "flv", `pipe:${fd}`);
    fd++;
  }

  let audioFd: number | undefined;
  if (o.audio !== undefined) {
    check(Number.isInteger(o.audio.bitrate) && o.audio.bitrate >= 8000 && o.audio.bitrate <= 1_000_000, "audio bitrate", o.audio.bitrate);
    args.push("-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", String(o.audio.bitrate), "-flush_packets", "1", "-flvflags", "no_duration_filesize", "-f", "flv", `pipe:${fd}`);
    audioFd = fd;
    fd++;
  }
  return { args, videoOutputs, audioFd };
}
