import type { Logger } from "../log/index.js";
import type { AudioSample, VideoSample } from "./fmp4.js";

/** Duration of a flushed video frame when no previous duration is known (1/30 s at 90 kHz). */
export const DEFAULT_VIDEO_DURATION = 3000;
/**
 * RTMP timestamps are integer ms, so frame gaps jitter by up to 1 ms (e.g. 16/17 ms at 60 fps). The part-length
 * prediction adds 1 ms (90 ticks) so that jitter can never push a part past PART-TARGET.
 */
const JITTER_MARGIN_TICKS = 90;
const VIDEO_TICKS_PER_SEC = 90000;

export interface CutterConfig {
  partTargetTicks: number;
  segmentTargetTicks: number;
  maxSegmentTicks: number;
}

export interface CutterPart {
  msn: number;
  index: number;
  durationTicks: number;
  independent: boolean;
  video: VideoSample[];
  audio: AudioSample[];
}

export interface CutterOutput {
  segmentStart(s: { msn: number; startDts: number; discontinuity: boolean }): void;
  part(p: CutterPart): void;
  /** Emitted after a non-final part: the (msn, index) of the part that will follow. */
  hint(next: { msn: number; index: number }): void;
  /**
   * `videoFrames` video samples were emitted in the segment; `firstVideoDts` / `lastVideoDts` are the real DTS (ticks)
   * of the first and last of them (both 0 when there were none).
   */
  segmentEnd(s: { msn: number; durationTicks: number; videoFrames: number; firstVideoDts: number; lastVideoDts: number }): void;
}

interface OpenPart {
  index: number;
  startDts: number;
  independent: boolean;
  video: VideoSample[];
  audio: AudioSample[];
}

/** Part / segment cutter (design §6.1). Decisions are taken when a video frame arrives. */
export class Cutter {
  private seg: { msn: number; startDts: number; durationTicks: number; videoFrames: number; firstVideoDts: number; lastVideoDts: number } | null = null;
  private part: OpenPart | null = null;
  private heldV: VideoSample | null = null;
  private heldA: AudioSample | null = null;
  private lastVideoDuration = DEFAULT_VIDEO_DURATION;
  private audioRate = 48000;
  private audioFrameSamples = 1024;
  private nextMsn = 0;

  constructor(
    private readonly cfg: CutterConfig,
    private readonly out: CutterOutput,
    private readonly logger: Logger,
  ) {}

  /** True while a segment is open. */
  get open(): boolean {
    return this.seg !== null;
  }

  /** Starts a segment with a keyframe while none is open (stream start, or after a config change). */
  begin(first: VideoSample, opts: { discontinuity: boolean; audioRate: number; audioFrameSamples: number }): void {
    if (this.seg) throw new Error("segment already open");
    this.audioRate = opts.audioRate;
    this.audioFrameSamples = opts.audioFrameSamples;
    this.lastVideoDuration = DEFAULT_VIDEO_DURATION;
    this.heldA = null;
    this.startSegment(first, opts.discontinuity, []);
  }

  /** Returns "segment_too_long" when the open segment would exceed the maximum duration. */
  pushVideo(f: VideoSample): "segment_too_long" | undefined {
    const seg = this.seg;
    let part = this.part;
    const p = this.heldV;
    if (!seg || !part || !p) return undefined;
    const sinceSegment = f.dts - seg.startDts;
    // Only a normal inter-frame gap is a frame duration; a congestion gap (> PART-TARGET) or a zero gap must neither
    // widen the keyframe tolerance below nor the flush duration of the held frame.
    const gap = f.dts - p.dts;
    const frameDuration = gap > 0 && gap <= this.cfg.partTargetTicks ? gap : this.lastVideoDuration;

    // RTMP timestamps are integer ms: a keyframe at 1999 ms must still close a 2000 ms segment, so the target is
    // relaxed by half of the last video frame duration.
    const closing = f.keyframe && sinceSegment >= this.cfg.segmentTargetTicks - frameDuration / 2;
    // A closing frame ends the segment at f.dts. Any other frame may be the last one (flush on close / config change),
    // which would end the segment at f.dts + its duration: that must not exceed the maximum either (EXTINF, rounded,
    // must be <= TARGETDURATION).
    if (sinceSegment > this.cfg.maxSegmentTicks || (!closing && sinceSegment + frameDuration > this.cfg.maxSegmentTicks)) {
      return "segment_too_long";
    }

    // Variable frame gaps: the prediction made when p arrived assumed a smaller p -> f gap. If adding p would end the
    // part past PART-TARGET, close the part before p instead (when it then still lasts 85 % of PART-TARGET, or is
    // INDEPENDENT), so that the part never exceeds PART-TARGET.
    if (part.video.length >= 1 && gap <= this.cfg.partTargetTicks && f.dts - part.startDts > this.cfg.partTargetTicks) {
      if (p.dts - part.startDts >= 0.85 * this.cfg.partTargetTicks || part.independent) {
        const carry = this.closePart(p.dts, false);
        const index = part.index + 1;
        part = this.part = { index, startDts: p.dts, independent: p.keyframe, video: [], audio: carry };
        this.out.hint({ msn: seg.msn, index });
      }
    }

    p.duration = gap;
    this.lastVideoDuration = frameDuration;
    part.video.push(p);
    this.heldV = null;

    if (closing) {
      const carry = this.closePart(f.dts, false);
      const msn = seg.msn;
      this.endSegment();
      this.startSegment(f, false, carry);
      this.out.hint({ msn: msn + 1, index: 0 });
    } else if (f.dts + this.lastVideoDuration + JITTER_MARGIN_TICKS - part.startDts > this.cfg.partTargetTicks) {
      const carry = this.closePart(f.dts, false);
      const index = part.index + 1;
      this.part = { index, startDts: f.dts, independent: f.keyframe, video: [], audio: carry };
      this.heldV = f;
      this.out.hint({ msn: seg.msn, index });
    } else {
      this.heldV = f;
    }
    return undefined;
  }

  pushAudio(a: AudioSample): void {
    const part = this.part;
    if (!this.seg || !part) return;
    if (this.heldA) {
      this.heldA.duration = a.dts - this.heldA.dts;
      part.audio.push(this.heldA);
    }
    this.heldA = a;
  }

  /**
   * Closes the open part and segment, flushing buffered samples. No hint is emitted, unless `hintNext` (the stream
   * continues with a new segment): then the hint announces part 0 of the next segment.
   */
  flush(opts: { hintNext?: boolean } = {}): void {
    if (!this.seg) return;
    const msn = this.seg.msn;
    this.closePart(0, true);
    this.endSegment();
    if (opts.hintNext) this.out.hint({ msn: msn + 1, index: 0 });
  }

  /** Discards the open segment without emitting anything (nothing of it was published). */
  reset(): void {
    if (this.seg) this.nextMsn = this.seg.msn;
    this.seg = null;
    this.part = null;
    this.heldV = null;
    this.heldA = null;
  }

  private startSegment(f: VideoSample, discontinuity: boolean, carryAudio: AudioSample[]): void {
    const msn = this.nextMsn++;
    this.seg = { msn, startDts: f.dts, durationTicks: 0, videoFrames: 0, firstVideoDts: 0, lastVideoDts: 0 };
    this.out.segmentStart({ msn, startDts: f.dts, discontinuity });
    this.part = { index: 0, startDts: f.dts, independent: f.keyframe, video: [], audio: carryAudio };
    this.heldV = f;
  }

  private endSegment(): void {
    const seg = this.seg!;
    this.seg = null;
    this.part = null;
    this.out.segmentEnd({ msn: seg.msn, durationTicks: seg.durationTicks, videoFrames: seg.videoFrames, firstVideoDts: seg.firstVideoDts, lastVideoDts: seg.lastVideoDts });
  }

  /**
   * Emits the open part. For a cut at `cutDts` (video ticks) the part gets the audio samples with DTS before the
   * cut; the rest is returned to be carried into the next part. A final flush takes everything.
   */
  private closePart(cutDts: number, final: boolean): AudioSample[] {
    const seg = this.seg!;
    const part = this.part!;
    const audio = part.audio;
    let carry: AudioSample[] = [];
    if (final) {
      if (this.heldV) {
        this.heldV.duration = this.lastVideoDuration;
        part.video.push(this.heldV);
        this.heldV = null;
      }
      if (this.heldA) {
        this.heldA.duration = this.audioFrameSamples;
        audio.push(this.heldA);
        this.heldA = null;
      }
    } else {
      const cut = cutDts * this.audioRate;
      const before = (a: AudioSample): boolean => a.dts * VIDEO_TICKS_PER_SEC < cut;
      const idx = audio.findIndex((a) => !before(a));
      if (idx >= 0) {
        carry = audio.splice(idx);
      } else if (this.heldA && before(this.heldA)) {
        this.heldA.duration = this.audioFrameSamples;
        audio.push(this.heldA);
        this.heldA = null;
      }
    }
    const durationTicks = part.video.reduce((n, s) => n + s.duration, 0);
    seg.durationTicks += durationTicks;
    if (part.video.length > 0) {
      if (seg.videoFrames === 0) seg.firstVideoDts = part.video[0]!.dts;
      seg.videoFrames += part.video.length;
      seg.lastVideoDts = part.video[part.video.length - 1]!.dts;
    }
    if (durationTicks > this.cfg.partTargetTicks) {
      this.logger.warn("part_exceeds_target", {
        msn: seg.msn,
        index: part.index,
        durationMs: Math.round(durationTicks / 90),
        targetMs: Math.round(this.cfg.partTargetTicks / 90),
      });
    }
    this.out.part({ msn: seg.msn, index: part.index, durationTicks, independent: part.independent, video: part.video, audio });
    return carry;
  }
}
