import { spawnSync } from "node:child_process";
import { FlvReader, type OutputVideoFrame } from "../../src/transcode/flvreader.js";
import type { VideoConfig } from "../../src/media/avc.js";

/** An H.264 FLV (libx264, no audio) from FFmpeg, read with the engine's `FlvReader`: its configuration and frames. */
export function encodedClip(o: { size?: string; fps?: number; seconds?: number; gop?: number; baseMs?: number; bframes?: number } = {}): { config: VideoConfig; frames: OutputVideoFrame[]; flv: Buffer } {
  const r = spawnSync(
    "ffmpeg",
    [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${o.size ?? "320x240"}:rate=${o.fps ?? 30}`, "-t", String(o.seconds ?? 2),
      "-c:v", "libx264", "-preset", "ultrafast", "-bf", String(o.bframes ?? 0), "-g", String(o.gop ?? 30), "-sc_threshold", "0", "-pix_fmt", "yuv420p", "-an",
      "-flvflags", "no_duration_filesize", "-f", "flv", "pipe:1",
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr.toString()}`);
  const frames: OutputVideoFrame[] = [];
  let config: VideoConfig | undefined;
  new FlvReader("video", o.baseMs ?? 0, { config: (c) => (config = c), video: (f) => frames.push(f) }).push(r.stdout);
  if (config === undefined) throw new Error("no configuration in the clip");
  return { config, frames, flv: r.stdout };
}
