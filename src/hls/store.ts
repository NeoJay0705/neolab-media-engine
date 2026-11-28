import type { Config } from "../config/index.js";
import type { Logger } from "../log/index.js";
import type { PipelineOutput } from "../media/pipeline.js";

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
  private readonly inits = new Map<number, Buffer>();
  private hintRec: { msn: number; index: number } | null = null;
  private discSeq = 0;
  private endedFlag = false;
  /** Highest (msn, index) produced so far; monotonic across eviction. */
  lastPart: { msn: number; index: number } | null = null;
  /** Highest complete msn; -1 when none. */
  lastCompleteMsn = -1;

  constructor(
    private readonly hls: Config["hls"],
    private readonly now: () => number,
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
    return this.inits.get(version);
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

  addInit(version: number, bytes: Buffer): void {
    this.inits.set(version, bytes);
  }

  segmentStart(s: { msn: number; initVersion: number; discontinuity: boolean; programDateTime: number }): void {
    this.window.push({ ...s, parts: [], complete: false, durationSec: 0 });
  }

  part(p: { msn: number; index: number; durationSec: number; independent: boolean; bytes: Buffer }): void {
    const seg = this.window.find((s) => s.msn === p.msn);
    if (!seg) return;
    seg.parts.push({ index: p.index, durationSec: p.durationSec, independent: p.independent, bytes: p.bytes });
    this.lastPart = { msn: p.msn, index: p.index };
    if (this.hintRec && this.hintRec.msn === p.msn && this.hintRec.index === p.index) this.hintRec = null;
  }

  setHint(h: { msn: number; index: number }): void {
    this.hintRec = { msn: h.msn, index: h.index };
  }

  segmentEnd(e: { msn: number; durationSec: number }): void {
    const seg = this.window.find((s) => s.msn === e.msn);
    if (!seg) return;
    seg.complete = true;
    seg.durationSec = e.durationSec;
    this.lastCompleteMsn = Math.max(this.lastCompleteMsn, e.msn);
    this.evict();
  }

  /** Returns false when nothing was ever announced (closed before ready): the caller removes the state. */
  end(): boolean {
    this.endedFlag = true;
    this.hintRec = null;
    for (const s of this.window) {
      if (!s.complete) {
        s.complete = true;
        s.durationSec = s.parts.reduce((n, p) => n + p.durationSec, 0);
        this.lastCompleteMsn = Math.max(this.lastCompleteMsn, s.msn);
      }
    }
    return this.window.length > 0;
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

  /**
   * Called after the events of one pipeline operation were applied (coalesced in a microtask, so a listener never sees
   * a part without the hint that follows it).
   */
  subscribe(fn: StoreListener): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** A PipelineOutput that feeds the output of one connection. */
  output(connectionId: string): PipelineOutput {
    let ended = false;
    const state = (): ConnectionState => {
      let s = this.states.get(connectionId);
      if (!s) {
        s = new ConnectionState(this.opts.hls, this.now);
        this.states.set(connectionId, s);
      }
      return s;
    };
    const live = (fn: (s: ConnectionState) => void): void => {
      if (ended) return;
      fn(state());
      this.markDirty(connectionId);
    };
    return {
      init: (version, bytes) => live((s) => s.addInit(version, bytes)),
      segmentStart: (e) => live((s) => s.segmentStart(e)),
      part: (e) => live((s) => s.part(e)),
      hint: (e) => live((s) => s.setHint(e)),
      segmentEnd: (e) => live((s) => s.segmentEnd(e)),
      end: () => {
        if (ended) return;
        ended = true;
        const s = this.states.get(connectionId);
        if (!s || !s.end()) {
          // Closed before ready: no output ever existed.
          this.states.delete(connectionId);
        } else {
          // R5.8: readable for the retention time, then removed.
          const t = setTimeout(() => {
            this.timers.delete(connectionId);
            this.states.delete(connectionId);
            this.markDirty(connectionId);
          }, this.opts.hls.retentionMs);
          t.unref();
          this.timers.set(connectionId, t);
        }
        this.markDirty(connectionId);
      },
    };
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
