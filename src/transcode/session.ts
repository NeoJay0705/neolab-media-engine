import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import type { Logger } from "../log/index.js";
import type { AacConfig } from "../media/aac.js";
import type { VideoConfig } from "../media/avc.js";
import { VIDEO_TIMESCALE } from "../media/fmp4.js";
import { FlvFormatError, FlvReader, type OutputVideoFrame } from "./flvreader.js";
import { MkvWriter, type MkvTrack } from "./mkv.js";

/**
 * One FFmpeg process (P9 design D15, D16): Matroska on stdin, one FLV per output on fds 3.... The session reads every
 * output continuously (a blocked output pipe stalls all outputs of the process after about 1 s, F6), detects the
 * failures of D16 and reports exactly one of `done` / `failed`.
 */

export type SessionFailureKind =
  /** The process could not be started. */
  | "spawn_error"
  /** The process exited (or was killed) without the session ending it, or exited non-zero / left an output unfinished after it. */
  | "exit"
  /** An output is not a readable FLV. */
  | "flv_parse"
  /** More than `maxInputBufferMs` of media sit unwritten in the stdin pipe (FFmpeg does not keep up or is blocked). */
  | "input_backlog"
  /** No frame on one output for `stallTimeoutMs` while the input is fed. */
  | "stall"
  /** stdin broke and the process did not exit. */
  | "stdin_error"
  /** An output pipe failed. */
  | "output_error";

export interface SessionFailure {
  kind: SessionFailureKind;
  detail: string;
  /** Index of the output involved (stall, parse error), when known. */
  output?: number;
}

export interface SessionOutputSpec {
  readonly kind: "video" | "audio";
  /** The child's fd: `FIRST_OUTPUT_FD + index`. */
  readonly fd: number;
}

export interface SessionHandlers {
  /** The video configuration of output `i`. */
  config(i: number, config: VideoConfig): void;
  video(i: number, frame: OutputVideoFrame): void;
  /** T8b: the AAC output. */
  audioConfig?(i: number, config: AacConfig): void;
  audio?(i: number, frame: { ptsMs: number; data: Buffer }): void;
  /** Output `i` reached end of file. */
  eof(i: number): void;
  /** The session failed (the process is killed). Exactly one of `failed` / `done`, once; nothing after it. */
  failed(failure: SessionFailure, stderrTail: readonly string[]): void;
  /** After `end()`: the process exited with status 0 and every output ended. */
  done(): void;
}

export interface SessionOptions {
  ffmpegPath: string;
  args: readonly string[];
  tracks: readonly MkvTrack[];
  /** The video track number of `tracks` (none: an audio-only session). */
  videoTrack?: number;
  /** The audio track number of `tracks` (transcoded audio, D18). */
  audioTrack?: number;
  /** Session base: the first key frame's PTS, 90 kHz ticks. */
  baseTicks: number;
  outputs: readonly SessionOutputSpec[];
  maxInputBufferMs: number;
  stallTimeoutMs: number;
  logger: Logger;
  /** After `end()` the process gets this long to exit before SIGTERM (default 5000). */
  endGraceMs?: number;
  /** SIGTERM to SIGKILL (default 2000, D16). */
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

const STDERR_TAIL = 20;
const FIRST_FD = 3;

type State = "running" | "ending" | "dead";

export class FfmpegSession {
  private state: State = "running";
  private readonly child: ChildProcess;
  private readonly mkv: MkvWriter;
  private readonly now: () => number;
  private readonly readers: FlvReader[] = [];
  private readonly ended: boolean[];
  private readonly lastFrameAt: number[];
  private readonly stderrLines: string[] = [];
  private stderrRest = "";
  private readonly timers = new Set<NodeJS.Timeout>();
  private checkTimer: NodeJS.Timeout | undefined;
  private stdinBroken = false;
  private closed = false; // the child's `close` event happened
  private killTimer: NodeJS.Timeout | undefined;
  // input accounting
  private written = 0;
  private readonly marks: { end: number; ptsMs: number }[] = [];
  private markHead = 0;
  private lastPtsMs = 0;
  private firstWriteAt: number | undefined;
  private lastWriteAt = 0;
  private resumeAt = 0;
  private readonly baseMs: number;

  constructor(
    private readonly o: SessionOptions,
    private readonly h: SessionHandlers,
  ) {
    this.now = o.now ?? Date.now;
    this.baseMs = o.baseTicks / (VIDEO_TIMESCALE / 1000);
    o.outputs.forEach((s, i) => {
      if (s.fd !== FIRST_FD + i) throw new Error("session outputs must be on fds 3, 4, ... in order");
    });
    this.mkv = new MkvWriter(o.tracks);
    this.ended = o.outputs.map(() => false);
    this.lastFrameAt = o.outputs.map(() => 0);
    this.child = spawn(o.ffmpegPath, [...o.args], { stdio: ["pipe", "ignore", "pipe", ...o.outputs.map(() => "pipe" as const)], ...(o.env === undefined ? {} : { env: o.env }) });
    this.child.on("error", (e) => this.fail({ kind: "spawn_error", detail: e.message }));
    this.child.on("close", (code, signal) => this.onClose(code, signal));
    this.child.stdin!.on("error", () => this.onStdinError());
    this.child.stderr!.on("data", (d: Buffer) => this.onStderr(d));
    o.outputs.forEach((spec, i) => this.attachOutput(spec, i));
    this.checkTimer = setInterval(() => this.check(), Math.max(50, Math.min(500, Math.floor(o.stallTimeoutMs / 4))));
    this.checkTimer.unref();
    this.rawWrite(this.mkv.header());
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** The last 20 stderr lines (for the failure log). */
  stderrTail(): readonly string[] {
    return this.stderrRest === "" ? [...this.stderrLines] : [...this.stderrLines, this.stderrRest].slice(-STDERR_TAIL);
  }

  /** Writes one source video frame (decode order). Dropped when the session is not running. */
  writeVideo(f: { dts: number; cts: number; keyframe: boolean; data: Buffer }): void {
    if (this.state !== "running" || this.o.videoTrack === undefined) return;
    const ptsMs = Math.max(0, Math.round((f.dts + f.cts - this.o.baseTicks) / (VIDEO_TIMESCALE / 1000)));
    const t = this.now();
    this.markInput(t);
    this.rawWrite(this.mkv.block(this.o.videoTrack, ptsMs, f.keyframe, f.data, f.keyframe));
    this.lastPtsMs = Math.max(this.lastPtsMs, ptsMs);
    this.marks.push({ end: this.written, ptsMs });
    this.checkBacklog();
  }

  /**
   * One source audio frame, `ptsMs` in the same timeline as the video (session base not yet removed). A frame before the
   * base is dropped. The backlog is accounted like the video's (an audio-only session has nothing else).
   */
  writeAudio(f: { ptsMs: number; data: Buffer }): void {
    if (this.state !== "running" || this.o.audioTrack === undefined) return;
    const ptsMs = Math.round(f.ptsMs - this.baseMs);
    if (ptsMs < 0) return;
    this.markInput(this.now());
    this.rawWrite(this.mkv.block(this.o.audioTrack, ptsMs, true, f.data));
    this.lastPtsMs = Math.max(this.lastPtsMs, ptsMs);
    this.marks.push({ end: this.written, ptsMs });
    this.checkBacklog();
  }

  /** The input range is over: closes stdin; the outputs run to end of file and the process exits (then `done`). */
  end(): void {
    if (this.state !== "running") return;
    this.state = "ending";
    this.endStdin();
    this.after(this.o.endGraceMs ?? 5000, () => this.fail({ kind: "exit", detail: "the process did not exit after the end of the input" }));
  }

  /** The connection closed: no more callbacks. stdin end, then SIGTERM, then SIGKILL after 2 s. */
  close(): void {
    if (this.state === "dead") return;
    this.state = "dead";
    this.stopTimers();
    this.endStdin();
    this.terminate();
  }

  // ---- internals ----

  private isDead(): boolean {
    return this.state === "dead";
  }

  private rawWrite(b: Buffer): void {
    if (this.stdinBroken) return;
    this.written += b.length;
    this.child.stdin!.write(b);
  }

  private endStdin(): void {
    try {
      this.child.stdin!.end();
    } catch {
      /* already closed */
    }
  }

  /** SIGTERM now, SIGKILL after the grace period unless the process is gone. */
  private terminate(): void {
    if (this.closed) return;
    this.child.kill("SIGTERM");
    this.killTimer = setTimeout(() => {
      if (!this.closed) this.child.kill("SIGKILL");
    }, this.o.killGraceMs ?? 2000);
    this.killTimer.unref();
  }

  private after(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    t.unref();
    this.timers.add(t);
  }

  private stopTimers(): void {
    if (this.checkTimer !== undefined) clearInterval(this.checkTimer);
    this.checkTimer = undefined;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private markInput(t: number): void {
    // After an idle input (a publisher pause) the outputs may be quiet for a while: the stall clock restarts.
    if (this.firstWriteAt === undefined) {
      this.firstWriteAt = t;
      this.resumeAt = t;
    } else if (t - this.lastWriteAt > 1000) this.resumeAt = t;
    this.lastWriteAt = t;
  }

  /** Media (ms of source PTS) written but not yet taken by the pipe's reader. */
  private backlogMs(): number {
    const drained = this.written - this.child.stdin!.writableLength;
    while (this.markHead < this.marks.length && this.marks[this.markHead]!.end <= drained) this.markHead++;
    if (this.markHead > 1024) {
      this.marks.splice(0, this.markHead);
      this.markHead = 0;
    }
    const first = this.marks[this.markHead];
    return first === undefined ? 0 : this.lastPtsMs - first.ptsMs;
  }

  private checkBacklog(): void {
    if (this.state !== "running" && this.state !== "ending") return;
    const ms = this.backlogMs();
    if (ms > this.o.maxInputBufferMs) this.fail({ kind: "input_backlog", detail: `${ms} ms of media are waiting to be written to FFmpeg (limit ${this.o.maxInputBufferMs})` });
  }

  /** Periodic: backlog while no writes arrive, and the per-output stall (D16). */
  private check(): void {
    if (this.state !== "running") return;
    this.checkBacklog();
    if (this.state !== "running" || this.firstWriteAt === undefined) return;
    const t = this.now();
    if (t - this.lastWriteAt > this.o.stallTimeoutMs) return; // the input is not being fed
    for (let i = 0; i < this.lastFrameAt.length; i++) {
      const ref = Math.max(this.lastFrameAt[i]!, this.resumeAt);
      if (t - ref > this.o.stallTimeoutMs) {
        this.fail({ kind: "stall", detail: `no frame on output ${i} (fd ${this.o.outputs[i]!.fd}) for ${t - ref} ms while the input is fed`, output: i });
        return;
      }
    }
  }

  private attachOutput(spec: SessionOutputSpec, i: number): void {
    const stream = this.child.stdio[spec.fd] as Readable | null | undefined;
    if (!stream) throw new Error(`no pipe for fd ${spec.fd}`);
    const touch = (): void => void (this.lastFrameAt[i] = this.now());
    const reader = new FlvReader(spec.kind, this.baseMs, {
      config: (c) => this.h.config(i, c),
      video: (f) => {
        touch();
        this.h.video(i, f);
      },
      audioConfig: (c) => this.h.audioConfig?.(i, c),
      audio: (f) => {
        touch();
        this.h.audio?.(i, f);
      },
    });
    this.readers.push(reader);
    stream.on("data", (d: Buffer) => {
      if (this.state === "dead") return;
      try {
        reader.push(d);
      } catch (e) {
        if (this.isDead()) return; // a handler that failed the session
        if (e instanceof FlvFormatError) this.fail({ kind: "flv_parse", detail: e.message, output: i });
        else throw e;
      }
    });
    stream.on("end", () => {
      this.ended[i] = true;
      if (this.state !== "dead") this.h.eof(i);
    });
    stream.on("error", (e) => this.fail({ kind: "output_error", detail: `output ${i}: ${e.message}`, output: i }));
  }

  private onStdinError(): void {
    if (this.stdinBroken) return;
    this.stdinBroken = true;
    // The usual cause is the process having exited: its `close` event carries the real reason. Otherwise fail soon.
    if (this.state !== "dead") this.after(1000, () => this.fail({ kind: "stdin_error", detail: "writing to FFmpeg's stdin failed" }));
  }

  private onStderr(d: Buffer): void {
    const parts = (this.stderrRest + d.toString("utf8")).split(/\r?\n/);
    this.stderrRest = parts.pop() ?? "";
    for (const line of parts) {
      if (line === "") continue;
      this.stderrLines.push(line);
      if (this.stderrLines.length > STDERR_TAIL) this.stderrLines.shift();
      this.o.logger.debug("ffmpeg", { pid: this.child.pid, line });
    }
    if (this.stderrRest.length > 4096) this.stderrRest = this.stderrRest.slice(-4096);
  }

  private onClose(code: number | null, signal: NodeJS.Signals | null): void {
    this.closed = true;
    if (this.killTimer !== undefined) clearTimeout(this.killTimer);
    if (this.state === "dead") return;
    if (this.state === "ending" && code === 0 && this.ended.every(Boolean) && this.readers.every((r) => r.pending === 0)) {
      this.state = "dead";
      this.stopTimers();
      this.h.done();
      return;
    }
    const how = code !== null ? `exit status ${code}` : `signal ${signal ?? "?"}`;
    const unfinished = this.state === "ending" && code === 0 ? " (an output was cut off)" : "";
    this.fail({ kind: "exit", detail: `FFmpeg ${this.state === "ending" ? "ended with" : "exited unexpectedly: "}${how}${unfinished}` });
  }

  private fail(f: SessionFailure): void {
    if (this.state === "dead") return;
    this.state = "dead";
    this.stopTimers();
    this.endStdin();
    if (!this.closed) this.child.kill("SIGKILL");
    this.h.failed(f, this.stderrTail());
  }
}
