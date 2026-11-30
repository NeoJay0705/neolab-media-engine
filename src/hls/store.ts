import type { Config } from "../config/index.js";
import type { Logger } from "../log/index.js";
import type { InitInfo, PipelineOutput } from "../media/pipeline.js";

export interface PartRec {
  index: number;
  durationSec: number;
  independent: boolean;
  /** Empty for a gap part. */
  bytes: Buffer;
  /** A gap part (P9 D13): `GAP=YES`, no media; its URI answers 404. */
  gap: boolean;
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

/** A segment with any gap part is a gap segment (P9 D13): `#EXT-X-GAP`, its URI answers 404. */
export const segmentHasGap = (s: Pick<SegmentRec, "parts">): boolean => s.parts.some((p) => p.gap);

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
  /** Present (true) only on a gap part. */
  gap?: true;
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

/** P9 D14 roles. The primary is `source`; the others are created through `ConnectionOutput.addRendition`. */
export type RenditionRole = "source" | "track" | "transcode" | "compat";

/** What a caller says about a rendition it adds (the id is assigned by the store). */
export interface RenditionSpec {
  role: Exclude<RenditionRole, "source">;
  /** Source track number (role `track`). */
  track?: number;
  /** Configured bit rate in bit/s (roles `transcode`, `compat`): the BANDWIDTH fallback before a segment completes. */
  targetBitrate?: number;
}

/** The state of one visible rendition, for the `stream` message. */
export interface RenditionSnapshot {
  id: string;
  role: RenditionRole;
  track?: number;
  targetBitrate?: number;
  ended: boolean;
  /** Removed from the connection (not listed in `master.m3u8`); `ended` is true too. */
  removed: boolean;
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

/** The state of one visible connection, for the `stream` message (design P3 §3.2, §4.3; P9 D14). */
export interface StoreSnapshot {
  streamId: string;
  ver: number;
  ended: boolean;
  /** The renditions that have output, in id order (`"0"` first). */
  renditions: RenditionSnapshot[];
}

/** One state change of a connection (design P3 §3.2; P9 D14). */
export type StoreChange =
  /** `discontinuitySequence`: the rendition's EXT-X-DISCONTINUITY-SEQUENCE at its first segment (`discBefore`, D12). */
  | { type: "rendition_added"; rendition: string; role: RenditionRole; track?: number; targetBitrate?: number; discontinuitySequence: number }
  | { type: "rendition_removed"; rendition: string }
  | { type: "init"; rendition: string; version: number; info: InitInfo }
  | { type: "segmentStart"; rendition: string; msn: number; initVersion: number; discontinuity: boolean; programDateTime: number }
  | { type: "part"; rendition: string; msn: number; index: number; durationSec: number; independent: boolean; bytes: number; gap?: true }
  | { type: "hint"; rendition: string; msn: number; index: number }
  /** mediaSequence / discontinuitySequence: the window after any eviction this segment end caused. */
  | { type: "segmentEnd"; rendition: string; msn: number; durationSec: number; bitrate: number; frameRate: number; mediaSequence: number; discontinuitySequence: number; gap?: true }
  | { type: "ended" };

/**
 * Receives every state change synchronously, after it was applied and `ver` was incremented. A connection that was
 * never visible (closed before its first segment) produces no call at all; changes that precede the first segmentStart
 * of the primary are reported just after it. `removed` does not change `ver`; `HlsStore.close()` calls nothing.
 *
 * Several changes of one store operation (a rendition's first segmentStart reports `rendition_added`, its inits and the
 * segment start) are applied first and then reported in `ver` order, so while they are reported `snapshot(connectionId)`
 * already contains all of them.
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

/** One line of `master.m3u8` (P9 D12). */
export interface MasterEntry {
  /** Rendition directory relative to the connection directory: "" for the primary, "r<id>/" otherwise. */
  dir: string;
  bandwidth: number;
  codecs: string;
  width: number;
  height: number;
  /** 0 = unknown (no FRAME-RATE attribute). */
  frameRate: number;
}

/**
 * Per-connection output state of ONE rendition, fed by one pipeline (design §6.2, §6.4, §6.6; P9 D12).
 *
 * Window (HLS spec §6.2.2, draft-pantos-hls-rfc8216bis-22): a segment is removed from the playlist only if the
 * remaining complete segments still total at least 3 x TARGETDURATION; `extraWindowSegments` more are kept on top.
 * A removed segment's media stays downloadable for another 3 x TARGETDURATION (§6.2.2: clients MUST be able to
 * download a Partial Segment for at least three Target Durations after its EXT-X-PART tag is removed).
 */
export class RenditionState {
  private window: SegmentRec[] = [];
  private retired: Retired[] = [];
  private readonly inits = new Map<number, { bytes: Buffer; info: InitInfo }>();
  /** Inits that arrived before the first segmentStart: reported with it (design P3 §3.2). */
  heldInits: { version: number; info: InitInfo }[] = [];
  private hintRec: { msn: number; index: number } | null = null;
  private discSeq = 0;
  private endedFlag = false;
  /** Removed from the connection (P9 D12): ended, and not listed in `master.m3u8`. */
  removed = false;
  /** Highest (msn, index) produced so far; monotonic across eviction. */
  lastPart: { msn: number; index: number } | null = null;
  /** Highest complete msn; -1 when none. */
  lastCompleteMsn = -1;

  constructor(
    private readonly hls: Config["hls"],
    private readonly now: () => number,
    readonly id: string,
    readonly role: RenditionRole,
    readonly track?: number,
    readonly targetBitrate?: number,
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
  /** The rendition directory relative to the connection directory. */
  get dir(): string {
    return this.id === "0" ? "" : `r${this.id}/`;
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

  /** Copy of the state for the metadata stream; see RenditionSnapshot. */
  snapshot(): RenditionSnapshot {
    const v = this.view();
    return {
      id: this.id,
      role: this.role,
      ...(this.track !== undefined ? { track: this.track } : {}),
      ...(this.targetBitrate !== undefined ? { targetBitrate: this.targetBitrate } : {}),
      ended: this.endedFlag,
      removed: this.removed,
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
          parts: s.parts.map((p) => ({ index: p.index, durationSec: p.durationSec, independent: p.independent, bytes: p.bytes.length, ...(p.gap ? { gap: true as const } : {}) })),
        })),
        hint: v.hint === null ? null : { ...v.hint },
      },
      inits: [...this.inits.entries()].sort((x, y) => x[0] - y[0]).map(([version, i]) => ({ version, info: { ...i.info } })),
    };
  }

  /** A gap part has no media: undefined (404), as for a part that never existed. */
  getPart(msn: number, index: number): Buffer | undefined {
    const p = this.find(msn)?.parts.find((x) => x.index === index);
    return p && !p.gap ? p.bytes : undefined;
  }

  /** A segment is served once complete: the concatenation of its parts (valid because of default-base-is-moof). A gap segment is not served. */
  getSegment(msn: number): Buffer | undefined {
    const s = this.find(msn);
    return s?.complete && !segmentHasGap(s) ? Buffer.concat(s.parts.map((p) => p.bytes)) : undefined;
  }

  /**
   * The `master.m3u8` line of this rendition (P9 D12); undefined when it has no output, is removed, or no bandwidth can
   * be determined. BANDWIDTH = the highest complete-segment bitrate, else the target bitrate, else the bitrate of the
   * emitted (non-gap) parts. CODECS / RESOLUTION from the init of the last segment, FRAME-RATE = the highest non-zero
   * measured frame rate of the complete segments.
   */
  masterEntry(): MasterEntry | undefined {
    if (this.removed || !this.visible) return undefined;
    let bandwidth = 0;
    let frameRate = 0;
    for (const s of this.window) {
      if (!s.complete) continue;
      bandwidth = Math.max(bandwidth, segmentBitrate(s));
      frameRate = Math.max(frameRate, s.frameRate);
    }
    if (bandwidth === 0 && this.targetBitrate !== undefined) bandwidth = this.targetBitrate;
    if (bandwidth === 0) {
      let bytes = 0;
      let sec = 0;
      for (const s of this.window) {
        for (const p of s.parts) {
          if (p.gap) continue;
          bytes += p.bytes.length;
          sec += p.durationSec;
        }
      }
      if (sec > 0) bandwidth = Math.round((bytes * 8) / sec);
    }
    const last = this.window[this.window.length - 1]!;
    const init = this.inits.get(last.initVersion)?.info;
    if (bandwidth <= 0 || !init) return undefined;
    return { dir: this.dir, bandwidth, codecs: init.codecs, width: init.width, height: init.height, frameRate };
  }

  // ------------------------------------------------------------ pipeline events

  addInit(version: number, bytes: Buffer, info: InitInfo): void {
    this.inits.set(version, { bytes, info });
  }

  /** `discBefore` (followers, D12): the discontinuity sequence of a rendition's first segment. */
  segmentStart(s: { msn: number; initVersion: number; discontinuity: boolean; programDateTime: number; discBefore?: number }): void {
    if (this.window.length === 0 && this.lastPart === null && s.discBefore !== undefined) this.discSeq = s.discBefore;
    this.window.push({ msn: s.msn, initVersion: s.initVersion, discontinuity: s.discontinuity, programDateTime: s.programDateTime, parts: [], complete: false, durationSec: 0, frameRate: 0 });
  }

  /** Returns false when the segment is not in the window (nothing changed). */
  part(p: { msn: number; index: number; durationSec: number; independent: boolean; bytes: Buffer; gap?: true }): boolean {
    const seg = this.window.find((s) => s.msn === p.msn);
    if (!seg) return false;
    seg.parts.push({ index: p.index, durationSec: p.durationSec, independent: p.independent, bytes: p.bytes, gap: p.gap === true });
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
   * Ends the rendition: ENDLIST, no hint, the open segments are completed. Returns the segments completed by it, or
   * null when nothing was ever announced.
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

/** The state of one connection: one `ver` and the set of renditions (P9 D12). `"0"` is the primary. */
export class ConnectionState {
  /** Incremented by the store with every state change (design P3 §3.2). */
  ver = 0;
  /** The connection ended (the primary's `end()`). */
  ended = false;
  /** Changes made while the connection was not visible yet; reported with the primary's first segmentStart. */
  deferred: { ver: number; change: StoreChange }[] = [];
  private readonly rends = new Map<string, RenditionState>();
  private nextId = 1;

  constructor(
    private readonly hls: Config["hls"],
    private readonly now: () => number,
    readonly streamId: string,
  ) {
    this.rends.set("0", new RenditionState(hls, now, "0", "source"));
  }

  get primary(): RenditionState {
    return this.rends.get("0")!;
  }

  /** Visible once the primary announced its first segment. */
  get visible(): boolean {
    return this.primary.visible;
  }

  /** All renditions (also not yet visible and removed ones), in creation order. */
  get renditions(): RenditionState[] {
    return [...this.rends.values()];
  }

  /** A rendition by id, visible or not. */
  byId(id: string): RenditionState | undefined {
    return this.rends.get(id);
  }

  /** A rendition with output, by id; undefined for an unknown id and for one without a segment yet. */
  rendition(id: string): RenditionState | undefined {
    const r = this.rends.get(id);
    return r?.visible ? r : undefined;
  }

  addRendition(spec: RenditionSpec): RenditionState {
    const id = String(this.nextId++);
    const r = new RenditionState(this.hls, this.now, id, spec.role, spec.track, spec.targetBitrate);
    this.rends.set(id, r);
    return r;
  }

  /** The non-removed renditions with output, in id order (the content of `master.m3u8`). */
  masterEntries(): MasterEntry[] {
    const out: MasterEntry[] = [];
    for (const r of this.rends.values()) {
      const e = r.masterEntry();
      if (e) out.push(e);
    }
    return out;
  }

  snapshot(): StoreSnapshot {
    return {
      streamId: this.streamId,
      ver: this.ver,
      ended: this.ended,
      renditions: [...this.rends.values()].filter((r) => r.visible).map((r) => r.snapshot()),
    };
  }
}

export interface StoreOptions {
  hls: Config["hls"];
  logger?: Logger;
  now?: () => number;
}

export type StoreListener = (connectionId: string) => void;

/** The output of an extra rendition (P9 D12): feed it like a pipeline output; `end()` removes the rendition. */
export interface RenditionOutput extends PipelineOutput {
  /** The rendition id ("1", "2", … in creation order; "" for an output that is dead because the connection ended). */
  readonly id: string;
}

/** Creates the output of an extra rendition of a connection. */
export type RenditionFactory = (spec: RenditionSpec) => RenditionOutput;

/** The connection's output: the primary's `PipelineOutput` plus the means to add renditions. */
export interface ConnectionOutput extends PipelineOutput {
  /** Adds a rendition (id by creation order). It becomes visible with its first `segmentStart`. After the connection ended the output is dead (ignores everything). */
  addRendition: RenditionFactory;
}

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

  /** The state of a connection with at least one announced segment of the primary; undefined otherwise (404). */
  get(connectionId: string): ConnectionState | undefined {
    const s = this.states.get(connectionId);
    return s?.visible ? s : undefined;
  }

  /** A rendition with output of a visible connection; undefined otherwise (404). */
  getRendition(connectionId: string, rendition: string): RenditionState | undefined {
    return this.get(connectionId)?.rendition(rendition);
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

  /**
   * Removes an extra rendition (P9 D12): it ends (ENDLIST, no hint, open segments completed), held requests are
   * released, it leaves `master.m3u8`; its media stays readable until the connection's retention ends. Returns false
   * for the primary, an unknown or an already ended rendition.
   */
  removeRendition(connectionId: string, rendition: string): boolean {
    const cs = this.states.get(connectionId);
    const rs = cs?.byId(rendition);
    if (!cs || !rs || rs.id === "0" || cs.ended || rs.ended) return false;
    this.endRendition(cs, connectionId, rs);
    return true;
  }

  // ------------------------------------------------------------ reporting

  private notify(connectionId: string, streamId: string, ver: number, change: StoreChange): void {
    if (!this.observer) return;
    try {
      this.observer.change(connectionId, streamId, ver, change);
    } catch (e) {
      this.opts.logger?.error("store observer failed", { error: (e as Error).message });
    }
  }

  /**
   * Gives the changes consecutive `ver`s and reports them (held back while the connection is not visible). The state
   * already contains all of them (see StoreObserver).
   */
  private emit(cs: ConnectionState, connectionId: string, changes: StoreChange[]): void {
    const entries = changes.map((change) => ({ ver: ++cs.ver, change }));
    if (!cs.visible) {
      cs.deferred.push(...entries);
      return;
    }
    const all = [...cs.deferred, ...entries];
    cs.deferred = [];
    for (const e of all) this.notify(connectionId, cs.streamId, e.ver, e.change);
  }

  private segmentEndChange(rs: RenditionState, seg: SegmentRec, gap?: true): StoreChange {
    const v = rs.view();
    const hasGap = gap === true || segmentHasGap(seg);
    return {
      type: "segmentEnd",
      rendition: rs.id,
      msn: seg.msn,
      durationSec: seg.durationSec,
      bitrate: segmentBitrate(seg),
      frameRate: seg.frameRate,
      mediaSequence: v.mediaSequence,
      discontinuitySequence: v.discontinuitySequence,
      ...(hasGap ? { gap: true as const } : {}),
    };
  }

  /** Ends one extra rendition (P9 D12): the rendition's own `end()`, or `removeRendition`. */
  private endRendition(cs: ConnectionState, connectionId: string, rs: RenditionState): void {
    const completed = rs.end();
    rs.removed = true;
    rs.heldInits = [];
    if (completed !== null) {
      this.emit(cs, connectionId, [...completed.map((seg) => this.segmentEndChange(rs, seg)), { type: "rendition_removed", rendition: rs.id }]);
    }
    this.markDirty(connectionId);
  }

  /** The output of one rendition of the connection state `cs()` (called per event; undefined = dead). */
  private renditionOutput(connectionId: string, cs: () => ConnectionState | undefined, rid: string): PipelineOutput {
    const primary = rid === "0";
    const rend = (): { s: ConnectionState; r: RenditionState } | undefined => {
      const s = cs();
      const r = s?.byId(rid);
      return s && r && !s.ended && !r.ended ? { s, r } : undefined;
    };
    const live = (fn: (s: ConnectionState, r: RenditionState) => void): void => {
      const x = rend();
      if (!x) return;
      fn(x.s, x.r);
      this.markDirty(connectionId);
    };
    return {
      init: (version, bytes, info) =>
        live((s, r) => {
          r.addInit(version, bytes, info);
          if (r.visible) this.emit(s, connectionId, [{ type: "init", rendition: rid, version, info }]);
          else r.heldInits.push({ version, info });
        }),
      segmentStart: (e) =>
        live((s, r) => {
          const first = !r.visible;
          r.segmentStart(e);
          const changes: StoreChange[] = [];
          if (first) {
            // P9 D14: `rendition_added`, its inits and the segment start, consecutive. The primary has no
            // `rendition_added`: it is implied by `stream`, which is how a subscriber learns of the connection (the
            // connection is visible exactly when the primary is, so no incremental message can precede its `stream`).
            if (!primary) changes.push({ type: "rendition_added", rendition: rid, role: r.role, ...(r.track !== undefined ? { track: r.track } : {}), ...(r.targetBitrate !== undefined ? { targetBitrate: r.targetBitrate } : {}), discontinuitySequence: r.view().discontinuitySequence });
            for (const i of r.heldInits) changes.push({ type: "init", rendition: rid, version: i.version, info: i.info });
            r.heldInits = [];
          }
          changes.push({ type: "segmentStart", rendition: rid, msn: e.msn, initVersion: e.initVersion, discontinuity: e.discontinuity, programDateTime: e.programDateTime });
          this.emit(s, connectionId, changes);
        }),
      part: (e) =>
        live((s, r) => {
          if (r.part(e)) {
            this.emit(s, connectionId, [{ type: "part", rendition: rid, msn: e.msn, index: e.index, durationSec: e.durationSec, independent: e.independent, bytes: e.bytes.length, ...(e.gap ? { gap: true as const } : {}) }]);
          }
        }),
      hint: (e) =>
        live((s, r) => {
          r.setHint(e);
          this.emit(s, connectionId, [{ type: "hint", rendition: rid, msn: e.msn, index: e.index }]);
        }),
      segmentEnd: (e) =>
        live((s, r) => {
          const seg = r.segmentEnd(e);
          if (seg) this.emit(s, connectionId, [this.segmentEndChange(r, seg, e.gap)]);
        }),
      end: () => {
        const x = rend();
        if (!x || primary) return; // the primary's end is the connection's (ConnectionOutput)
        this.endRendition(x.s, connectionId, x.r);
      },
    };
  }

  /**
   * The output of one connection: a PipelineOutput for the primary rendition `"0"` plus `addRendition` for the others
   * (P9 D12). The primary's `end()` ends the connection and every rendition; an extra rendition's `end()` removes it.
   */
  output(connectionId: string, streamId: string): ConnectionOutput {
    let ended = false;
    /** Set once this output saw its connection state: a state that is gone afterwards (retention, closed before ready) is not recreated. */
    let seen = false;
    const cs = (): ConnectionState | undefined => {
      if (ended) return undefined;
      let s = this.states.get(connectionId);
      if (!s) {
        if (seen) return undefined;
        s = new ConnectionState(this.opts.hls, this.now, streamId);
        this.states.set(connectionId, s);
      }
      seen = true;
      return s;
    };
    const primary = this.renditionOutput(connectionId, cs, "0");
    return {
      ...primary,
      addRendition: (spec) => {
        const s = cs();
        if (!s || s.ended) return deadOutput();
        const r = s.addRendition(spec);
        return { ...this.renditionOutput(connectionId, cs, r.id), id: r.id };
      },
      end: () => {
        if (ended) return;
        const s = this.states.get(connectionId);
        ended = true;
        const completed: { r: RenditionState; segs: SegmentRec[] }[] = [];
        if (s) {
          s.ended = true;
          for (const r of s.renditions) {
            if (r.ended) continue; // a removed rendition completed its segments when it was removed
            completed.push({ r, segs: r.end() ?? [] });
          }
        }
        if (!s || !s.visible) {
          // Closed before ready: no output ever existed, nothing is reported.
          if (s) {
            s.deferred = [];
            this.states.delete(connectionId);
          }
        } else {
          const changes: StoreChange[] = [];
          for (const { r, segs } of completed) for (const seg of segs) changes.push(this.segmentEndChange(r, seg));
          changes.push({ type: "ended" });
          this.emit(s, connectionId, changes);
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

const noop = (): void => undefined;
/** An output that ignores everything (the connection already ended). */
function deadOutput(): RenditionOutput {
  return { id: "", init: noop, segmentStart: noop, part: noop, hint: noop, segmentEnd: noop, end: noop };
}
