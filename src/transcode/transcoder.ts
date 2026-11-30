import type { RenditionOutput } from "../hls/store.js";
import type { AacConfig } from "../media/aac.js";
import type { VideoConfig } from "../media/avc.js";
import type { VideoSample } from "../media/fmp4.js";
import type { SourceAudioConfig } from "../media/srcaudio.js";
import { announceWithFirstPart } from "../media/pipeline.js";
import { KEY_TOLERANCE_TICKS, type Misalignment, type RenditionPipeline } from "../media/rendition.js";
import type { SchedulerCommand } from "../media/scheduler.js";
import { buildFfmpegArgs, FIRST_OUTPUT_FD } from "./command.js";
import type { OutputVideoFrame } from "./flvreader.js";
import type { MkvTrack } from "./mkv.js";
import { updatePlan, type PlannedRendition, type TranscodePlan } from "./plan.js";
import { FfmpegSession, type SessionFailure, type SessionFailureKind, type SessionHandlers, type SessionOptions } from "./session.js";
import type { Transcoder, TranscoderFactory, TranscoderHost } from "./types.js";

/** First restart delay (P9 D16); it doubles up to `transcode.restartMaxDelayMs`. */
export const RESTART_DELAY_MS = 1000;

/** The part of a session the transcoder drives (tests inject a fake). */
export interface SessionLike {
  writeVideo(f: VideoSample): void;
  /** Transcoded audio (D18). */
  writeAudio(f: { ptsMs: number; data: Buffer }): void;
  end(): void;
  close(): void;
  stderrTail(): readonly string[];
}

export interface TranscoderDeps {
  /** D21: one probe after a failure. */
  probe: { requestProbe(): Promise<boolean> };
  /** §5 metrics. */
  hooks?: { failure(): void; restart(): void };
  now?: () => number;
  /** Starts a session (default: the FFmpeg process). */
  startSession?: (o: SessionOptions, h: SessionHandlers) => SessionLike;
}

type FailureKind = SessionFailureKind | "misaligned" | "end_timeout";

/** Standard frame rates: a measured rate close to one of them is snapped to it (ms timestamps make the measurement coarse). */
const STANDARD_RATES = [10, 12, 15, 20, 24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60, 100, 120000 / 1001, 120];

/**
 * Source frame rate from the first frames' DTS (D15: measured at session start). Fewer than two frames or no span: 30.
 * Exported for tests.
 */
export function measureFrameRate(dts: readonly number[]): number {
  if (dts.length < 2) return 30;
  const spanSec = (dts[dts.length - 1]! - dts[0]!) / 90000;
  if (!(spanSec > 0)) return 30;
  const m = (dts.length - 1) / spanSec;
  let best = m;
  let bestErr = Infinity;
  for (const s of STANDARD_RATES) {
    const err = Math.abs(m - s) / s;
    if (err < bestErr) {
      bestErr = err;
      best = s;
    }
  }
  const rate = bestErr <= 0.015 ? best : Math.round(m * 100) / 100;
  return Math.min(1000, Math.max(1, rate));
}

interface Slot {
  planned: PlannedRendition;
  follower: RenditionPipeline;
  unsubscribe: () => void;
  removed: boolean;
  /** The configuration last given to the follower. */
  applied: VideoConfig | null;
  /** The configuration of the last init the follower emitted (D17). */
  lastInit: Buffer | null;
  /** D17: a changed configuration after a restart: the output is discarded until the next `start`. */
  held: VideoConfig | null;
  /** After a D17 resume: frames before this PTS (the keyframe of the resume `start`) are still discarded. */
  resumeKeyPts: number | null;
}

interface AudioFrame {
  ptsMs: number;
  data: Buffer;
}

interface Run {
  readonly id: number;
  readonly start: Extract<SchedulerCommand, { type: "start" }>;
  /** The session follows a failure (D16 restart, D17). */
  readonly restart: boolean;
  /** The session started at a keyframe without a scheduler `start` (the AAC configuration did not exist yet): the segment that follows decides its discontinuity. */
  readonly synthetic: boolean;
  state: "running" | "ending" | "dead";
  session: SessionLike | undefined;
  readonly outputs: { slot: Slot; keyframes: number }[];
  /** The session takes the source video (some video rendition is planned). */
  readonly video: boolean;
  /** Transcoded audio: the output index of the AAC output (-1: none) and whether it passed the end of a first segment (D16 delay reset). */
  readonly audioIndex: number;
  audioDone: boolean;
  /** PTS of the `start` commands since the session began (to recognise completed segments). */
  readonly keys: number[];
  readonly firstFrameAt: number;
}

interface Pending {
  readonly start: Extract<SchedulerCommand, { type: "start" }>;
  /** Transcoded audio before the first segment: the session starts at a keyframe without a scheduler `start` (D9, D18). */
  readonly synthetic: boolean;
  readonly restart: boolean;
  readonly frames: VideoSample[];
  readonly audio: AudioFrame[];
}

/** Frames collected before FFmpeg starts, to measure the source rate: at least this many and this much media. */
const MEASURE_FRAMES = 8;
const MEASURE_MS = 200;
const MEASURE_MAX_MS = 1000;

/**
 * The per-connection transcoder (P9 design D15-D19): a store rendition and a delayed follower per planned video
 * rendition, and one FFmpeg session at a time that encodes all of them. See the design for the lifecycle; the short form:
 * a session starts at a scheduler `start`, ends at a source discontinuity, and a failure puts every follower in outage
 * until a later session (after a doubling delay) recovers at a `start`.
 */
class FfmpegTranscoder implements Transcoder {
  private readonly slots: Slot[] = [];
  private plan: TranscodePlan;
  private srcVideo: VideoConfig;
  /** The AAC configuration of the shared audio: the source's, or FFmpeg's AAC output (transcoded audio). */
  private aac: AacConfig | null;
  /** Transcoded audio: the source audio the session's input track describes. */
  private srcAudio: SourceAudioConfig | null;
  private run: Run | null = null;
  private pending: Pending | null = null;
  /** D17 for the AAC output: a changed configuration after a restart, applied at the next (discontinuity) `start`; its frames are discarded until then. */
  private heldAac: AacConfig | null = null;
  private runSeq = 0;
  private closed = false;
  private unsubscribe: (() => void) | undefined;
  /** D16: nothing restarts before this time. */
  private notBefore = 0;
  private delayMs = RESTART_DELAY_MS;
  /** A failure happened and no session has started since. */
  private needRestart = false;
  private readonly now: () => number;

  constructor(
    private readonly host: TranscoderHost,
    private readonly deps: TranscoderDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.plan = host.plan;
    this.srcVideo = host.source.video;
    this.aac = host.source.audio;
    this.srcAudio = host.source.audioSource ?? null;
    // Called before every other listener (the primary's too): on every command this transcoder acts first (recovery before anyone sees a `start`).
    this.unsubscribe = host.scheduler.subscribe((c) => this.onCommand(c));
    for (const planned of host.plan.renditions) this.slots.push(this.addSlot(planned));
  }

  private addSlot(planned: PlannedRendition): Slot {
    const slot: Slot = { planned, follower: undefined as unknown as RenditionPipeline, unsubscribe: () => undefined, removed: false, applied: null, lastInit: null, held: null, resumeKeyPts: null };
    const raw: RenditionOutput = announceWithFirstPart(this.host.addRendition!({ role: planned.role, targetBitrate: planned.bitrate }));
    const output: RenditionOutput = {
      id: raw.id,
      init: (version, bytes, info) => {
        slot.lastInit = slot.applied?.raw ?? null;
        raw.init(version, bytes, info);
      },
      segmentStart: (s) => raw.segmentStart(s),
      part: (p) => raw.part(p),
      hint: (h) => raw.hint(h),
      segmentEnd: (s) => raw.segmentEnd(s),
      end: () => raw.end(),
    };
    const { follower, unsubscribe } = this.host.createFollower({ output, onMisaligned: (m) => this.onMisaligned(slot, m) });
    slot.follower = follower;
    slot.unsubscribe = unsubscribe;
    follower.setConfigs(null, this.aac);
    return slot;
  }

  private get live(): Slot[] {
    return this.slots.filter((s) => !s.removed);
  }

  /** The source audio is transcoded to AAC by the session (D18). */
  private get audioOn(): boolean {
    return this.plan.audio.transcode && this.srcAudio !== null;
  }

  /** The session has something to encode. */
  private get canRun(): boolean {
    return this.live.length > 0 || this.audioOn;
  }

  // ---- scheduler commands ----

  private onCommand(c: SchedulerCommand): void {
    if (this.closed) return;
    if (c.type === "start") {
      this.onStart(c);
    } else if (c.type === "end" && c.reason !== "keyframe") {
      // A source discontinuity (or the end of the connection): this range is over.
      this.pending = null;
      this.heldAac = null; // the next `start` is a discontinuity anyway: the next session's configuration applies at once
      for (const s of this.slots) {
        s.held = null;
        s.resumeKeyPts = null;
      }
      const run = this.run;
      if (run !== null && run.state === "running") {
        run.state = "ending";
        this.info("transcoder session ending", { reason: c.reason });
        run.session?.end();
      }
    }
  }

  private onStart(c: Extract<SchedulerCommand, { type: "start" }>): void {
    const run = this.run;
    if (run !== null && run.state === "running") run.keys.push(c.keyPts);
    // D17: the discontinuity start a changed configuration asked for: the held outputs resume at its keyframe.
    const aac = this.heldAac;
    if (aac !== null) {
      // The AAC output of the restarted session: its configuration applies before any follower (or the primary) sees this `start`.
      this.heldAac = null;
      this.aac = aac;
      for (const s of this.live) s.follower.setConfigs(s.applied, aac);
      this.host.audio?.config(aac);
      this.host.sharedAudio.setOutage(false);
    }
    for (const s of this.live) {
      if (s.held === null) continue;
      const cfg = s.held;
      s.held = null;
      s.resumeKeyPts = c.keyPts;
      s.applied = cfg;
      s.follower.setConfigs(cfg, this.aac);
      s.follower.setOutage(false);
    }
    if (run !== null && run.state === "running") return;
    if (run !== null && this.pending !== null && !this.pending.synthetic) {
      // The session still has not ended after a whole segment: the earlier pending `start` would be stranded by this one.
      this.stalePending((c.keyPts - this.pending.start.keyPts) / 90);
      return;
    }
    this.beginPending(c, false); // no session: start one here when the restart delay has passed (a session in `ending` is waited for)
  }

  /** A session starts at this keyframe once enough is known: the restart delay has passed and something is to be encoded. */
  private beginPending(c: Extract<SchedulerCommand, { type: "start" }>, synthetic: boolean): void {
    if (this.now() < this.notBefore || !this.canRun) return;
    this.pending = { start: c, synthetic, restart: this.needRestart, frames: [], audio: [] };
    // The followers (and the shared audio) resume at this `start` (they see it right after this call).
    for (const s of this.live) s.follower.setOutage(false);
    if (this.audioOn) this.host.sharedAudio.setOutage(false);
    if (this.live.length === 0) this.trySpawn(); // audio only: nothing to measure
  }

  /** Transcoded audio (D18): a keyframe before the AAC configuration exists (no segment can start): the session starts here. */
  prestart(f: VideoSample): void {
    if (this.closed || !this.audioOn) return;
    if ((this.run === null || this.run.state === "ending") && this.pending === null) {
      const keyPts = f.dts + f.cts;
      this.beginPending({ type: "start", msn: -1, keyDts: f.dts, keyPts, discontinuity: false, programDateTime: 0, discBefore: 0 }, true);
    }
    this.pushVideo(f);
  }

  // ---- source frames ----

  pushVideo(f: VideoSample): void {
    if (this.closed) return;
    const run = this.run;
    if (run !== null && run.state === "running") {
      if (run.video) run.session?.writeVideo(f);
      return;
    }
    const p = this.pending;
    if (p === null || this.live.length === 0) return;
    p.frames.push(f);
    const spanMs = (f.dts - p.frames[0]!.dts) / 90;
    if (spanMs > this.host.config.maxInputBufferMs) {
      this.stalePending(spanMs);
      return;
    }
    this.trySpawn();
  }

  /** Transcoded audio (D18): one source audio frame, `ptsMs` on the source timeline. */
  pushAudio(f: AudioFrame): void {
    if (this.closed || !this.audioOn) return;
    const run = this.run;
    if (run !== null && run.state === "running") {
      run.session?.writeAudio(f);
      return;
    }
    const p = this.pending;
    if (p === null || f.ptsMs < p.start.keyPts / 90) return;
    p.audio.push(f);
    if (f.ptsMs - p.audio[0]!.ptsMs > this.host.config.maxInputBufferMs) this.stalePending(f.ptsMs - p.audio[0]!.ptsMs);
  }

  /**
   * The pending session waited longer than `maxInputBufferMs` for the ending one: its `start` would be stranded (the followers
   * wait for a keyframe no session delivers). The stalled session is terminated and counts as a failure (outage on every
   * follower and on the shared audio, so the `start` is consumed as a gap; backoff, metrics and a probe as any failure).
   */
  private stalePending(spanMs: number): void {
    this.warn("transcoder waited too long for the previous session to end: terminating it, this range is a gap", { spanMs });
    const run = this.run;
    const tail = run?.session?.stderrTail() ?? [];
    if (run !== null && run.state !== "dead") run.session?.close();
    this.onFailed(run, { kind: "end_timeout", detail: `the previous session did not end within ${this.host.config.maxInputBufferMs} ms of input` }, tail);
  }

  sourceAudio(cfg: SourceAudioConfig): void {
    if (!this.closed) this.srcAudio = cfg; // the session that follows the discontinuity uses it
  }

  /** The source rate is known once enough frames arrived; a session in `ending` is waited for. */
  private trySpawn(): void {
    const p = this.pending;
    if (p === null || this.run !== null || this.closed) return;
    if (this.live.length > 0) {
      const spanMs = p.frames.length === 0 ? 0 : (p.frames[p.frames.length - 1]!.dts - p.frames[0]!.dts) / 90;
      const enough = (p.frames.length >= MEASURE_FRAMES && spanMs >= MEASURE_MS) || (p.frames.length >= 2 && spanMs >= MEASURE_MAX_MS);
      if (!enough) return;
    }
    this.pending = null;
    this.spawn(p);
  }

  private spawn(p: Pending): void {
    const slots = this.live;
    const audioSrc = this.audioOn ? this.srcAudio : null;
    if (slots.length === 0 && audioSrc === null) return;
    const fps = slots.length === 0 ? 30 : measureFrameRate(p.frames.map((f) => f.dts));
    const src = this.srcVideo;
    const built = buildFfmpegArgs({
      encoder: this.host.config.encoder === "gpu" ? "gpu" : "cpu",
      source: { codec: src.codec, width: src.width, height: src.height, fps },
      outputs: slots.map((s) => ({ key: s.planned.key, height: s.planned.height, bitrate: s.planned.bitrate, maxFrameRate: s.planned.maxFrameRate })),
      ...(audioSrc === null ? {} : { audio: { bitrate: this.plan.audio.bitrate } }),
    });
    const tracks: MkvTrack[] = [];
    if (slots.length > 0) tracks.push({ kind: "video", number: 1, codec: src.codec, codecPrivate: src.raw, width: src.width, height: src.height, defaultDurationNs: 1e9 / fps });
    if (audioSrc !== null) {
      tracks.push({
        kind: "audio",
        number: 2,
        codec: audioSrc.codec,
        ...(audioSrc.raw.length === 0 ? {} : { codecPrivate: audioSrc.raw }),
        sampleRate: audioSrc.sampleRate,
        channels: audioSrc.channels,
        ...(audioSrc.preSkip === undefined ? {} : { preSkip: audioSrc.preSkip }),
      });
    }
    const run: Run = {
      id: ++this.runSeq,
      start: p.start,
      restart: p.restart,
      state: "running",
      session: undefined,
      synthetic: p.synthetic,
      outputs: slots.map((slot) => ({ slot, keyframes: 0 })),
      video: slots.length > 0,
      audioIndex: built.audioFd === undefined ? -1 : built.audioFd - FIRST_OUTPUT_FD,
      audioDone: false,
      // A synthetic start is no segment: the segments are the `start`s that follow.
      keys: p.synthetic ? [] : [p.start.keyPts],
      firstFrameAt: this.now(),
    };
    const handlers: SessionHandlers = {
      config: (i, cfg) => this.onOutputConfig(run, i, cfg),
      video: (i, f) => this.onOutputFrame(run, i, f),
      audioConfig: (_i, cfg) => this.onAacConfig(run, cfg),
      audio: (_i, f) => this.onAacFrame(run, f),
      eof: (i) => this.onEof(run, i),
      failed: (f, tail) => this.onFailed(run, f, tail),
      done: () => this.onDone(run),
    };
    const opts: SessionOptions = {
      ffmpegPath: this.host.config.ffmpegPath,
      args: built.args,
      tracks,
      ...(slots.length > 0 ? { videoTrack: 1 } : {}),
      ...(audioSrc === null ? {} : { audioTrack: 2 }),
      baseTicks: p.start.keyPts,
      outputs: [...built.videoOutputs.map((o) => ({ kind: "video" as const, fd: o.fd })), ...(built.audioFd === undefined ? [] : [{ kind: "audio" as const, fd: built.audioFd }])],
      maxInputBufferMs: this.host.config.maxInputBufferMs,
      stallTimeoutMs: this.host.config.stallTimeoutMs,
      logger: this.host.logger,
    };
    this.run = run;
    if (p.restart) {
      this.needRestart = false;
      this.deps.hooks?.restart();
    }
    this.info("transcoder session start", {
      msn: p.start.msn,
      restart: p.restart,
      encoder: this.host.config.encoder,
      sourceFps: fps,
      renditions: built.videoOutputs.map((o) => ({ key: o.key, width: o.width, height: o.height, fps: o.fps, bitrate: o.encoderBitrate })),
      ...(audioSrc === null ? {} : { audio: { source: audioSrc.codec, sampleRate: audioSrc.sampleRate, channels: audioSrc.channels, bitrate: this.plan.audio.bitrate } }),
    });
    try {
      run.session = (this.deps.startSession ?? ((o, h) => new FfmpegSession(o, h)))(opts, handlers);
    } catch (e) {
      this.onFailed(run, { kind: "spawn_error", detail: e instanceof Error ? e.message : String(e) }, []);
      return;
    }
    // A handler may have ended the run during the call (a synchronous failure).
    if (run.state === "dead") {
      run.session.close();
      return;
    }
    // What was collected while measuring, interleaved by time (the audio of the same range follows its video).
    let ai = 0;
    for (const f of p.frames) {
      while (ai < p.audio.length && p.audio[ai]!.ptsMs * 90 <= f.dts) run.session.writeAudio(p.audio[ai++]!);
      if (run.video) run.session.writeVideo(f);
    }
    while (ai < p.audio.length) run.session.writeAudio(p.audio[ai++]!);
  }

  // ---- session output ----

  private onOutputConfig(run: Run, i: number, cfg: VideoConfig): void {
    if (run.state === "dead" || run !== this.run) return;
    const slot = run.outputs[i]!.slot;
    if (slot.removed) return;
    if (slot.held !== null) {
      slot.held = cfg;
      return;
    }
    // Checked before the "already applied" return: a configuration applied at a resume whose init never reached the output
    // (the session failed before its first part) is still not the init the follower emitted.
    if (run.restart && !run.start.discontinuity && slot.lastInit !== null && !slot.lastInit.equals(cfg.raw)) {
      // D17: the restarted encoder produced another configuration than the rendition's last init. The session keeps
      // running; this output waits for the next `start`, which becomes a discontinuity for every rendition.
      this.warn("transcoder output configuration changed after a restart: the rendition stays in outage until the next discontinuity", { rendition: slot.planned.key, from: `${slot.applied?.width}x${slot.applied?.height}`, to: `${cfg.width}x${cfg.height}` });
      slot.held = cfg;
      slot.follower.setOutage(true);
      this.host.scheduler.requestDiscontinuity();
      return;
    }
    if (slot.applied !== null && slot.applied.raw.equals(cfg.raw)) return;
    slot.applied = cfg;
    slot.follower.setConfigs(cfg, this.aac);
  }

  private onOutputFrame(run: Run, i: number, f: OutputVideoFrame): void {
    if (run.state === "dead" || run !== this.run) return;
    const o = run.outputs[i]!;
    const slot = o.slot;
    const pts = f.dts + f.cts;
    if (f.keyframe && run.keys.some((k) => Math.abs(k - pts) <= KEY_TOLERANCE_TICKS)) {
      o.keyframes++;
      this.maybeResetDelay(run);
    }
    if (slot.removed || slot.held !== null) return;
    if (slot.resumeKeyPts !== null) {
      if (pts < slot.resumeKeyPts - KEY_TOLERANCE_TICKS) return;
      slot.resumeKeyPts = null;
    }
    slot.follower.pushVideo({ dts: f.dts, cts: f.cts, duration: 0, data: f.data, keyframe: f.keyframe });
  }

  /** D16: the delay resets once the session completed a segment (its second matched key frame) on every output, the AAC output included. */
  private maybeResetDelay(run: Run): void {
    if (run.outputs.every((x) => x.keyframes >= 2) && (run.audioIndex < 0 || run.audioDone)) this.delayMs = RESTART_DELAY_MS;
  }

  /** The AAC configuration of the session's audio output (D18): the shared audio's configuration. */
  private onAacConfig(run: Run, cfg: AacConfig): void {
    if (run.state === "dead" || run !== this.run) return;
    if (this.heldAac !== null) {
      this.heldAac = cfg;
      return;
    }
    const prev = this.aac;
    if (prev !== null && prev.raw.equals(cfg.raw)) {
      this.host.audio?.config(cfg); // unchanged; the pipeline still learns that this session's configuration exists
      return;
    }
    if (prev !== null && run.restart && !run.start.discontinuity && !run.synthetic) {
      // D17 for the AAC output: the restarted encoder produced another configuration than the shared audio's last one. The
      // session keeps running; every rendition (the primary too) is in outage, the session's AAC frames are discarded until
      // the next `start`, which becomes a discontinuity for every rendition and applies the new configuration.
      this.warn("transcoder AAC configuration changed after a restart: audio outage until the next discontinuity", { connectionId: this.host.connectionId });
      this.heldAac = cfg;
      this.host.sharedAudio.setOutage(true);
      this.host.scheduler.requestDiscontinuity();
      return;
    }
    // The first configuration, or the start of this session is a discontinuity already (a source change): no further request.
    this.aac = cfg;
    for (const s of this.live) s.follower.setConfigs(s.applied, cfg);
    this.host.audio?.config(cfg);
  }

  private onAacFrame(run: Run, f: AudioFrame): void {
    if (run.state === "dead" || run !== this.run || this.heldAac !== null) return;
    if (!run.audioDone && run.keys.length >= 2 && f.ptsMs * 90 >= run.keys[1]!) {
      run.audioDone = true;
      this.maybeResetDelay(run);
    }
    this.host.audio?.frame(f);
  }

  private onEof(run: Run, i: number): void {
    // The EOF of an output after `end()` completes its segment; an EOF that is not asked for is followed by a failure.
    if (run !== this.run || run.state !== "ending" || i === run.audioIndex) return;
    const slot = run.outputs[i]!.slot;
    if (!slot.removed) slot.follower.endInput();
  }

  private onDone(run: Run): void {
    if (run !== this.run) return;
    run.state = "dead";
    this.run = null;
    this.info("transcoder session stop", { reason: "ended", msn: run.start.msn });
    this.trySpawn();
  }

  // ---- failure (D16) ----

  /** `run` null: no session exists (a pending start gave up). */
  private onFailed(run: Run | null, f: SessionFailure | { kind: FailureKind; detail: string }, stderr: readonly string[]): void {
    if (run !== this.run || run?.state === "dead") return;
    if (run !== null) run.state = "dead";
    this.run = null;
    this.pending = null;
    this.heldAac = null;
    for (const s of this.slots) {
      s.held = null;
      s.resumeKeyPts = null;
      if (!s.removed) s.follower.setOutage(true);
    }
    if (this.audioOn) this.host.sharedAudio.setOutage(true); // R5.15: every rendition depends on the AAC output and has the gap (D18)
    const delay = this.delayMs;
    this.notBefore = this.now() + delay;
    this.delayMs = Math.min(delay * 2, this.host.config.restartMaxDelayMs);
    this.needRestart = true;
    this.deps.hooks?.failure();
    this.warn("transcoder session failed", { cause: f.kind, detail: f.detail, restartDelayMs: delay, stderr: [...stderr] });
    this.info("transcoder session stop", { reason: "failed", ...(run === null ? {} : { msn: run.start.msn }) });
    void this.deps.probe.requestProbe().catch(() => undefined);
  }

  private onMisaligned(slot: Slot, m: Misalignment): void {
    // D16: a misalignment of a transcoded rendition is a session failure, not a removal.
    const run = this.run;
    if (run === null || run.state === "dead" || !run.outputs.some((o) => o.slot === slot)) return;
    const tail = run.session?.stderrTail() ?? [];
    run.session?.close();
    this.onFailed(run, { kind: "misaligned", detail: `rendition ${slot.planned.key}: ${m.kind} at dts ${m.dts} pts ${m.pts}${m.msn === undefined ? "" : ` (segment ${m.msn} starts at ${m.keyPts})`}` }, tail);
  }

  // ---- source changes (D19) ----

  sourceConfig(video: VideoConfig, audio: AacConfig | null): void {
    if (this.closed) return;
    const resized = video.width !== this.srcVideo.width || video.height !== this.srcVideo.height;
    this.srcVideo = video;
    if (audio !== null && (this.aac === null || !this.aac.raw.equals(audio.raw))) {
      this.aac = audio;
      for (const s of this.live) s.follower.setConfigs(s.applied, audio);
    }
    if (!resized) return;
    const update = updatePlan(this.plan, { ...this.plan.source, width: video.width, height: video.height, videoCodec: video.codec });
    this.plan = update.plan;
    const byKey = new Map(update.plan.renditions.map((r) => [r.key, r]));
    for (const s of this.slots) {
      if (s.removed) continue;
      const next = byKey.get(s.planned.key);
      if (next !== undefined) {
        s.planned = next;
        continue;
      }
      s.removed = true;
      s.held = null;
      s.unsubscribe();
      s.follower.close(); // the store output ends (D12)
      this.host.lease.releaseUnits(1); // D20
      this.warn("rendition_removed", { rendition: s.planned.key, height: s.planned.height, reason: "source resolution", source: `${video.width}x${video.height}` });
    }
  }

  // ---- close ----

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe?.();
    this.pending = null;
    const run = this.run;
    this.run = null;
    if (run !== null && run.state !== "dead") {
      run.state = "dead";
      run.session?.close();
      this.info("transcoder session stop", { reason: "closed", msn: run.start.msn });
    }
    for (const s of this.slots) {
      if (s.removed) continue;
      s.removed = true;
      s.unsubscribe();
      s.follower.close();
    }
  }

  private info(msg: string, f: Record<string, unknown> = {}): void {
    this.host.logger.info(msg, { connectionId: this.host.connectionId, ...f });
  }

  private warn(msg: string, f: Record<string, unknown> = {}): void {
    this.host.logger.warn(msg, { connectionId: this.host.connectionId, ...f });
  }
}

/** The production factory (P9 design D15-D19), used when `transcode.encoder` is `cpu` or `gpu`. */
export function createFfmpegTranscoderFactory(deps: TranscoderDeps): TranscoderFactory {
  return (host) => {
    if (host.addRendition === undefined && host.plan.renditions.length > 0) {
      host.logger.error("transcoder needs a rendition output (none given): no transcoding", { connectionId: host.connectionId });
      return { close: () => undefined };
    }
    return new FfmpegTranscoder(host, deps);
  };
}
