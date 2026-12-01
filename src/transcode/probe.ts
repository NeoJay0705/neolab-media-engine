import { spawn } from "node:child_process";
import type { TranscodeConfig } from "../config/index.js";
import type { Logger } from "../log/index.js";
import type { TranscodeCapacity } from "./capacity.js";

/** D21 runtime probe timeout: a hung GPU is still detected quickly (with the CUDA cache written at start the probe takes about 1 s). */
export const PROBE_TIMEOUT_MS = 10_000;

/**
 * P11 D13 start check timeout. The first GPU probe on a machine without a CUDA compute cache JIT-compiles `scale_cuda` (about 7 s);
 * the start check is the one place where waiting is harmless, and 60 s leaves margin for slower CPUs.
 */
export const START_PROBE_TIMEOUT_MS = 60_000;

export interface ProbeOutcome {
  ok: boolean;
  /** Why it failed (exit status, spawn error, timeout, last stderr lines). */
  detail?: string;
}

/** Runs `ffmpegPath args...` and reports success (exit status 0 within `timeoutMs`). Injectable for tests. */
export type ProbeRunner = (ffmpegPath: string, args: readonly string[], timeoutMs: number) => Promise<ProbeOutcome>;

/**
 * D21 / P11 D13: the NVENC check and the CPU check. The GPU probe exercises the CUDA filter the sessions use (a real downscale
 * 512x288 -> 256x144 through `hwupload_cuda,scale_cuda`; NVENC rejects 128x72), so the start check compiles `scale_cuda` once and
 * writes it to the CUDA compute cache; later sessions load it from there instead of compiling within their input backlog limit.
 */
export const GPU_PROBE_ARGS: readonly string[] = [
  "-hide_banner",
  "-init_hw_device", "cuda=cu",
  "-filter_hw_device", "cu",
  "-f", "lavfi",
  "-i", "testsrc=size=512x288:rate=30",
  "-frames:v", "1",
  "-vf", "format=nv12,hwupload_cuda,scale_cuda=256:144:format=nv12",
  "-c:v", "h264_nvenc",
  "-f", "null",
  "-",
];
export const CPU_PROBE_ARGS: readonly string[] = ["-version"];

export const defaultProbeRunner: ProbeRunner = (ffmpegPath, args, timeoutMs) =>
  new Promise<ProbeOutcome>((resolve) => {
    let done = false;
    let stderr = "";
    const finish = (o: ProbeOutcome): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(o);
    };
    const child = spawn(ffmpegPath, [...args], { stdio: ["ignore", "ignore", "pipe"] });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ ok: false, detail: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    timer.unref(); // a probe in flight must not keep the process alive at shutdown
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    child.on("error", (e: NodeJS.ErrnoException) => finish({ ok: false, detail: `cannot run ${ffmpegPath}: ${e.code ?? e.message}` }));
    child.on("close", (code, signal) => {
      if (code === 0) finish({ ok: true });
      else {
        const tail = stderr.trim().split("\n").slice(-3).join(" | ");
        finish({ ok: false, detail: `exit ${code ?? `signal ${signal}`}${tail === "" ? "" : `: ${tail}`}` });
      }
    });
  });

type ProbeConfig = Pick<TranscodeConfig, "encoder" | "ffmpegPath" | "gpuProbeIntervalMs">;

const probeArgs = (encoder: "cpu" | "gpu"): readonly string[] => (encoder === "gpu" ? GPU_PROBE_ARGS : CPU_PROBE_ARGS);

/**
 * D21 start check. `none`: nothing. `cpu`: `ffmpeg -version`. `gpu`: the NVENC probe (with `START_PROBE_TIMEOUT_MS`, since a cold
 * CUDA cache makes the first run compile). Throws an Error with a clear
 * message when the encoder is unusable (the caller exits with code 1).
 */
export async function checkEncoderAtStart(cfg: ProbeConfig, runner: ProbeRunner = defaultProbeRunner): Promise<void> {
  if (cfg.encoder === "none") return;
  const o = await runner(cfg.ffmpegPath, probeArgs(cfg.encoder), START_PROBE_TIMEOUT_MS);
  if (o.ok) return;
  const what = cfg.encoder === "gpu" ? "transcode.encoder is \"gpu\" but the NVENC probe failed (is the NVIDIA driver and an FFmpeg with h264_nvenc available?)" : "transcode.encoder is \"cpu\" but FFmpeg cannot run";
  throw new Error(`${what}; transcode.ffmpegPath=${cfg.ffmpegPath}: ${o.detail ?? "unknown error"}`);
}

/**
 * The runtime probe (D21): after a session failure T8 calls `requestProbe()`. Concurrent requests share one run. A failed
 * probe sets the effective capacity limit to 0 (`TranscodeCapacity.setUsable(false)`) and retries every
 * `gpuProbeIntervalMs` until one succeeds. `encoder: none` never probes.
 */
export class EncoderProbe {
  private inflight: Promise<boolean> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(
    private readonly cfg: ProbeConfig,
    private readonly capacity: TranscodeCapacity,
    private readonly logger: Logger,
    private readonly runner: ProbeRunner = defaultProbeRunner,
  ) {}

  /** Resolves with the probe result (true when the encoder is usable). */
  requestProbe(): Promise<boolean> {
    if (this.cfg.encoder === "none") return Promise.resolve(true);
    if (this.stopped) return Promise.resolve(this.capacity.isUsable); // shutdown: no new process; the last known state
    this.inflight ??= this.run().finally(() => void (this.inflight = undefined));
    return this.inflight;
  }

  /** Stops the periodic probe (shutdown). */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async run(): Promise<boolean> {
    const encoder = this.cfg.encoder as "cpu" | "gpu";
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    let o: ProbeOutcome;
    try {
      o = await this.runner(this.cfg.ffmpegPath, probeArgs(encoder), PROBE_TIMEOUT_MS);
    } catch (e) {
      o = { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
    const was = this.capacity.isUsable;
    this.capacity.setUsable(o.ok);
    if (o.ok) {
      if (!was) this.logger.info("transcode encoder usable again", { encoder });
    } else {
      this.logger.warn("transcode encoder probe failed: capacity is 0", { encoder, detail: o.detail ?? "unknown", retryMs: this.cfg.gpuProbeIntervalMs });
      if (!this.stopped) {
        this.timer = setTimeout(() => void this.requestProbe(), this.cfg.gpuProbeIntervalMs);
        this.timer.unref();
      }
    }
    return o.ok;
  }
}
