import { DEFAULT_VIDEO_DURATION } from "./cutter.js";

/**
 * Per-connection segment scheduler (P9 design D7). Fed by the primary video frames (after the P6 timeline), it takes every
 * segment decision of the connection: stream start, the closing rule, the maximum segment check, discontinuities (config
 * change, timestamp jump, the pending state, a follower-requested one: D17), the PROGRAM-DATE-TIME anchor, the msn and the
 * cumulative discontinuity count. The decisions leave as an ordered command stream that every rendition (the primary
 * synchronously, delayed followers later) follows. All times are 90 kHz ticks.
 */

export type SchedulerCommand =
  | {
      type: "start";
      msn: number;
      /** DTS / PTS of the segment's first (key) frame. */
      keyDts: number;
      keyPts: number;
      /** The segment follows a discontinuity (config change, timestamp jump, or a follower-requested one). */
      discontinuity: boolean;
      /** Epoch ms of the segment's first frame. */
      programDateTime: number;
      /** Discontinuities in the segments before `msn` (the first discontinuity-sequence of a rendition starting here). */
      discBefore: number;
    }
  | {
      /** Monotonic: the highest PTS accepted into segment `msn` so far. */
      type: "progress";
      msn: number;
      pts: number;
    }
  | {
      type: "end";
      msn: number;
      /** Where the segment ends on the PTS axis. */
      endPts: number;
      /**
       * `keyframe`: the next `start` closes it (its keyPts == endPts). `flush`: a discontinuity or the end of the stream
       * closes it. `discard`: nothing of the segment was published (pre-ready config change / jump / close): drop it; the
       * next `start` reuses `msn`. (`discard` is an addition to D7's `keyframe | flush`.)
       */
      reason: "keyframe" | "flush" | "discard";
      /** `flush` only: the stream continues with a new segment (a hint for it is due). */
      hintNext: boolean;
    };

export interface SchedulerConfig {
  partTargetTicks: number;
  segmentTargetTicks: number;
  maxSegmentTicks: number;
  /** Wall clock in epoch ms (for the PROGRAM-DATE-TIME anchor). */
  now: () => number;
  /** A segment may start only while this is true (the codec configurations exist; transcoded audio: the AAC configuration). */
  canStart: () => boolean;
}

export interface SchedulerFrame {
  dts: number;
  pts: number;
  keyframe: boolean;
}

export type SchedulerListener = (c: SchedulerCommand) => void;

export class Scheduler {
  private readonly listeners: SchedulerListener[] = [];
  private seg: { msn: number; startDts: number } | null = null;
  private nextMsn = 0;
  private discCount = 0;
  /** A source discontinuity closed the segment: the next keyframe starts a new one (P1 §5.4, P6 D8). */
  private pending = false;
  /** A timestamp jump happened: re-anchor PROGRAM-DATE-TIME at the next start. */
  private rebase = false;
  /** D17: the next not-yet-emitted start is a discontinuity. */
  private forced = false;
  private anchor: { wall: number; dts: number } | null = null;
  private isPublished = false;
  private lastPushedDts = 0;
  private lastFlushedDts = 0;
  private prevDts = 0;
  private maxPts = 0;
  private lastVideoDuration = DEFAULT_VIDEO_DURATION;

  constructor(private readonly cfg: SchedulerConfig) {}

  /**
   * Receives every command emitted from now on, in order. Returns the unsubscribe function. `first`: the listener is called
   * before every listener subscribed so far (the transcoder acts on a `start` before the primary sees it, D17).
   */
  subscribe(l: SchedulerListener, first = false): () => void {
    if (first) this.listeners.unshift(l);
    else this.listeners.push(l);
    return () => {
      const i = this.listeners.indexOf(l);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  /** True while a segment is open (a `start` was emitted and no `end` since). */
  get open(): boolean {
    return this.seg !== null;
  }

  /** True once the primary published its first part. */
  get published(): boolean {
    return this.isPublished;
  }

  /** The primary published something (its first part): later config changes / jumps flush instead of discarding. */
  markPublished(): void {
    this.isPublished = true;
  }

  /** D17: the next `start` not yet emitted becomes a discontinuity for every rendition. */
  requestDiscontinuity(): void {
    this.forced = true;
  }

  /**
   * A source discontinuity: `config` (a differing codec configuration) or `jump` (R3.13 timestamp jump). Before the first
   * part was published the open segment is discarded; later it is closed and the next keyframe starts a new segment with
   * `discontinuity`.
   */
  sourceDiscontinuity(kind: "config" | "jump"): void {
    if (!this.isPublished) {
      if (this.seg) {
        this.emit({ type: "end", msn: this.seg.msn, endPts: this.endPts(), reason: "discard", hintNext: false });
        this.nextMsn = this.seg.msn;
        this.seg = null;
        this.anchor = null;
      }
      return;
    }
    if (kind === "jump") this.rebase = true;
    if (!this.seg) return; // already pending: lastFlushedDts is kept
    this.emit({ type: "end", msn: this.seg.msn, endPts: this.endPts(), reason: "flush", hintNext: true });
    this.seg = null;
    this.lastFlushedDts = this.lastPushedDts;
    this.pending = true;
  }

  /** End of the connection: the open segment is closed (published) or discarded (nothing published). */
  close(): void {
    if (!this.seg) return;
    this.emit({ type: "end", msn: this.seg.msn, endPts: this.endPts(), reason: this.isPublished ? "flush" : "discard", hintNext: false });
    if (!this.isPublished) this.nextMsn = this.seg.msn;
    this.seg = null;
  }

  /** Feeds the next primary video frame (DTS order). Returns `segment_too_long` when R5.1 is violated (the caller fails the connection). */
  frame(f: SchedulerFrame): "segment_too_long" | undefined {
    const seg = this.seg;
    if (seg) {
      const sinceSegment = f.dts - seg.startDts;
      // Only a normal inter-frame gap is a frame duration; a congestion gap (> PART-TARGET) or a zero gap must neither
      // widen the keyframe tolerance below nor the flush duration of the last frame.
      const gap = f.dts - this.prevDts;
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
      this.lastVideoDuration = frameDuration;
      this.lastPushedDts = f.dts;
      this.prevDts = f.dts;
      this.maxPts = Math.max(this.maxPts, f.pts);
      if (closing) {
        this.emit({ type: "end", msn: seg.msn, endPts: f.pts, reason: "keyframe", hintNext: true });
        this.start(f, this.forced);
      } else {
        this.emit({ type: "progress", msn: seg.msn, pts: this.maxPts });
      }
      return undefined;
    }
    // D9 of P6: R5.1 also bounds the wait for the first keyframe after a discontinuity.
    if (this.pending && f.dts - this.lastFlushedDts > this.cfg.maxSegmentTicks) return "segment_too_long";
    // No open segment: stream start (P1 §5.5) or pending discontinuity (§5.4, R3.13). Wait for a keyframe with the configurations.
    if (!f.keyframe || !this.cfg.canStart()) return undefined;
    const discontinuity = this.pending || this.forced;
    this.pending = false;
    if (this.rebase) {
      this.anchor = { wall: this.cfg.now(), dts: f.dts };
      this.rebase = false;
    } else {
      this.anchor ??= { wall: this.cfg.now(), dts: f.dts };
    }
    this.lastVideoDuration = DEFAULT_VIDEO_DURATION;
    this.lastPushedDts = f.dts;
    this.prevDts = f.dts;
    this.start(f, discontinuity);
    return undefined;
  }

  private endPts(): number {
    return this.maxPts + this.lastVideoDuration;
  }

  private start(f: SchedulerFrame, discontinuity: boolean): void {
    this.forced = false;
    const msn = this.nextMsn++;
    this.seg = { msn, startDts: f.dts };
    this.maxPts = f.pts;
    const a = this.anchor!;
    this.emit({
      type: "start",
      msn,
      keyDts: f.dts,
      keyPts: f.pts,
      discontinuity,
      programDateTime: Math.round(a.wall + (f.dts - a.dts) / 90),
      discBefore: this.discCount,
    });
    if (discontinuity) this.discCount++;
  }

  private emit(c: SchedulerCommand): void {
    for (const l of [...this.listeners]) l(c);
  }
}
