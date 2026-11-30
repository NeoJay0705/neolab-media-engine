import { describe, expect, it } from "vitest";
import { buildFfmpegArgs, effectiveFrameRate, outputSize, type CommandOptions } from "../src/transcode/command.js";

/** P9c T8a: FFmpeg arguments from the plan, the config and the measured source rate (D15 and the V11 spike follow-up). */

const R = (key: string, height: number, bitrate: number, maxFrameRate: number | null) => ({ key, height, bitrate, maxFrameRate });
const LADDER = [R("t0", 720, 2_500_000, 30), R("t1", 480, 1_200_000, 30), R("t2", 360, 700_000, 30)];
const base = (o: Partial<CommandOptions> & Pick<CommandOptions, "encoder">): CommandOptions => ({ source: { codec: "avc1", width: 1920, height: 1080, fps: 30 }, outputs: LADDER, ...o });

/** The argument list of output `i` (from its `-map` to its `-f flv pipe:N`). */
function group(args: string[], i: number): string[] {
  const starts = args.map((a, k) => (a === "-map" ? k : -1)).filter((k) => k >= 0);
  const s = starts[i]!;
  const e = args.indexOf("-f", s + 1);
  return args.slice(s, args.indexOf("flv", e) + 2);
}
const after = (g: string[], flag: string): string => g[g.indexOf(flag) + 1]!;
const SELECT = "select='isnan(prev_selected_t)+key+gte(t-prev_selected_t\\,0.0325)',";

describe("effective frame rate (D15)", () => {
  it("e = src / ceil(src / maxFrameRate - 0.01)", () => {
    expect(effectiveFrameRate(60, 30)).toBe(30);
    expect(effectiveFrameRate(30, 30)).toBe(30);
    expect(effectiveFrameRate(30, 60)).toBe(30);
    expect(effectiveFrameRate(60, 60)).toBe(60);
    expect(effectiveFrameRate(60, 25)).toBe(20); // every third frame
    expect(effectiveFrameRate(50, 30)).toBe(25);
    expect(effectiveFrameRate(30000 / 1001, 30)).toBe(30000 / 1001); // 29.97 under a 30 cap: not thinned
    expect(effectiveFrameRate(60000 / 1001, 30)).toBeCloseTo(30000 / 1001, 9);
    expect(effectiveFrameRate(30.2, 30)).toBe(30.2); // the 0.01 absorbs measurement jitter
    expect(effectiveFrameRate(24, null)).toBe(24);
  });

  it("the output size is the even height times the source aspect, rounded to even; an odd source height is made even", () => {
    expect(outputSize({ width: 1920, height: 1080 }, 720)).toEqual({ width: 1280, height: 720 });
    expect(outputSize({ width: 1920, height: 1080 }, 360)).toEqual({ width: 640, height: 360 });
    expect(outputSize({ width: 1280, height: 721 }, 721)).toEqual({ width: 1282, height: 722 });
    expect(outputSize({ width: 854, height: 480 }, 360)).toEqual({ width: 640, height: 360 });
    expect(outputSize({ width: 1080, height: 1920 }, 480)).toEqual({ width: 270, height: 480 }); // portrait
  });
});

describe("CPU command", () => {
  it("1080p30 with a 30 fps cap: no select filter, x264 fps=30, the D15 flags in order, fds 3.. per output", () => {
    const b = buildFfmpegArgs(base({ encoder: "cpu" }));
    expect(b.args.slice(0, 15)).toEqual(["-hide_banner", "-loglevel", "warning", "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "1", "-f", "matroska", "-i", "pipe:0", "-copyts", "-map"]);
    expect(b.videoOutputs.map((o) => [o.key, o.fd, o.width, o.height, o.fps])).toEqual([["t0", 3, 1280, 720, 30], ["t1", 4, 854, 480, 30], ["t2", 5, 640, 360, 30]]);
    expect(group(b.args, 0)).toEqual([
      "-map", "0:v:0", "-an", "-vf", "scale=1280:720", "-pix_fmt", "yuv420p",
      "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-bf", "0", "-sc_threshold", "0",
      "-b:v", "2500000", "-maxrate", "2500000", "-bufsize", "2500000",
      "-force_key_frames", "source", "-g", "100000", "-enc_time_base", "1/1000", "-x264-params", "fps=30",
      "-flush_packets", "1", "-flvflags", "no_duration_filesize", "-f", "flv", "pipe:3",
    ]);
    expect(group(b.args, 2).at(-1)).toBe("pipe:5");
    expect(b.audioFd).toBeUndefined();
    expect(b.args.join(" ")).not.toContain("select");
    expect(b.args.join(" ")).not.toContain("-fpsmax");
    expect(b.args).not.toContain("-r");
    expect(b.args).not.toContain("-hwaccel");
  });

  it("a 60 fps source with a 30 fps cap: the select filter before scale, x264 fps=30; an uncapped 60 fps rendition has neither", () => {
    const b = buildFfmpegArgs(base({ encoder: "cpu", source: { codec: "avc1", width: 1920, height: 1080, fps: 60 }, outputs: [R("t0", 720, 3_000_000, 60), R("t1", 480, 1_200_000, 30)] }));
    const g0 = group(b.args, 0);
    expect(after(g0, "-vf")).toBe("scale=1280:720");
    expect(after(g0, "-x264-params")).toBe("fps=60");
    const g1 = group(b.args, 1);
    expect(after(g1, "-vf")).toBe(`${SELECT}scale=854:480`);
    expect(after(g1, "-x264-params")).toBe("fps=30");
    expect(after(g1, "-b:v")).toBe("1200000"); // CPU: the target bitrate, not scaled
    expect(b.videoOutputs.map((o) => o.fps)).toEqual([60, 30]);
  });

  it("59.94 fps with a cap of 30: e = 29.97, the select threshold 1/e - 0.0008 and x264 fps=29.970", () => {
    const b = buildFfmpegArgs(base({ encoder: "cpu", source: { codec: "avc1", width: 1920, height: 1080, fps: 60000 / 1001 }, outputs: [R("t0", 480, 1_200_000, 30)] }));
    const g = group(b.args, 0);
    expect(after(g, "-vf")).toBe("select='isnan(prev_selected_t)+key+gte(t-prev_selected_t\\,0.0326)',scale=854:480");
    expect(after(g, "-x264-params")).toBe("fps=29.970");
  });

  it("the compatibility rendition (no cap) of an odd-height source: even height and width; HEVC and AV1 sources use the same command", () => {
    for (const codec of ["hvc1", "av01"] as const) {
      const b = buildFfmpegArgs({ encoder: "cpu", source: { codec, width: 1280, height: 721, fps: 25 }, outputs: [R("compat", 721, 6_000_000, null)] });
      expect(b.videoOutputs[0]).toMatchObject({ width: 1282, height: 722, fps: 25 });
      expect(after(group(b.args, 0), "-vf")).toBe("scale=1282:722");
      expect(after(group(b.args, 0), "-x264-params")).toBe("fps=25");
    }
  });

  it("an audio output (T8b) is a last AAC FLV on the next fd", () => {
    const b = buildFfmpegArgs(base({ encoder: "cpu", audio: { bitrate: 128_000 } }));
    expect(b.audioFd).toBe(6);
    expect(b.args.slice(-14)).toEqual(["-map", "0:a:0", "-vn", "-c:a", "aac", "-b:a", "128000", "-flush_packets", "1", "-flvflags", "no_duration_filesize", "-f", "flv", "pipe:6"]);
  });
});

describe("GPU command", () => {
  it("NVDEC decode, scale_cuda, h264_nvenc cbr; no libx264 options and no -x264-params", () => {
    const b = buildFfmpegArgs(base({ encoder: "gpu" }));
    expect(b.args.slice(0, 13)).toEqual(["-hide_banner", "-loglevel", "warning", "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "1", "-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]);
    expect(group(b.args, 0)).toEqual([
      "-map", "0:v:0", "-an", "-vf", "scale_cuda=1280:720:format=nv12",
      "-c:v", "h264_nvenc", "-preset", "p4", "-tune", "ll", "-rc", "cbr", "-b:v", "2500000",
      "-bf", "0", "-rc-lookahead", "0", "-zerolatency", "1", "-forced-idr", "1",
      "-force_key_frames", "source", "-g", "100000", "-enc_time_base", "1/1000",
      "-flush_packets", "1", "-flvflags", "no_duration_filesize", "-f", "flv", "pipe:3",
    ]);
    expect(b.args).not.toContain("-x264-params");
    expect(b.args).not.toContain("-c:v h264_cuvid");
  });

  it("an audio-only session has no CUDA decode arguments (no video output to decode); with a video output they stay", () => {
    const audioOnly = buildFfmpegArgs(base({ encoder: "gpu", outputs: [], audio: { bitrate: 128_000 } }));
    expect(audioOnly.args).not.toContain("-hwaccel");
    expect(audioOnly.args).not.toContain("-hwaccel_output_format");
    expect(audioOnly.args.slice(0, 9)).toEqual(["-hide_banner", "-loglevel", "warning", "-flags", "low_delay", "-probesize", "32", "-analyzeduration", "1"]);
    expect(audioOnly.args.slice(9, 14)).toEqual(["-f", "matroska", "-i", "pipe:0", "-copyts"]);
    expect(audioOnly.audioFd).toBe(3);
    const withVideo = buildFfmpegArgs(base({ encoder: "gpu", outputs: [R("t0", 720, 2_500_000, 30)], audio: { bitrate: 128_000 } }));
    expect(withVideo.args).toContain("-hwaccel");
    expect(withVideo.audioFd).toBe(4);
  });

  it("the bitrate factor src / e: 60 -> 30 doubles -b:v (NVENC assumes the source rate), 60 -> 60 and 30 -> 30 do not", () => {
    const b = buildFfmpegArgs(base({ encoder: "gpu", source: { codec: "hvc1", width: 3840, height: 2160, fps: 60 }, outputs: [R("t0", 720, 3_000_000, 60), R("t1", 480, 1_200_000, 30), R("t2", 360, 600_000, 30)] }));
    expect(b.videoOutputs.map((o) => o.encoderBitrate)).toEqual([3_000_000, 2_400_000, 1_200_000]);
    expect(after(group(b.args, 1), "-b:v")).toBe("2400000");
    expect(after(group(b.args, 1), "-vf")).toBe(`${SELECT}scale_cuda=854:480:format=nv12`);
    expect(after(group(b.args, 0), "-vf")).toBe("scale_cuda=1280:720:format=nv12");
    const same = buildFfmpegArgs(base({ encoder: "gpu" }));
    expect(same.videoOutputs.map((o) => o.encoderBitrate)).toEqual([2_500_000, 1_200_000, 700_000]);
  });

  it("59.94 -> 29.97 gives a factor of 2 (rounded to an integer bit rate)", () => {
    const b = buildFfmpegArgs(base({ encoder: "gpu", source: { codec: "avc1", width: 1920, height: 1080, fps: 60000 / 1001 }, outputs: [R("t0", 480, 1_200_001, 30)] }));
    expect(b.videoOutputs[0]!.encoderBitrate).toBe(2_400_002);
  });
});

describe("only validated numbers reach the arguments", () => {
  const bad: [string, Partial<CommandOptions>][] = [
    ["a NaN source rate", { source: { codec: "avc1", width: 1920, height: 1080, fps: Number.NaN } }],
    ["a zero source rate", { source: { codec: "avc1", width: 1920, height: 1080, fps: 0 } }],
    ["a fractional source width", { source: { codec: "avc1", width: 1920.5, height: 1080, fps: 30 } }],
    ["a huge source height", { source: { codec: "avc1", width: 1920, height: 100000, fps: 30 } }],
    ["a fractional bitrate", { outputs: [R("t0", 720, 1000.5, 30)] }],
    ["a string bitrate", { outputs: [R("t0", 720, "1000000; rm -rf" as unknown as number, 30)] }],
    ["a height of 1", { outputs: [R("t0", 1, 1_000_000, 30)] }],
    ["an infinite frame cap", { outputs: [R("t0", 720, 1_000_000, Number.POSITIVE_INFINITY)] }],
    ["a zero cap", { outputs: [R("t0", 720, 1_000_000, 0)] }],
    ["an unknown encoder", { encoder: "x" as unknown as "cpu" }],
    ["no output at all", { outputs: [] }],
  ];
  it.each(bad)("%s is rejected", (_name, o) => {
    expect(() => buildFfmpegArgs(base({ encoder: "cpu", ...o }))).toThrow(RangeError);
  });

  it("every argument is a fixed word, a number, a size, a path of the form pipe:N, or a filter built from numbers", () => {
    const b = buildFfmpegArgs(base({ encoder: "cpu", source: { codec: "avc1", width: 1920, height: 1080, fps: 60 }, audio: { bitrate: 96_000 } }));
    for (const a of b.args) expect(a).toMatch(/^(-?[a-z][a-z0-9_:.-]*|[0-9]+|[0-9]+\/[0-9]+|pipe:[0-9]|0:[va]:0|fps=[0-9.]+|(select='isnan\(prev_selected_t\)\+key\+gte\(t-prev_selected_t\\,[0-9.]+\)',)?scale=[0-9]+:[0-9]+)$/);
  });
});
