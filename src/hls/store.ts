import type { Config } from "../config/index.js";
import type { Logger } from "../log/index.js";
import type { InitInfo, PipelineOutput } from "../media/pipeline.js";

export interface PartRec {
  index: number;
  durationSec: number;
  independent: boolean;
  bytes: Buffer;
}

export interface SegmentRec {
  msn: number;
  initVersion: number;
  discontinuity: boolean;
  /** Epoch ms of the segment's first sample. */
  programDateTime: number;
  parts: PartRec[];
  complete: boolean;
  /** Seconds; final once `complete`. */
  durationSec: number;
  /** Measured frames per second (design P5 D4); 0 = unknown. Set by `segmentEnd`; stays 0 for a segment completed by `end()`. */
  frameRate: number;
}

export interface PlaylistView {
  /** EXT-X-TARGETDURATION, whole seconds. */
  targetDuration: number;
  partTargetSec: number;
  mediaSequence: number;
  discontinuitySequence: number;
  segments: readonly SegmentRec[];
  hint: { msn: number; index: number } | null;
  ended: boolean;
}

/** Metadata-stream view of a part: the byte length instead of the bytes. */
export interface PartSnapshot {
  index: number;
  durationSec: number;
  independent: boolean;
  bytes: number;
}

export interface SegmentSnapshot {
  msn: number;
  initVersion: number;
  discontinuity: boolean;
  programDateTime: number;
  complete: boolean;
  durationSec: number;
  /** Complete segments only: round(bytes * 8 / durationSec), 0 when the duration is 0. */
  bitrate?: number;
  /** Complete segments only: SegmentRec.frameRate. */
  frameRate?: number;
  parts: PartSnapshot[];
}

export interface InitSnapshot {
  version: number;
  info: InitInfo;
}

/** The state of one visible connection, for the `stream` message (design P3 §3.2, §4.3). */
export interface StoreSnapshot {
  streamId: string;
  ver: number;
  ended: boolean;
  view: {
    targetDuration: number;
    partTargetSec: number;
    mediaSequence: number;
    discontinuitySequence: number;
    segments: SegmentSnapshot[];
    hint: { msn: number; index: number } | null;
  };
  /** All retained init versions, ascending. */
  inits: InitSnapshot[];
}

/** One state change of a connection (design P3 §3.2). */
export type StoreChange =
  | { type: "init"; version: number; info: InitInfo }
  | { type: "segmentStart"; msn: number; initVersion: number; discontinuity: boolean; programDateTime: number }
  | { type: "part"; msn: number; index: number; durationSec: number; independent: boolean; bytes: number }
  | { type: "hint"; msn: number; index: number }
  /** mediaSequence / discontinuitySequence: the window after any eviction this segment end caused. */
  | { type: "segmentEnd"; msn: number; durationSec: number; bitrate: number; frameRate: number; mediaSequence: number; discontinuitySequence: number }
  | { type: "ended" };

/**
 * Receives every state change synchronously, after it was applied and `ver` was incremented. A connection that was
 * never visible (closed before its first segment) produces no call at all; an init that precedes the first
 * segmentStart is reported just before it. `removed` does not change `ver`; `HlsStore.close()` calls nothing.
 */
export interface StoreObserver {
  change(connectionId: string, streamId: string, ver: number, change: StoreChange): void;
  removed(connectionId: string, streamId: string): void;
}

/** round(bytes * 8 / durationSec) bit/s; 0 when the duration is 0. */
function segmentBitrate(seg: SegmentRec): number {
  if (!(seg.durationSec > 0)) return 0;
  const bytes = seg.parts.reduce((n, p) => n + p.bytes.length, 0);
  return Math.round((bytes * 8) / seg.durationSec);
}

interface Retired {
  seg: SegmentRec;
  at: number;
}

/**
 * Per-connection output state fed by one pipeline (design §6.2, §6.4, §6.6).
 *
 * Window (HLS spec §6.2.2, draft-pantos-hls-rfc8216bis-22): a segment is removed from the playlist only if the
 * remaining complete segments still total at least 3 x TARGETDURATION; `extraWindowSegments` more are kept on top.
 * A removed segment's media stays downloadable for another 3 x TARGETDURATION (§6.2.2: clients MUST be able to
 * download a Partial Segment for at least three Target Durations after its EXT-X-PART tag is removed).
 */
export class ConnectionState {
  private window: SegmentRec[] = [];
  private retired: Retired[] = [];
  private readonly inits = new Map<number, { bytes: Buffer; info: InitInfo }>();
  private hintRec: { msn: number; index: number } | null = null;
  private discSeq = 0;
  private endedFlag = false;
  /** Highest (msn, index) produced so far; monotonic across eviction. */
  lastPart: { msn: number; index: number } | null = null;
  /** Highest complete msn; -1 when none. */
  lastCompleteMsn = -1;
  /** Incremented by the store with every state change (design P3 §3.2). */
  ver = 0;

  constructor(
    private readonly hls: Config["hls"],
    private readonly now: () => number,
    readonly streamId: string,
  ) {}

  get targetDuration(): number {
    return this.hls.maxSegmentDurationSec;
  }
  get ended(): boolean {
    return this.endedFlag;
  }
  get hint(): { msn: number; index: number } | null {
    return this.hintRec;
  }
  /** Visible to HTTP only once the first segment was announced (the pipeline announces it with its first part). */
  get visible(): boolean {
    return this.window.length > 0;
  }
  /** Msn of the last listed segment (open or complete); -1 when none. */
  get lastMsn(): number {
    return this.window.length === 0 ? -1 : this.window[this.window.length - 1]!.msn;
  }

  view(): PlaylistView {
    return {
      targetDuration: this.targetDuration,
      partTargetSec: this.hls.partTargetMs / 1000,
      mediaSequence: this.window[0]?.msn ?? 0,
      discontinuitySequence: this.discSeq,
      segments: this.window,
      hint: this.hintRec,
      ended: this.endedFlag,
    };
  }

  private find(msn: number): SegmentRec | undefined {
    const w = this.window.find((s) => s.msn === msn);
    if (w) return w;
    this.purgeRetired();
    return this.retired.find((r) => r.seg.msn === msn)?.seg;
  }

  getInit(version: number): Buffer | undefined {
    return this.inits.get(version)?.bytes;
  }

  /** Copy of the state for the metadata stream; see StoreSnapshot. */
  snapshot(): StoreSnapshot {
    const v = this.view();
    return {
      streamId: this.streamId,
      ver: this.ver,
      ended: this.endedFlag,
      view: {
        targetDuration: v.targetDuration,
        partTargetSec: v.partTargetSec,
        mediaSequence: v.mediaSequence,
        discontinuitySequence: v.discontinuitySequence,
        segments: v.segments.map((s) => ({
          msn: s.msn,
          initVersion: s.initVersion,
          discontinuity: s.discontinuity,
          programDateTime: s.programDateTime,
          complete: s.complete,
          durationSec: s.durationSec,
          ...(s.complete ? { bitrate: segmentBitrate(s), frameRate: s.frameRate } : {}),
          parts: s.parts.map((p) => ({ index: p.index, durationSec: p.durationSec, independent: p.independent, bytes: p.bytes.length })),
        })),
        hint: v.hint === null ? null : { ...v.hint },
      },
      inits: [...this.inits.entries()].sort((x, y) => x[0] - y[0]).map(([version, i]) => ({ version, info: { ...i.info } })),
    };
  }

  getPart(msn: number, index: number): Buffer | undefined {
    return this.find(msn)?.parts.find((p) => p.index === index)?.bytes;
  }

  /** A segment is served once complete: the concatenation of its parts (valid because of default-base-is-moof). */
  getSegment(msn: number): Buffer | undefined {
    const s = this.find(msn);
    return s?.complete ? Buffer.concat(s.parts.map((p) => p.bytes)) : undefined;
  }

  // ------------------------------------------------------------ pipeline events

  addInit(version: number, bytes: Buffer, info: InitInfo): void {
    this.inits.set(version, { bytes, info });
  }

  segmentStart(s: { msn: number; initVersion: number; discontinuity: boolean; programDateTime: number }): void {
    this.window.push({ ...s, parts: [], complete: false, durationSec: 0, frameRate: 0 });
  }

  /** Returns false when the segment is not in the window (nothing changed). */
  part(p: { msn: number; index: number; durationSec: number; independent: boolean; bytes: Buffer }): boolean {
    const seg = this.window.find((s) => s.msn === p.msn);
    if (!seg) return false;
    seg.parts.push({ index: p.index, durationSec: p.durationSec, independent: p.independent, bytes: p.bytes });
    this.lastPart = { msn: p.msn, index: p.index };
    if (this.hintRec && this.hintRec.msn === p.msn && this.hintRec.index === p.index) this.hintRec = null;
    return true;
  }

  setHint(h: { msn: number; index: number }): void {
    this.hintRec = { msn: h.msn, index: h.index };
  }

  /** Returns the completed segment (still valid after an eviction), undefined when it is not in the window. */
  segmentEnd(e: { msn: number; durationSec: number; frameRate: number }): SegmentRec | undefined {
    const seg = this.window.find((s) => s.msn === e.msn);
    if (!seg) return undefined;
    seg.complete = true;
    seg.durationSec = e.durationSec;
    seg.frameRate = e.frameRate;
    this.lastCompleteMsn = Math.max(this.lastCompleteMsn, e.msn);
    this.evict();
    return seg;
  }

  /**
   * Returns the segments completed by the end, or null when nothing was ever announced (closed before ready): the
   * caller removes the state.
   */
  end(): SegmentRec[] | null {
    this.endedFlag = true;
    this.hintRec = null;
    const completed: SegmentRec[] = [];
    for (const s of this.window) {
      if (!s.complete) {
        s.complete = true;
        s.durationSec = s.parts.reduce((n, p) => n + p.durationSec, 0);
        this.lastCompleteMsn = Math.max(this.lastCompleteMsn, s.msn);
        completed.push(s);
      }
    }
    return this.window.length > 0 ? completed : null;
  }

  // ------------------------------------------------------------ window

  private evict(): void {
    const complete = this.window.filter((s) => s.complete);
    const need = 3 * this.targetDuration;
    let sum = 0;
    let keepMin = 0;
    for (let i = complete.length - 1; i >= 0 && sum < need; i--) {
      sum += complete[i]!.durationSec;
      keepMin++;
    }
    if (sum >= need) {
      const evictCount = complete.length - (keepMin + this.hls.extraWindowSegments);
      for (let i = 0; i < evictCount; i++) {
        const seg = this.window.shift()!;
        // An evicted EXT-X-DISCONTINUITY is accounted for in EXT-X-DISCONTINUITY-SEQUENCE (HLS spec §6.2.2).
        if (seg.discontinuity) this.discSeq++;
        this.retired.push({ seg, at: this.now() });
      }
    }
    this.purgeRetired();
    this.collectInits();
  }

  private purgeRetired(): void {
    const graceMs = 3 * this.targetDuration * 1000;
    const t = this.now();
    this.retired = this.retired.filter((r) => t - r.at <= graceMs);
  }

  private collectInits(): void {
    let min = Infinity;
    for (const s of this.window) min = Math.min(min, s.initVersion);
    for (const r of this.retired) min = Math.min(min, r.seg.initVersion);
    const latest = Math.max(...this.inits.keys());
    for (const v of [...this.inits.keys()]) if (v < min && v !== latest) this.inits.delete(v);
  }
}

export interface StoreOptions {
  hls: Config["hls"];
  logger?: Logger;
  now?: () => number;
}

export type StoreListener = (connectionId: string) => void;

/** All connections' output. Nothing is shared between connections (R10.3). */
export class HlsStore {
  private readonly states = new Map<string, ConnectionState>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly listeners = new Set<StoreListener>();
  private readonly dirty = new Set<string>();
  private observer: StoreObserver | undefined;
  private readonly now: () => number;

  constructor(private readonly opts: StoreOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** The state of a connection with at least one announced segment; undefined otherwise (404). */
  get(connectionId: string): ConnectionState | undefined {
    const s = this.states.get(connectionId);
    return s?.visible ? s : undefined;
  }

  get size(): number {
    return this.states.size;
  }

  /** Ids of the connections with at least one announced segment (the ones `snapshot` returns a state for). */
  visibleConnectionIds(): string[] {
    const ids: string[] = [];
    for (const [id, s] of this.states) if (s.visible) ids.push(id);
    return ids;
  }

  /** The state of a visible connection as a copy, for the metadata stream; undefined when not visible. */
  snapshot(connectionId: string): StoreSnapshot | undefined {
    return this.get(connectionId)?.snapshot();
  }

  /** Sets the observer; allowed once. */
  setObserver(observer: StoreObserver): void {
    if (this.observer) throw new Error("store observer already set");
    this.observer = observer;
  }

  /**
   * Called after the events of one pipeline operation were applied (coalesced in a microtask, so a listener never sees
   * a part without the hint that follows it).
   */
  subscribe(fn: StoreListener): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** A PipelineOutput that feeds the output of one connection. */
  output(connectionId: string, streamId: string): PipelineOutput {
    let ended = false;
    /** Inits reported before the first segmentStart: held back, so a never-visible connection reports nothing. */
    let deferred: { ver: number; change: StoreChange }[] = [];
    const state = (): ConnectionState => {
      let s = this.states.get(connectionId);
      if (!s) {
        s = new ConnectionState(this.opts.hls, this.now, streamId);
        this.states.set(connectionId, s);
      }
      return s;
    };
    const notify = (ver: number, change: StoreChange): void => {
      if (!this.observer) return;
      try {
        this.observer.change(connectionId, streamId, ver, change);
      } catch (e) {
        this.opts.logger?.error("store observer failed", { error: (e as Error).message });
      }
    };
    /** Increments ver and reports the change (held back while the connection is not visible). */
    const changed = (s: ConnectionState, change: StoreChange): void => {
      s.ver++;
      if (s.visible) notify(s.ver, change);
      else deferred.push({ ver: s.ver, change });
    };
    const segmentEnded = (s: ConnectionState, seg: SegmentRec): void => {
      const v = s.view();
      changed(s, {
        type: "segmentEnd",
        msn: seg.msn,
        durationSec: seg.durationSec,
        bitrate: segmentBitrate(seg),
        frameRate: seg.frameRate,
        mediaSequence: v.mediaSequence,
        discontinuitySequence: v.discontinuitySequence,
      });
    };
    const live = (fn: (s: ConnectionState) => void): void => {
      if (ended) return;
      fn(state());
      this.markDirty(connectionId);
    };
    return {
      init: (version, bytes, info) =>
        live((s) => {
          s.addInit(version, bytes, info);
          changed(s, { type: "init", version, info });
        }),
      segmentStart: (e) =>
        live((s) => {
          if (!s.visible) {
            for (const d of deferred) notify(d.ver, d.change);
            deferred = [];
          }
          s.segmentStart(e);
          changed(s, { type: "segmentStart", msn: e.msn, initVersion: e.initVersion, discontinuity: e.discontinuity, programDateTime: e.programDateTime });
        }),
      part: (e) =>
        live((s) => {
          if (s.part(e)) changed(s, { type: "part", msn: e.msn, index: e.index, durationSec: e.durationSec, independent: e.independent, bytes: e.bytes.length });
        }),
      hint: (e) =>
        live((s) => {
          s.setHint(e);
          changed(s, { type: "hint", msn: e.msn, index: e.index });
        }),
      segmentEnd: (e) =>
        live((s) => {
          const seg = s.segmentEnd(e);
          if (seg) segmentEnded(s, seg);
        }),
      end: () => {
        if (ended) return;
        ended = true;
        deferred = [];
        const s = this.states.get(connectionId);
        const completed = s?.end() ?? null;
        if (!s || completed === null) {
          // Closed before ready: no output ever existed, nothing is reported.
          this.states.delete(connectionId);
        } else {
          for (const seg of completed) segmentEnded(s, seg);
          changed(s, { type: "ended" });
          // R5.8: readable for the retention time, then removed.
          const t = setTimeout(() => {
            this.timers.delete(connectionId);
            this.states.delete(connectionId);
            this.removedObserved(connectionId, streamId);
            this.markDirty(connectionId);
          }, this.opts.hls.retentionMs);
          t.unref();
          this.timers.set(connectionId, t);
        }
        this.markDirty(connectionId);
      },
    };
  }

  private removedObserved(connectionId: string, streamId: string): void {
    if (!this.observer) return;
    try {
      this.observer.removed(connectionId, streamId);
    } catch (e) {
      this.opts.logger?.error("store observer failed", { error: (e as Error).message });
    }
  }

  /** Drops everything (shutdown). */
  close(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    const ids = [...this.states.keys()];
    this.states.clear();
    for (const id of ids) this.markDirty(id);
  }

  private markDirty(id: string): void {
    if (this.dirty.size === 0) queueMicrotask(() => this.flushDirty());
    this.dirty.add(id);
  }

  private flushDirty(): void {
    const ids = [...this.dirty];
    this.dirty.clear();
    for (const id of ids) {
      for (const l of [...this.listeners]) {
        try {
          l(id);
        } catch (e) {
          this.opts.logger?.error("store listener failed", { error: (e as Error).message });
        }
      }
    }
  }
}
