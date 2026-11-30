import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Config } from "../../src/config/index.js";
import { createLogger, type Logger } from "../../src/log/index.js";
import type { InitInfo, PipelineOutput } from "../../src/media/pipeline.js";
import type { SinkControl } from "../../src/rtmp/sink.js";
import { goldenTrack } from "./golden.js";

export const HLS: Config["hls"] = {
  partTargetMs: 500,
  segmentTargetMs: 2000,
  maxSegmentDurationSec: 12,
  extraWindowSegments: 0,
  retentionMs: 60000,
};

export interface FlvTag {
  type: number;
  ts: number;
  body: Buffer;
}

/** Reads an FLV file into its tags (header and PreviousTagSize fields skipped). */
export function readFlv(path: string): FlvTag[] {
  const buf = readFileSync(path);
  if (buf.toString("latin1", 0, 3) !== "FLV") throw new Error("not an FLV file");
  let pos = buf.readUInt32BE(5) + 4;
  const tags: FlvTag[] = [];
  while (pos + 11 <= buf.length) {
    const type = buf[pos]!;
    const size = buf.readUIntBE(pos + 1, 3);
    const ts = buf.readUIntBE(pos + 4, 3) + buf[pos + 7]! * 0x1000000;
    const body = buf.subarray(pos + 11, pos + 11 + size);
    tags.push({ type, ts, body });
    pos += 11 + size + 4;
  }
  return tags;
}

export function ffmpegFlv(
  out: string,
  o: { size: string; fps: number | string; rate: number; seconds: number; gop: number; channels?: number },
): void {
  const r = spawnSync(
    "ffmpeg",
    [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `testsrc=size=${o.size}:rate=${o.fps}`,
      "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=${o.rate}`,
      "-t", String(o.seconds),
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", String(o.gop), "-sc_threshold", "0",
      "-c:a", "aac", ...(o.channels === undefined ? [] : ["-ac", String(o.channels)]), "-f", "flv", out,
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
}

export type Ev =
  | { e: "init"; version: number; bytes: Buffer; info: InitInfo }
  | { e: "segmentStart"; msn: number; initVersion: number; discontinuity: boolean; programDateTime: number }
  | { e: "part"; msn: number; index: number; durationSec: number; independent: boolean; bytes: Buffer }
  | { e: "hint"; msn: number; index: number }
  | { e: "segmentEnd"; msn: number; durationSec: number; frameRate: number }
  | { e: "end" }
  | { e: "ready" }
  | { e: "fail"; detail: string }
  | { e: "limitExceeded"; detail: string };

export interface Recorder {
  events: Ev[];
  output: PipelineOutput;
  ctl: SinkControl;
  logger: Logger;
  logs: Record<string, unknown>[];
  of<K extends Ev["e"]>(kind: K): Extract<Ev, { e: K }>[];
}

/** Records every PipelineOutput / SinkControl call, in order. */
export function recorder(): Recorder {
  const events = goldenTrack<Ev[]>([]);
  const logs: Record<string, unknown>[] = [];
  const output: PipelineOutput = {
    init: (version, bytes, info) => events.push({ e: "init", version, bytes, info }),
    segmentStart: (s) => events.push({ e: "segmentStart", ...s }),
    part: (p) => events.push({ e: "part", ...p }),
    hint: (n) => events.push({ e: "hint", ...n }),
    segmentEnd: (s) => events.push({ e: "segmentEnd", ...s }),
    end: () => events.push({ e: "end" }),
  };
  const ctl: SinkControl = {
    ready: () => events.push({ e: "ready" }),
    fail: (detail) => events.push({ e: "fail", detail }),
    limitExceeded: (detail) => events.push({ e: "limitExceeded", detail }),
  };
  const logger = createLogger((l) => logs.push(JSON.parse(l) as Record<string, unknown>));
  return {
    events,
    output,
    ctl,
    logger,
    logs,
    of: <K extends Ev["e"]>(kind: K) => events.filter((x): x is Extract<Ev, { e: K }> => x.e === kind),
  };
}

/** Event list without bulky bytes, for equality comparisons. */
export function digest(events: Ev[]): unknown[] {
  return events.map((x) =>
    "bytes" in x ? { ...x, bytes: createHash("sha1").update(x.bytes).digest("hex") } : x,
  );
}

export function feed(sink: { onAudio(ts: number, b: Buffer): void; onVideo(ts: number, b: Buffer): void }, tags: FlvTag[], tsOffset = 0): void {
  for (const t of tags) {
    if (t.type === 9) sink.onVideo(t.ts + tsOffset, t.body);
    else if (t.type === 8) sink.onAudio(t.ts + tsOffset, t.body);
  }
}

export function ffprobeStreams(path: string): { streams: { codec_name: string; width?: number; height?: number; sample_rate?: string }[] } {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", path], { encoding: "utf8" });
  if (r.status !== 0 || r.stderr) throw new Error(`ffprobe failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
}

/** Decodes the whole file; returns the exit status and everything ffmpeg printed at -v error. */
export function ffmpegDecode(path: string): { status: number | null; stderr: string } {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-f", "null", "-"], { encoding: "utf8" });
  return { status: r.status, stderr: r.stderr };
}
