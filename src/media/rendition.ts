import type { Logger } from "../log/index.js";
import type { AacConfig } from "./aac.js";
import type { VideoConfig } from "./avc.js";
import { Cutter, type CutterConfig, type CutterOutput } from "./cutter.js";
import { buildInit, buildPart, VIDEO_TIMESCALE, type AudioSample, type VideoSample } from "./fmp4.js";
import type { SchedulerCommand } from "./scheduler.js";

/** Init segment description for the metadata stream (design P3 §3.1). */
export interface InitInfo {
  /** RFC 6381 codecs string, "<avc>,<aac>", e.g. "avc1.64001f,mp4a.40.2". */
  codecs: string;
  width: number;
  height: number;
  /** AAC channel count (from the AudioSpecificConfig). */
  channels: number;
  /** AAC sample rate in Hz. */
  sampleRate: number;
}

/**
 * "<video codec string>,mp4a.40.<objectType>". The video part is the configuration's `codecString`; without one (an
 * avcC only) it is "avc1.PPCCLL" (profile, compatibility, level from the avcC, two lowercase hex digits each).
 */
export function codecString(video: Pick<VideoConfig, "raw"> & Partial<Pick<VideoConfig, "codecString">>, aac: Pick<AacConfig, "objectType" | "sbr" | "ps">): string {
  const audioType = aac.ps ? 29 : aac.sbr ? 5 : aac.objectType;
  return `${video.codecString ?? `avc1.${video.raw.subarray(1, 4).toString("hex")}`},mp4a.40.${audioType}`;
}

/**
 * What a rendition writes (the store's `output()` interface). The optional fields are set only where P9 needs them: `gap`
 * (D13: a gap part / gap segment, `bytes` empty) and `discBefore` (D12: followers only).
 */
export interface PipelineOutput {
  /** Before any segmentStart that uses it. */
  init(version: number, bytes: Buffer, info: InitInfo): void;
  segmentStart(s: { msn: number; initVersion: number; discontinuity: boolean; programDateTime: number; discBefore?: number }): void;
  part(p: { msn: number; index: number; durationSec: number; independent: boolean; bytes: Buffer; gap?: true }): void;
  /** After each part except the final one; never while the rendition is in outage. */
  hint(next: { msn: number; index: number }): void;
  /** `frameRate`: measured frames per second of the segment's video (design P5 D4); 0 = unknown. */
  segmentEnd(s: { msn: number; durationSec: number; frameRate: number; gap?: true }): void;
  /** Exactly once, after close(). */
  end(): void;
}

/**
 * Design P5 D4: (n - 1) / (lastDts - firstDts) in frames per second, rounded to 3 decimals; 0 (unknown) when n < 2 or
 * the span is below 1 s (ms-resolution timestamps make shorter spans too coarse).
 */
export function measuredFrameRate(s: { videoFrames: number; firstVideoDts: number; lastVideoDts: number }): number {
  if (s.videoFrames < 2) return 0;
  const spanSec = (s.lastVideoDts - s.firstVideoDts) / VIDEO_TIMESCALE;
  if (!(spanSec >= 1)) return 0;
  return Math.round(((s.videoFrames - 1) / spanSec) * 1000) / 1000;
}

/** D8: keyframe PTS match tolerance, 1 ms in ticks. */
export const KEY_TOLERANCE_TICKS = 90;

export type MisalignmentKind =
  /** A frame at the next `start`'s keyPts (±1 ms) is not a keyframe. */
  | "not_keyframe"
  /** The next `start` arrived and the input passed its keyPts (+1 ms) without a keyframe there. */
  | "missing_keyframe"
  /** A frame's DTS is lower than the previous one's. */
  | "decreasing_dts";

export interface Misalignment {
  kind: MisalignmentKind;
  /** The offending frame. */
  dts: number;
  pts: number;
  /** The `start` it was matched against (not for `decreasing_dts`). */
  msn?: number;
  keyPts?: number;
}

export type AudioMode = "source" | "transcoded";

/**
 * The audio track shared by the renditions of a connection (D9). `source`: the primary takes each AAC sample as it
 * arrives, delayed followers queue copies and release them up to the DTS of each video frame they release.
 * `transcoded`: every rendition, the primary included, queues audio and video and releases a video frame only when the
 * AAC output covers its PTS (or the audio is in outage, which puts every rendition in outage).
 */
export class SharedAudio {
  /** Sample rate and samples per frame of the audio timescale (given to the cutters at each segment start). */
  format = { rate: 48000, frameSamples: 1024 };
  /** Transcoded audio: the AAC configuration exists (segments start only then: the scheduler's `canStart`). */
  configured = false;
  private readonly members: RenditionPipeline[] = [];
  private down = false;
  private covered = 0;

  /**
   * Set once, before the first segment: the pipeline knows the source audio codec only at T2 (design P9 D19), after the
   * primary exists.
   */
  mode: AudioMode;

  constructor(mode: AudioMode = "source") {
    this.mode = mode;
  }

  /** 90 kHz ticks up to which the AAC samples pushed so far reach. */
  get coveredTicks(): number {
    return this.covered;
  }

  get outage(): boolean {
    return this.down;
  }

  attach(r: RenditionPipeline): void {
    this.members.push(r);
  }

  /** A new AAC sample (`dts` in audio ticks). */
  push(a: AudioSample): void {
    const dur = a.duration > 0 ? a.duration : this.format.frameSamples;
    this.covered = Math.max(this.covered, ((a.dts + dur) * VIDEO_TIMESCALE) / this.format.rate);
    for (const r of this.members) r.pushAudio(a);
  }

  /** Audio outage (transcoded audio): every rendition, including the primary, goes into / leaves outage (D18). */
  setOutage(on: boolean): void {
    if (on === this.down) return;
    this.down = on;
    for (const r of [...this.members]) r.outageChanged();
  }
}

export interface RenditionOptions {
  cfg: CutterConfig;
  logger: Logger;
  output: PipelineOutput;
  audio: SharedAudio;
  /**
   * `false` (the primary): input and commands are in step: a `flush` end is processed at once. `true`: the input
   * trails the commands: a `flush` end completes the segment at the first frame at or after `endPts`, or at the end of
   * the input.
   */
  delayed: boolean;
  /** Report `discBefore` in `segmentStart` (followers; the primary's events stay as P8). */
  reportDiscBefore?: boolean;
  /** A misalignment (D8): reported once, then the rendition is in outage (gap parts, recovery at a later `start`). */
  onMisaligned?: (m: Misalignment) => void;
  /** The rendition emitted its first part (the primary: ready). */
  onPublished?: () => void;
  /** A segment started (any rendition kind; called from the cutter's `segmentStart`). */
  onSegmentStart?: (msn: number) => void;
}

interface PendingSegment {
  msn: number;
  initVersion: number;
  discontinuity: boolean;
  programDateTime: number;
  discBefore: number;
  initBytes: Buffer;
  initInfo: InitInfo;
}

/**
 * One rendition (D8): a follow-mode `Cutter`, init versions, the fMP4 sequence and the output. It follows the scheduler's
 * commands (`command`) and takes its own video frames (`pushVideo`, DTS order) and the shared audio. The primary is
 * `delayed: false` and is fed synchronously; a delayed follower queues the commands.
 *
 * Outage (D13): `setOutage(true)` (and the shared audio's outage) closes the open part and then emits gap parts (at most
 * PART-TARGET) from the end of what was emitted up to each `progress`, closing the segment at `endPts`; no hint. After
 * `setOutage(false)` the rendition resumes with the first `start` that arrives after the call, at its keyframe.
 */
export class RenditionPipeline {
  private readonly cutter: Cutter;
  private cmds: SchedulerCommand[] = [];
  /** Video frames waiting for audio coverage (transcoded audio). */
  private vq: VideoSample[] = [];
  /** Copies of the shared audio samples not yet released to the cutter. */
  private aq: AudioSample[] = [];
  private video: VideoConfig | null = null;
  private aac: AacConfig | null = null;
  private joined = false;
  private everStarted = false;
  /** Gap mode: the rendition is in outage or recovering from it (no media segment is being produced). */
  private gap = false;
  private outage = false;
  private wasOutage = false;
  private lastStartMsn = -1;
  private resumeAfter = -1;
  private curMsn = -1;
  private curStart: Extract<SchedulerCommand, { type: "start" }> | null = null;
  /** PTS - DTS of the current segment's first frame: converts command PTS to this rendition's DTS axis. */
  private segOffset = 0;
  private lastDts: number | null = null;
  private closed = false;
  private published = false;
  private configChanged = false;
  private initVersion = 0;
  private moofSequence = 0;
  private emittedInit = -1;
  private builtInit: { version: number; bytes: Buffer; info: InitInfo } | null = null;
  /** The first segment is announced together with its first part, so a pre-publish discard is silent. */
  private unannounced: PendingSegment | null = null;

  constructor(private readonly opts: RenditionOptions) {
    const out = opts.output;
    const co: CutterOutput = {
      segmentStart: (s) => this.onSegmentStart(s),
      part: (p) => this.onPart(p),
      hint: (h) => out.hint(h),
      segmentEnd: (s) => out.segmentEnd({ msn: s.msn, durationSec: s.durationTicks / VIDEO_TIMESCALE, frameRate: measuredFrameRate(s), ...(s.gap ? { gap: true as const } : {}) }),
    };
    this.cutter = new Cutter(opts.cfg, co, opts.logger);
    opts.audio.attach(this);
  }

  /** True while a segment (media or gap) is open. */
  get open(): boolean {
    return this.cutter.open;
  }

  /** The rendition is in outage (its own, or the shared audio's). */
  get inOutage(): boolean {
    return this.outage || this.opts.audio.outage;
  }

  /** The current codec configurations (call when either changed). A change after the first part gives the next discontinuity start a new init version. */
  setConfigs(video: VideoConfig | null, aac: AacConfig | null): void {
    this.video = video;
    this.aac = aac;
    if (!this.published) this.builtInit = null; // built for configs that may since have changed (R3.4)
    else this.configChanged = true;
  }

  /** Scheduler commands, in order. A follower ignores everything before its first `start`. */
  command(c: SchedulerCommand): void {
    if (this.closed) return;
    if (c.type === "start") {
      this.joined = true;
      this.lastStartMsn = c.msn;
    } else if (!this.joined) {
      return;
    }
    this.cmds.push(c);
    this.pump();
  }

  /** The rendition's own input is down (`true`) or back (`false`). */
  setOutage(on: boolean): void {
    if (on === this.outage) return;
    this.outage = on;
    this.outageChanged();
  }

  /** Called by `SharedAudio.setOutage` and `setOutage`. */
  outageChanged(): void {
    const now = this.inOutage;
    if (now === this.wasOutage || this.closed) return;
    this.wasOutage = now;
    if (now) {
      this.vq = [];
      this.aq = [];
      this.gap = true;
      if (this.cutter.open && this.curMsn >= 0) this.cutter.suspend();
    } else {
      this.resumeAfter = this.lastStartMsn;
      this.lastDts = null;
    }
    this.pump();
  }

  /** A video frame of this rendition (DTS order). */
  pushVideo(f: VideoSample): void {
    if (this.closed || this.inOutage) return;
    if (this.opts.audio.mode === "transcoded") {
      this.vq.push(f);
      this.pumpVideo();
    } else {
      this.release(f);
    }
  }

  /** An AAC sample of the shared audio. */
  pushAudio(a: AudioSample): void {
    if (this.closed || this.inOutage) return;
    if (this.opts.delayed || this.opts.audio.mode === "transcoded") {
      this.aq.push({ ...a }); // the cutter sets `duration` of the samples it holds: every cutter needs its own
      if (this.opts.audio.mode === "transcoded") this.pumpVideo();
    } else {
      this.cutter.pushAudio(a);
    }
  }

  /**
   * The end of this rendition's input (a session ended): releases what is queued and completes the open segment (a gap
   * segment: up to its `end` command's `endPts`). The rendition then waits for a later `start`.
   */
  endInput(): void {
    this.finish(false);
  }

  /** `all`: the connection ended, every queued audio sample is released; otherwise only audio up to the released video. */
  private finish(all: boolean): void {
    if (this.closed) return;
    while (this.vq.length > 0) this.release(this.vq.shift()!);
    this.pump();
    const i = this.cutter.open ? this.cmds.findIndex((c) => c.type === "end" && c.msn === this.curMsn) : -1;
    const end = i >= 0 ? (this.cmds[i] as Extract<SchedulerCommand, { type: "end" }>) : undefined;
    // audio from the end of a flushed segment on belongs to the next range
    if (end?.reason === "flush") this.releaseAudio(end.endPts - 1);
    else if (all) this.releaseAudio(Infinity);
    if (this.cutter.open) {
      if (this.gap && end) this.emitGap(end.endPts, true);
      this.cutter.flush();
      this.curMsn = -1;
      if (i >= 0) this.cmds.splice(0, i + 1);
    }
    this.lastDts = null;
  }

  /** The connection closed: completes the open segment and ends the output (exactly once). */
  close(): void {
    if (this.closed) return;
    this.finish(true);
    this.closed = true;
    this.opts.output.end();
  }

  // ---- commands ----

  private pump(): void {
    for (;;) {
      const c = this.cmds[0];
      if (!c) return;
      if (!(this.gap ? this.stepGap(c) : this.stepMedia(c))) return;
    }
  }

  /** Consumes the front command if it can be acted on now; false when it waits for input. */
  private stepMedia(c: SchedulerCommand): boolean {
    if (c.type === "progress") {
      this.cmds.shift();
      return true;
    }
    if (c.type === "start") return false; // waits for its keyframe
    if (!this.cutter.open || this.curMsn !== c.msn) {
      this.cmds.shift(); // the end of a segment this rendition never started
      return true;
    }
    if (c.reason === "discard") {
      this.cmds.shift();
      this.cutter.reset();
      this.unannounced = null;
      this.builtInit = null;
      this.curMsn = -1;
      return true;
    }
    if (c.reason === "flush" && !this.opts.delayed && this.vq.length === 0) {
      this.cmds.shift();
      this.releaseAudio(c.endPts - 1);
      this.cutter.flush({ hintNext: c.hintNext });
      this.curMsn = -1;
      return true;
    }
    return false; // keyframe: at the boundary frame; flush of a delayed follower: at endPts or the end of the input
  }

  private stepGap(c: SchedulerCommand): boolean {
    if (c.type === "start") {
      if (!this.everStarted) {
        // Nothing to build an init from yet. Recovered before its first segment (an outage, e.g. of transcoded audio, ended):
        // the rendition leaves gap mode and starts media at this `start`'s keyframe.
        if (this.inOutage) this.cmds.shift();
        else this.gap = false;
        return true;
      }
      if (!this.inOutage && c.msn > this.resumeAfter) return false; // recovering: its keyframe resumes media
      this.cmds.shift();
      if (this.cutter.open) this.cutter.flush();
      this.curStart = c;
      this.cutter.beginGap({ msn: c.msn, startDts: c.keyPts - this.segOffset, discontinuity: c.discontinuity });
      this.curMsn = c.msn;
      return true;
    }
    this.cmds.shift();
    if (!this.cutter.open || this.curMsn !== c.msn) return true;
    if (c.type === "progress") {
      this.emitGap(c.pts, false);
    } else if (c.reason === "discard") {
      this.cutter.reset();
      this.unannounced = null;
      this.builtInit = null;
      this.curMsn = -1;
    } else {
      this.emitGap(c.endPts, true);
      this.cutter.flush();
      this.curMsn = -1;
    }
    return true;
  }

  /** Gap parts from the end of what was emitted up to `pts`: whole PART-TARGETs, and with `final` the remainder too. */
  private emitGap(pts: number, final: boolean): void {
    const target = pts - this.segOffset;
    const part = this.opts.cfg.partTargetTicks;
    for (;;) {
      const rest = target - this.cutter.segmentEndDts;
      if (rest < (final ? 1 : part)) return;
      this.cutter.gapPart(Math.min(part, rest));
    }
  }

  // ---- video ----

  private pumpVideo(): void {
    while (this.vq.length > 0 && !this.inOutage && this.opts.audio.coveredTicks >= this.vq[0]!.dts + this.vq[0]!.cts) this.release(this.vq.shift()!);
    this.pump();
  }

  private releaseAudio(upToDts: number): void {
    const rate = this.opts.audio.format.rate;
    while (this.aq.length > 0 && (upToDts === Infinity || this.aq[0]!.dts * VIDEO_TIMESCALE <= upToDts * rate)) this.cutter.pushAudio(this.aq.shift()!);
  }

  /** Processes one frame: audio up to its DTS first, then the segment decisions (D8). */
  private release(f: VideoSample): void {
    const pts = f.dts + f.cts;
    if (this.lastDts !== null && f.dts < this.lastDts) {
      this.releaseAudio(f.dts);
      this.misaligned({ kind: "decreasing_dts", dts: f.dts, pts });
      return;
    }
    this.lastDts = f.dts;
    this.pump();
    // A delayed follower completes a `flush`ed segment at its first frame at or after endPts; audio from endPts on is the next range's.
    const front = this.cmds[0];
    if (front?.type === "end" && front.reason === "flush" && this.cutter.open && this.curMsn === front.msn && pts >= front.endPts - KEY_TOLERANCE_TICKS) {
      this.cmds.shift();
      this.releaseAudio(Math.min(f.dts, front.endPts - 1));
      this.cutter.flush({ hintNext: front.hintNext });
      this.curMsn = -1;
      this.pump();
    }
    this.releaseAudio(f.dts);
    const idx = this.cmds.findIndex((c) => c.type === "start");
    const start = this.cmds[idx];
    const media = this.cutter.open && !this.gap;
    if (start?.type !== "start") {
      if (media) this.cutter.pushVideo(f);
      return;
    }
    const d = pts - start.keyPts;
    if (d < -KEY_TOLERANCE_TICKS) {
      if (media) this.cutter.pushVideo(f);
      return;
    }
    if (d > KEY_TOLERANCE_TICKS || !f.keyframe) {
      this.misaligned({ kind: d > KEY_TOLERANCE_TICKS ? "missing_keyframe" : "not_keyframe", dts: f.dts, pts, msn: start.msn, keyPts: start.keyPts });
      return;
    }
    // f is the keyframe of `start`: the open segment ends here and segment `start.msn` begins.
    this.cmds.splice(0, idx + 1);
    this.curStart = start;
    this.segOffset = pts - f.dts;
    this.curMsn = start.msn;
    if (media) {
      this.cutter.pushVideo(f, { msn: start.msn, discontinuity: start.discontinuity });
    } else {
      const afterGap = this.gap;
      this.gap = false;
      if (this.cutter.open) this.cutter.flush(); // an unclosed gap segment
      const fmt = this.opts.audio.format;
      this.cutter.begin(f, { msn: start.msn, discontinuity: start.discontinuity, audioRate: fmt.rate, audioFrameSamples: fmt.frameSamples, hint: afterGap && this.everStarted });
    }
  }

  private misaligned(m: Misalignment): void {
    this.outage = true;
    this.outageChanged();
    this.opts.onMisaligned?.(m);
  }

  // ---- output ----

  private onSegmentStart(s: { msn: number; startDts: number; discontinuity: boolean }): void {
    const cmd = this.curStart!;
    if (s.discontinuity && this.configChanged) {
      this.initVersion++;
      this.configChanged = false;
    }
    if (this.builtInit?.version !== this.initVersion) {
      const video = this.video!;
      const aac = this.aac!;
      this.builtInit = {
        version: this.initVersion,
        bytes: buildInit(video, aac),
        info: { codecs: codecString(video, aac), width: video.width, height: video.height, channels: aac.channels, sampleRate: aac.outputSampleRate },
      };
    }
    this.everStarted = true;
    const seg: PendingSegment = {
      msn: s.msn,
      initVersion: this.initVersion,
      discontinuity: s.discontinuity,
      programDateTime: cmd.programDateTime,
      discBefore: cmd.discBefore,
      initBytes: this.builtInit.bytes,
      initInfo: this.builtInit.info,
    };
    if (this.published) this.announce(seg);
    else this.unannounced = seg;
    this.opts.onSegmentStart?.(s.msn);
  }

  private announce(s: PendingSegment): void {
    const out = this.opts.output;
    // A new init version is only ever created by a segment start, so init is emitted exactly when it first appears.
    if (s.initVersion !== this.emittedInit) {
      out.init(s.initVersion, s.initBytes, s.initInfo);
      this.emittedInit = s.initVersion;
    }
    out.segmentStart({
      msn: s.msn,
      initVersion: s.initVersion,
      discontinuity: s.discontinuity,
      programDateTime: s.programDateTime,
      ...(this.opts.reportDiscBefore ? { discBefore: s.discBefore } : {}),
    });
  }

  private onPart(p: { msn: number; index: number; durationTicks: number; independent: boolean; video: VideoSample[]; audio: AudioSample[]; gap?: boolean }): void {
    if (this.unannounced) {
      this.announce(this.unannounced);
      this.unannounced = null;
    }
    this.opts.output.part({
      msn: p.msn,
      index: p.index,
      durationSec: p.durationTicks / VIDEO_TIMESCALE,
      independent: p.independent,
      bytes: p.gap ? Buffer.alloc(0) : buildPart(++this.moofSequence, p.video, p.audio),
      ...(p.gap ? { gap: true as const } : {}),
    });
    if (!this.published) {
      this.published = true;
      this.opts.onPublished?.();
    }
  }
}
