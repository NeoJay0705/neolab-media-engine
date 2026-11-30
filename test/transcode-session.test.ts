import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/log/index.js";
import type { VideoConfig } from "../src/media/avc.js";
import { parseAvcC } from "../src/media/avc.js";
import type { OutputVideoFrame } from "../src/transcode/flvreader.js";
import { FfmpegSession, type SessionFailure, type SessionOptions } from "../src/transcode/session.js";
import { waitFor } from "./helpers/harness.js";

/** P9c T8a (D16): the FFmpeg session's I/O and failure detection, against a fake ffmpeg that misbehaves on purpose. */

const FAKE = new URL("./helpers/fake-ffmpeg.mjs", import.meta.url).pathname;
const AVCC = parseAvcC(Buffer.from("0142c00affe100166742c00ada109b0110000003001000000303c0f1226a01000468ce0fc8", "hex"));

interface Rig {
  session: FfmpegSession;
  configs: [number, VideoConfig][];
  frames: [number, OutputVideoFrame][];
  eofs: number[];
  failure(): SessionFailure | undefined;
  tail(): readonly string[];
  done(): boolean;
  calls: string[];
}

const sessions: FfmpegSession[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
});

function start(fake: Record<string, unknown>, o: Partial<SessionOptions> = {}, outputs = 2): Rig {
  const rig: Rig = { configs: [], frames: [], eofs: [], calls: [], failure: () => failure, tail: () => tail, done: () => done, session: undefined as unknown as FfmpegSession };
  let failure: SessionFailure | undefined;
  let tail: readonly string[] = [];
  let done = false;
  rig.session = new FfmpegSession(
    {
      ffmpegPath: FAKE,
      args: ["-f", "flv", ...Array.from({ length: outputs }, (_, i) => `pipe:${3 + i}`)],
      tracks: [{ kind: "video", number: 1, codec: "avc1", codecPrivate: AVCC.raw, width: 64, height: 64, defaultDurationNs: 33_333_333 }],
      videoTrack: 1,
      baseTicks: 90 * 1000,
      outputs: Array.from({ length: outputs }, (_, i) => ({ kind: "video" as const, fd: 3 + i })),
      maxInputBufferMs: 2000,
      stallTimeoutMs: 600,
      logger: createLogger(() => undefined),
      env: { ...process.env, FAKE_FFMPEG: JSON.stringify(fake) },
      ...o,
    },
    {
      config: (i, c) => rig.configs.push([i, c]),
      video: (i, f) => rig.frames.push([i, f]),
      eof: (i) => rig.eofs.push(i),
      failed: (f, t) => {
        rig.calls.push("failed");
        failure = f;
        tail = t;
      },
      done: () => {
        rig.calls.push("done");
        done = true;
      },
    },
  );
  sessions.push(rig.session);
  return rig;
}

const frame = (i: number, size = 10) => ({ dts: (1000 + i * 40) * 90, cts: 0, keyframe: i % 25 === 0, data: Buffer.alloc(size, 1) });
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("session I/O", () => {
  it("reads every output: a configuration, frames with the session base added back, EOF; end() closes stdin and the process exits 0 -> done", async () => {
    const r = start({ mode: "ok", intervalMs: 10 });
    for (let i = 0; i < 5; i++) r.session.writeVideo(frame(i));
    await waitFor(() => r.frames.length >= 10, 5000, "frames on both outputs");
    r.session.end();
    await waitFor(() => r.done(), 5000, "done");
    expect(r.calls).toEqual(["done"]);
    expect(r.configs.map(([i]) => i).sort()).toEqual([0, 1]);
    expect(r.configs[0]![1].width).toBe(64);
    expect(r.eofs.sort()).toEqual([0, 1]);
    for (const out of [0, 1]) {
      const f = r.frames.filter(([i]) => i === out).map(([, x]) => x);
      expect(f[0]!.dts).toBe(1000 * 90); // FLV ts 0 + base 1000 ms
      expect(f[1]!.dts).toBe(1010 * 90);
      expect(f[0]!.keyframe).toBe(true);
      expect(f[1]!.keyframe).toBe(false);
    }
  });

  it("an input that is not fed is not a stall: no frames for longer than stallTimeoutMs while nothing is written", async () => {
    const r = start({ mode: "silent" });
    r.session.writeVideo(frame(0));
    await new Promise((res) => setTimeout(res, 150));
    // the input stays idle: after one second the outputs were silent for more than 600 ms, but nothing was fed
    await new Promise((res) => setTimeout(res, 1300));
    expect(r.failure()).toBeUndefined();
    expect(r.calls).toEqual([]);
  });

  it("close(): no callbacks; stdin end + SIGTERM, then SIGKILL after the grace when the process ignores SIGTERM", async () => {
    const r = start({ mode: "hang", ignoreTerm: true }, { killGraceMs: 300 });
    r.session.writeVideo(frame(0));
    await waitFor(() => r.configs.length === 2, 5000, "configs");
    const pid = r.session.pid!;
    r.session.close();
    await new Promise((res) => setTimeout(res, 150));
    expect(alive(pid)).toBe(true); // SIGTERM ignored, SIGKILL not yet
    await waitFor(() => !alive(pid), 3000, "SIGKILL");
    expect(r.calls).toEqual([]);
  });
});

describe("session failures (D16)", () => {
  it("process exit: the cause, the exit status and the last 20 stderr lines (the earlier lines are not kept)", async () => {
    const r = start({ mode: "exit", lines: 30, code: 3 });
    await waitFor(() => r.failure(), 5000, "failure");
    expect(r.failure()).toMatchObject({ kind: "exit" });
    expect(r.failure()!.detail).toContain("exit status 3");
    expect(r.tail()).toHaveLength(20);
    expect(r.tail()[0]).toBe("fake ffmpeg line 10");
    expect(r.tail()[19]).toBe("fake ffmpeg line 29");
    expect(r.calls).toEqual(["failed"]);
  });

  it("a process that cannot be started: spawn_error", async () => {
    const r = start({}, { ffmpegPath: "/nonexistent/ffmpeg" });
    await waitFor(() => r.failure(), 5000, "failure");
    expect(r.failure()).toMatchObject({ kind: "spawn_error" });
    expect(r.failure()!.detail).toContain("ENOENT");
    expect(r.calls).toEqual(["failed"]);
  });

  it("an output that is not an FLV: flv_parse on that output; the process is killed", async () => {
    const r = start({ mode: "badflv" });
    r.session.writeVideo(frame(0));
    await waitFor(() => r.failure(), 5000, "failure");
    expect(r.failure()).toMatchObject({ kind: "flv_parse", output: 0 });
    expect(r.calls).toEqual(["failed"]);
    await waitFor(() => !alive(r.session.pid!), 3000, "process killed");
  });

  it("one output stalls while the input is fed: stall on that output (the others keep running)", async () => {
    const r = start({ mode: "stall", fd: 4, intervalMs: 20 }, { stallTimeoutMs: 600 });
    const t0 = Date.now();
    for (let i = 0; !r.failure() && Date.now() - t0 < 8000; i++) {
      r.session.writeVideo(frame(i));
      await new Promise((res) => setTimeout(res, 40));
    }
    expect(r.failure()).toMatchObject({ kind: "stall", output: 1 });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(600);
    expect(r.frames.some(([i]) => i === 0)).toBe(true);
    await waitFor(() => !alive(r.session.pid!), 3000, "process killed");
  });

  it("an encoder that goes silent on every output while the input is fed: stall", async () => {
    const r = start({ mode: "silent" }, { stallTimeoutMs: 500 });
    const t0 = Date.now();
    for (let i = 0; !r.failure() && Date.now() - t0 < 8000; i++) {
      r.session.writeVideo(frame(i));
      await new Promise((res) => setTimeout(res, 40));
    }
    expect(r.failure()).toMatchObject({ kind: "stall" });
  });

  it("stdin backlog over maxInputBufferMs of media (FFmpeg does not read): input_backlog", async () => {
    const r = start({ mode: "noread", intervalMs: 20 }, { maxInputBufferMs: 400, stallTimeoutMs: 60_000 });
    let i = 0;
    for (; i < 200 && !r.failure(); i++) {
      r.session.writeVideo(frame(i, 100_000));
      await new Promise((res) => setTimeout(res, 5));
    }
    expect(r.failure()).toMatchObject({ kind: "input_backlog" });
    expect(r.failure()!.detail).toMatch(/\d+ ms of media/);
    expect(i).toBeLessThan(60); // 400 ms of media = 10 frames at 40 ms, plus the pipe's own buffer
    await waitFor(() => !alive(r.session.pid!), 3000, "process killed");
  });

  it("after end(): a non-zero exit status is a failure", async () => {
    const r = start({ mode: "ok", exitCode: 5 });
    r.session.writeVideo(frame(0));
    await waitFor(() => r.configs.length === 2, 5000, "configs");
    r.session.end();
    await waitFor(() => r.failure(), 5000, "failure");
    expect(r.failure()!.detail).toContain("exit status 5");
    expect(r.calls).toEqual(["failed"]);
  });

  it("after end(): an output cut in the middle of a tag is a failure (an unfinished segment must not look complete)", async () => {
    const r = start({ mode: "truncate" });
    r.session.writeVideo(frame(0));
    await waitFor(() => r.configs.length === 2, 5000, "configs");
    r.session.end();
    await waitFor(() => r.failure(), 5000, "failure");
    expect(r.failure()!.detail).toContain("cut off");
  });

  it("a process that does not exit after end(): failure after the grace, the process is killed", async () => {
    const r = start({ mode: "hang" }, { endGraceMs: 300 });
    r.session.writeVideo(frame(0));
    await waitFor(() => r.configs.length === 2, 5000, "configs");
    r.session.end();
    await waitFor(() => r.failure(), 5000, "failure");
    expect(r.failure()!.detail).toContain("did not exit");
    await waitFor(() => !alive(r.session.pid!), 3000, "process killed");
  });
});
