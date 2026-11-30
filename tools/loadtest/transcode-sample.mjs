// Source samples of the transcoding load test (P9 V13): 1080p, 6 Mbps, 2 s keyframe interval, AAC 128 kbps 48 kHz, 64 s.
// H.264 -> FLV, HEVC -> Matroska (published with `-c copy -rtmp_enhanced_codecs hvc1`, E-RTMP).
// CLI: node tools/loadtest/transcode-sample.mjs --codec h264|hevc [--fps 30]      Library: ensureTranscodeSample({codec, fps})
// The 1080p60 H.264 sample is the P4 sample (sample.mjs); this module generates the other combinations on first use.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ensureSample } from "./sample.mjs";
import { formatCpuList, parseArgs, parseCpuList, SAMPLE_PATH, TMP_DIR } from "./common.mjs";

const DURATION_S = 64;
const GOP_S = 2;

export function samplePaths(codec, fps) {
  const ext = codec === "hevc" ? "mkv" : "flv";
  return { path: `${TMP_DIR}/sample-1080p${fps}-${codec}.${ext}`, meta: `${TMP_DIR}/sample-1080p${fps}-${codec}.json` };
}

function probe(path, fps, codec) {
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,size,flags", "-of", "json", path], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffprobe failed: ${r.stderr}`);
  const packets = JSON.parse(r.stdout).packets;
  const bytes = packets.reduce((n, p) => n + Number(p.size), 0);
  const keys = packets.filter((p) => p.flags.includes("K")).map((p) => Number(p.pts_time)).sort((a, b) => a - b);
  const intervals = [...new Set(keys.slice(1).map((t, i) => Math.round((t - keys[i]) * 1000) / 1000))];
  const st = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height,avg_frame_rate", "-of", "json", path], { encoding: "utf8" });
  const meta = {
    codec,
    fps,
    durationS: DURATION_S,
    videoFrames: packets.length,
    keyframes: keys.length,
    keyframeIntervalsS: intervals,
    videoBitrateBps: Math.round((bytes * 8) / DURATION_S),
    totalBitrateBps: Math.round((statSync(path).size * 8) / DURATION_S),
    streams: JSON.parse(st.stdout).streams,
  };
  const problems = [];
  if (packets.length !== DURATION_S * fps) problems.push(`${packets.length} frames, expected ${DURATION_S * fps}`);
  if (keys.length !== DURATION_S / GOP_S) problems.push(`${keys.length} keyframes, expected ${DURATION_S / GOP_S}`);
  if (intervals.some((d) => Math.abs(d - GOP_S) > 0.002)) problems.push(`keyframe intervals ${intervals.join(", ")}`);
  if (problems.length > 0) throw new Error(`sample validation failed: ${problems.join("; ")} ${JSON.stringify(meta)}`);
  return meta;
}

/** Returns {path, meta, publishArgs} (publishArgs: the ffmpeg options between `-i <path>` and the output URL). */
export function ensureTranscodeSample({ codec, fps }, cpus) {
  if (codec !== "h264" && codec !== "hevc") throw new Error(`--source must be h264 or hevc, got ${codec}`);
  if (!Number.isInteger(fps) || fps < 1) throw new Error(`invalid source fps ${fps}`);
  const publishArgs = codec === "hevc" ? ["-c", "copy", "-rtmp_enhanced_codecs", "hvc1", "-f", "flv"] : ["-c", "copy", "-f", "flv"];
  if (codec === "h264" && fps === 60) {
    // R10.5 / P4 sample.
    const meta = ensureSample(cpus ?? parseCpuList("0-15"));
    return { path: SAMPLE_PATH, meta, publishArgs };
  }
  const { path, meta: metaPath } = samplePaths(codec, fps);
  mkdirSync(TMP_DIR, { recursive: true });
  if (!existsSync(path)) {
    const tmp = `${path}.partial.${codec === "hevc" ? "mkv" : "flv"}`;
    rmSync(tmp, { force: true });
    process.stderr.write(`generating ${codec} 1080p${fps} sample...\n`);
    const gop = fps * GOP_S;
    const common = ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=1920x1080:rate=${fps}`, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", String(DURATION_S), "-vf", "noise=alls=12:allf=t+u"];
    const video =
      codec === "hevc"
        ? ["-c:v", "libx265", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-b:v", "6M", "-maxrate", "6M", "-bufsize", "12M", "-x265-params", `keyint=${gop}:min-keyint=${gop}:scenecut=0:open-gop=0:log-level=error`, "-tag:v", "hvc1"]
        : ["-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-b:v", "6M", "-maxrate", "6M", "-bufsize", "12M", "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0"];
    const audio = ["-c:a", "aac", "-b:a", "128k", "-ar", "48000"];
    const ffArgs = [...common, ...video, ...audio, "-f", codec === "hevc" ? "matroska" : "flv", tmp];
    const r = cpus === undefined ? spawnSync("ffmpeg", ffArgs, { encoding: "utf8" }) : spawnSync("taskset", ["-c", formatCpuList(cpus), "ffmpeg", ...ffArgs], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
    renameSync(tmp, path);
    rmSync(metaPath, { force: true });
  }
  if (existsSync(metaPath)) return { path, meta: JSON.parse(readFileSync(metaPath, "utf8")), publishArgs };
  const meta = probe(path, fps, codec);
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n");
  return { path, meta, publishArgs };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const o = parseArgs(process.argv.slice(2), { codec: 1, fps: 1 });
    const s = ensureTranscodeSample({ codec: o.codec ?? "h264", fps: Number(o.fps ?? 30) });
    process.stdout.write(JSON.stringify(s, null, 2) + "\n");
  } catch (err) {
    process.stderr.write(`transcode-sample: ${err.message}\n`);
    process.exit(1);
  }
}
