// Generates and validates the load-test sample (P4 design §5.1): .tmp/loadtest/sample-1080p60.flv, 64 s.
// CLI: node tools/loadtest/sample.mjs [--engine-cpu N]      Library: ensureSample(toolCpus) -> metadata
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { formatCpuList, parseArgs, planCpus, SAMPLE_META_PATH, SAMPLE_PATH, TMP_DIR } from "./common.mjs";

const DURATION_S = 64;
const FPS = 60;
const GOP_S = 2;

function ffprobePackets(path) {
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,size,flags", "-of", "json", path], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffprobe failed: ${r.stderr}`);
  return JSON.parse(r.stdout).packets;
}

/** Validates the sample with ffprobe and returns its measurements; throws when a requirement is not met. */
export function validateSample(path) {
  const packets = ffprobePackets(path);
  const videoBytes = packets.reduce((n, p) => n + Number(p.size), 0);
  const videoBitrate = (videoBytes * 8) / DURATION_S;
  const keyPts = packets.filter((p) => p.flags.includes("K")).map((p) => Number(p.pts_time)).sort((a, b) => a - b);
  const intervals = keyPts.slice(1).map((t, i) => Math.round((t - keyPts[i]) * 1000) / 1000);
  const fmt = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration,bit_rate", "-of", "json", path], { encoding: "utf8" });
  const format = JSON.parse(fmt.stdout).format;
  const totalBitrate = (statSync(path).size * 8) / DURATION_S;
  const problems = [];
  if (Math.abs(videoBitrate - 6e6) > 0.6e6) problems.push(`video bitrate ${videoBitrate} not within 6 Mbps +/- 10 %`);
  if (packets.length !== DURATION_S * FPS) problems.push(`${packets.length} video frames, expected ${DURATION_S * FPS}`);
  if (keyPts.length !== DURATION_S / GOP_S) problems.push(`${keyPts.length} keyframes, expected ${DURATION_S / GOP_S}`);
  if (intervals.some((d) => Math.abs(d - GOP_S) > 0.002)) problems.push(`keyframe intervals not all ${GOP_S} s: ${[...new Set(intervals)].join(", ")}`);
  const meta = {
    durationS: DURATION_S,
    videoFrames: packets.length,
    keyframes: keyPts.length,
    keyframeIntervalsS: [...new Set(intervals)],
    videoBitrateBps: Math.round(videoBitrate),
    totalBitrateBps: Math.round(totalBitrate),
    formatBitrateBps: Number(format.bit_rate),
    formatDurationS: Number(format.duration),
    bytes: statSync(path).size,
  };
  if (problems.length > 0) throw new Error(`sample validation failed: ${problems.join("; ")} (${JSON.stringify(meta)})`);
  return meta;
}

/** Generates the sample when absent, validates it, writes the metadata file and returns it. */
export function ensureSample(toolCpus) {
  mkdirSync(TMP_DIR, { recursive: true });
  if (!existsSync(SAMPLE_PATH)) {
    const tmp = `${SAMPLE_PATH}.partial.flv`;
    rmSync(tmp, { force: true });
    process.stderr.write("generating sample (about a minute)...\n");
    const args = [
      "-c", formatCpuList(toolCpus), "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `testsrc2=size=1920x1080:rate=${FPS}`,
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000",
      "-t", String(DURATION_S),
      "-vf", "noise=alls=12:allf=t+u",
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
      "-b:v", "6M", "-maxrate", "6M", "-bufsize", "12M",
      "-g", String(FPS * GOP_S), "-keyint_min", String(FPS * GOP_S), "-sc_threshold", "0",
      "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
      "-f", "flv", tmp,
    ];
    const r = spawnSync("taskset", args, { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr}`);
    renameSync(tmp, SAMPLE_PATH);
    rmSync(SAMPLE_META_PATH, { force: true });
  }
  if (existsSync(SAMPLE_META_PATH)) return JSON.parse(readFileSync(SAMPLE_META_PATH, "utf8"));
  const meta = validateSample(SAMPLE_PATH);
  writeFileSync(SAMPLE_META_PATH, JSON.stringify(meta, null, 2) + "\n");
  return meta;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const o = parseArgs(process.argv.slice(2), { "engine-cpu": 1 });
    const cpus = planCpus(Number(o["engine-cpu"] ?? 2));
    const meta = ensureSample(cpus.tools);
    process.stdout.write(JSON.stringify(meta, null, 2) + "\n");
  } catch (err) {
    process.stderr.write(`sample: ${err.message}\n`);
    process.exit(1);
  }
}
