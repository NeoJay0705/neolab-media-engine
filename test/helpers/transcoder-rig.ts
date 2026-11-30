import { createLogger } from "../../src/log/index.js";
import { parseAudioSpecificConfig, type AacConfig } from "../../src/media/aac.js";
import type { VideoConfig } from "../../src/media/avc.js";
import type { VideoSample } from "../../src/media/fmp4.js";
import { RenditionPipeline, type Misalignment } from "../../src/media/rendition.js";
import { TranscodeCapacity, type TranscodeLease } from "../../src/transcode/capacity.js";
import { planTranscode, type PlanSource, type TranscodePlan } from "../../src/transcode/plan.js";
import { createFfmpegTranscoderFactory, type SessionLike } from "../../src/transcode/transcoder.js";
import type { SessionHandlers, SessionOptions } from "../../src/transcode/session.js";
import type { LadderEntry, Transcoder, TranscoderHost } from "../../src/transcode/types.js";
import { audioAt, CFG, FRAME_MS, makeFrames, Rig, rec, video, type Frame, type Rec } from "./renditions.js";
import { encodedClip } from "./transcode-media.js";

/**
 * Deterministic harness for the transcoder (P9c T8a): the P9b `Rig` (scheduler, primary, shared audio) plus the real
 * `FfmpegTranscoder` on a `host` built like the pipeline's, with fake sessions that loop the source frames back as
 * encoder output. Time is the source time of the last fed frame.
 */

export const clipConfig = (size: string): VideoConfig => encodedClip({ size, seconds: 1 }).config;

export class FakeSession implements SessionLike {
  readonly written: VideoSample[] = [];
  readonly writtenAudio: { ptsMs: number; data: Buffer }[] = [];
  ended = false;
  closed = false;
  private readonly configured = new Set<number>();

  constructor(
    readonly opts: SessionOptions,
    readonly h: SessionHandlers,
    private readonly cfgFor: (output: number) => VideoConfig,
    /** Loops every written frame back as the output of every output. */
    public auto = true,
    /** Transcoded audio: the AAC configuration this session's audio output reports (with the first audio written). */
    private readonly aacFor?: () => AacConfig,
  ) {}

  /** The input does not end when `end()` is called: the session never reports `done` (an encoder that hangs at the end of its input). */
  hangOnEnd = false;
  private aacConfigured = false;

  writeVideo(f: VideoSample): void {
    this.written.push(f);
    if (this.auto) this.output(f);
  }

  writeAudio(f: { ptsMs: number; data: Buffer }): void {
    this.writtenAudio.push(f);
    const i = this.opts.outputs.findIndex((o) => o.kind === "audio");
    if (!this.auto || i < 0) return;
    if (!this.aacConfigured) {
      this.aacConfigured = true;
      this.h.audioConfig?.(i, this.aacFor?.() ?? parseAudioSpecificConfig(Buffer.from([0x11, 0x90])));
    }
    this.h.audio?.(i, f); // looped back as the AAC output
  }

  /** One frame on every output (or only `only`). */
  output(f: { dts: number; cts: number; keyframe: boolean; data?: Buffer }, only?: number): void {
    for (let i = 0; i < this.opts.outputs.length; i++) {
      if ((only !== undefined && i !== only) || this.opts.outputs[i]!.kind === "audio") continue;
      if (!this.configured.has(i)) {
        this.configured.add(i);
        this.h.config(i, this.cfgFor(i));
      }
      this.h.video(i, { dts: f.dts, cts: f.cts, keyframe: f.keyframe, data: f.data ?? Buffer.from([0, 0, 0, 1, 0x65]) });
    }
  }

  /** The input ended: every output reaches EOF and the process exits 0. */
  end(): void {
    this.ended = true;
    if (this.hangOnEnd) return;
    for (let i = 0; i < this.opts.outputs.length; i++) this.h.eof(i);
    this.h.done();
  }

  close(): void {
    this.closed = true;
  }

  stderrTail(): readonly string[] {
    return ["fake ffmpeg: last line"];
  }

  fail(kind: "exit" | "stall" | "flv_parse" | "input_backlog" | "spawn_error" = "exit", detail = `fake ${kind}`): void {
    this.h.failed({ kind, detail }, this.stderrTail());
  }
}

export interface TcRigOptions {
  /** The source as the plan sees it (default: H.264 1280x720, AAC). */
  source?: Partial<PlanSource>;
  ladder?: LadderEntry[];
  restartMaxDelayMs?: number;
  /** Also called on a failure / a restart (e.g. the real engine metrics). */
  hooks?: { failure(): void; restart(): void };
  /** The configuration a session's output `i` reports (default: 640x360). Receives the session's index (0 = first). */
  outputConfig?: (session: number, output: number) => VideoConfig;
  /** Source configurations (default: 1280x720). */
  video?: VideoConfig;
  /** Source keyframe interval in frames (default 25: every second at 25 fps). */
  keyEvery?: number;
}

export const E = (height: number, bitrate = 1_000_000, maxFrameRate = 30): LadderEntry => ({ height, bitrate, maxFrameRate });

/** Counters of the §5 metrics hooks and the probe. */
export interface Counters {
  failures: number;
  restarts: number;
  probes: number;
}

export class TcRig {
  readonly rig: Rig;
  readonly sessions: FakeSession[] = [];
  readonly renditions: { spec: { role: string; targetBitrate?: number }; rec: Rec; id: string }[] = [];
  readonly counters: Counters = { failures: 0, restarts: 0, probes: 0 };
  readonly logs: Record<string, unknown>[] = [];
  readonly capacity = new TranscodeCapacity(20);
  readonly lease: TranscodeLease;
  readonly plan: TranscodePlan;
  readonly misaligned: Misalignment[] = [];
  readonly followers: RenditionPipeline[] = [];
  readonly tc: Transcoder;
  readonly frames: Frame[];
  readonly configs: { video: VideoConfig; aac: AacConfig };
  clock = 0;
  private fed = 0;

  constructor(private readonly o: TcRigOptions = {}) {
    const video0 = o.video ?? clipConfig("1280x720");
    const aac = parseAudioSpecificConfig(Buffer.from([0x11, 0x90])); // AAC-LC 48 kHz stereo
    const base = new Rig({ configs: { video: video0, aac } });
    this.rig = base;
    this.configs = { video: video0, aac };
    const source: PlanSource = { width: video0.width, height: video0.height, videoCodec: "avc1", audioCodec: "aac", multitrack: false, h264Tracks: [], ...o.source };
    this.plan = planTranscode(o.ladder ?? [E(480), E(360)], source, { compatBitrateKbps: 6000, audioBitrateKbps: 128 });
    const lease = this.capacity.lease(this.plan.renditions.length);
    if (lease === undefined) throw new Error("no lease");
    this.lease = lease;
    const logger = createLogger((l) => this.logs.push(JSON.parse(l) as Record<string, unknown>));
    const outCfg = o.outputConfig ?? (() => clipConfig("640x360"));
    const cache = new Map<string, VideoConfig>();
    const cfgOf = (s: number, i: number): VideoConfig => {
      const k = `${s}:${i}`;
      if (!cache.has(k)) cache.set(k, outCfg(s, i));
      return cache.get(k)!;
    };
    const host: TranscoderHost = {
      connectionId: "conn-tc",
      streamId: "stream-tc",
      logger,
      config: { encoder: "cpu", ffmpegPath: "ffmpeg", maxEncoders: 20, compatBitrateKbps: 6000, audioBitrateKbps: 128, stallTimeoutMs: 3000, maxInputBufferMs: 2000, restartMaxDelayMs: o.restartMaxDelayMs ?? 30000, gpuProbeIntervalMs: 30000 },
      plan: this.plan,
      source: { video: video0, audio: this.configs.aac },
      lease: this.lease,
      addRendition: (spec) => {
        const r = rec();
        const entry = { spec, rec: r, id: String(this.renditions.length + 1) };
        this.renditions.push(entry);
        return { id: entry.id, ...r.out };
      },
      scheduler: { subscribe: (l) => base.scheduler.subscribe(l, true), requestDiscontinuity: () => base.scheduler.requestDiscontinuity() },
      sharedAudio: base.audio,
      cutter: CFG,
      createFollower: ({ output, onMisaligned }) => {
        const follower = new RenditionPipeline({
          cfg: CFG,
          logger,
          output,
          audio: base.audio,
          delayed: true,
          reportDiscBefore: true,
          onMisaligned: (m) => {
            this.misaligned.push(m);
            onMisaligned?.(m);
          },
        });
        this.followers.push(follower);
        return { follower, unsubscribe: base.scheduler.subscribe((c) => follower.command(c)) };
      },
    };
    const factory = createFfmpegTranscoderFactory({
      probe: { requestProbe: () => Promise.resolve(void this.counters.probes++ === undefined) },
      hooks: { failure: () => (this.counters.failures++, o.hooks?.failure()), restart: () => (this.counters.restarts++, o.hooks?.restart()) },
      now: () => this.clock,
      startSession: (opts, h) => {
        const index = this.sessions.length;
        const s = new FakeSession(opts, h, (i) => cfgOf(index, i));
        this.sessions.push(s);
        return s;
      },
    });
    this.tc = factory(host);
    this.frames = makeFrames({ count: 2000, keyEvery: o.keyEvery ?? 25 });
  }

  get last(): FakeSession {
    return this.sessions[this.sessions.length - 1]!;
  }

  /** Feeds the next `n` source frames the way the pipeline does (primary and transcoder see each one). */
  feed(n: number): void {
    for (let k = 0; k < n; k++) {
      const f = this.frames[this.fed++]!;
      this.clock = f.t;
      this.rig.audio.push(audioAt(f.t));
      const v = video(f);
      this.rig.scheduler.frame({ dts: v.dts, pts: v.dts + v.cts, keyframe: v.keyframe });
      if (this.rig.scheduler.open) {
        this.tc.pushVideo?.(v);
        this.rig.primary.r.pushVideo(v);
      }
    }
  }

  /** Feeds up to (excluding) source time `ms`. */
  feedTo(ms: number): void {
    this.feed(Math.max(0, Math.round(ms / FRAME_MS) - this.fed));
  }

  /** The `restartDelayMs` of every "transcoder session failed" warning. */
  failureDelays(): number[] {
    return this.logs.filter((l) => l.msg === "transcoder session failed").map((l) => l.restartDelayMs as number);
  }
}
