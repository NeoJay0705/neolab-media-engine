import type { RecordingConfig } from "../config/index.js";
import type { HlsStore, StoreChange, StoreObserver } from "../hls/store.js";
import type { Logger } from "../log/index.js";
import { baseOf, renditionBaseOf } from "../metadata/messages.js";
import type { ObjectStore } from "./storage/types.js";

/** P10 §3: the metadata-stream messages the recorder produces (`key` is the full object key, prefix included). */
export type RecordingMessage =
  | { type: "recording_init"; connectionId: string; streamId: string; rseq: number; rendition: string; version: number; key: string }
  | {
      type: "recording_segment";
      connectionId: string;
      streamId: string;
      rseq: number;
      rendition: string;
      msn: number;
      status: "uploaded" | "dropped" | "gap";
      key?: string;
      initVersion: number;
      discontinuity: boolean;
      programDateTime: number;
      durationSec: number;
    };

export interface RecorderOptions {
  store: Pick<HlsStore, "getRendition">;
  objectStore: ObjectStore;
  /** Normalized storage prefix: "" or ending in "/". */
  prefix: string;
  recording: Pick<RecordingConfig, "maxBufferBytes" | "maxConcurrentUploads" | "retryTimeoutMs" | "requestTimeoutMs" | "indexIntervalMs">;
  nodeId: string;
  bootId: string;
  notify: (connectionId: string, streamId: string, message: RecordingMessage) => void;
  /** Each dropped segment (not a gap). */
  onDropped?: () => void;
  /** Each failed upload attempt (media and index). */
  onUploadFailure?: () => void;
  logger?: Logger;
}

/** P10 D4. */
const CACHE_CONTROL = "public, max-age=31536000, immutable";
/** P10 D6. */
const BACKOFF_FIRST_MS = 1000;
const BACKOFF_MAX_MS = 10000;

type InitState = "pending" | "uploaded" | "dropped";
type SegStatus = "uploaded" | "dropped" | "gap";
type ItemState = "waiting" | "queued" | "inflight" | "backoff" | "done";

interface InitEntry {
  rendition: string;
  version: number;
  key: string;
}

interface SegEntry {
  rendition: string;
  msn: number;
  status: SegStatus;
  key?: string;
  initVersion: number;
  discontinuity: boolean;
  programDateTime: number;
  durationSec: number;
}

interface InitRec {
  state: InitState;
  /** Segment items waiting for this init (outside the FIFO). */
  waiters: Item[];
  entry: InitEntry;
}

interface SegStart {
  initVersion: number;
  discontinuity: boolean;
  programDateTime: number;
}

interface Item {
  kind: "init" | "segment" | "index";
  conn: Conn;
  key: string;
  body: Buffer;
  contentType: string;
  state: ItemState;
  /** Time of the first attempt (D6). */
  firstAt: number | undefined;
  failures: number;
  /** Identifies the current attempt; a stale attempt result is ignored. */
  token: number;
  backoffTimer: NodeJS.Timeout | undefined;
  requestTimer: NodeJS.Timeout | undefined;
  abort: AbortController | undefined;
  /** init: its own record; segment: the record of the init it needs (absent: unknown, no dependency). */
  initRec?: InitRec;
  /** segment: the entry to report; index: nothing. */
  seg?: SegEntry;
  /** index: what it carries, restored when a periodic one is dropped. */
  take?: { inits: InitEntry[]; segs: SegEntry[]; final: boolean };
}

interface Conn {
  id: string;
  streamId: string;
  /** At least one store change was seen. */
  visible: boolean;
  /** The store reported `ended` (or close() treats it so). */
  ended: boolean;
  finalStarted: boolean;
  rseq: number;
  nextSeq: number;
  /** Items (inits and segments) not settled. */
  unsettled: number;
  /** Segment entries of the connection, settled so far (the final index's `total`). */
  total: number;
  starts: Map<string, SegStart>;
  inits: Map<string, InitRec>;
  /** Entries settled since the last written index (the only per-entry state kept). */
  pendingInits: InitEntry[];
  pendingSegs: SegEntry[];
  /** The index write in flight (queued, in flight or backing off). */
  index: Item | undefined;
}

/**
 * Records the HLS output of the connections that asked for it to object storage (P10). One per node; it observes the
 * `HlsStore`. See design D3–D11.
 */
export class Recorder implements StoreObserver {
  private readonly conns = new Map<string, Conn>();
  /** Every item not done. */
  private readonly items = new Set<Item>();
  /** D5: ready items, FIFO. */
  private ready: Item[] = [];
  private inflight = 0;
  private bytes = 0;
  private tickTimer: NodeJS.Timeout | undefined;
  private closing = false;
  /** The close deadline passed: nothing is written any more. */
  private aborted = false;
  private closePromise: Promise<void> | undefined;
  private finishClose: (() => void) | undefined;

  constructor(private readonly o: RecorderOptions) {}

  // ------------------------------------------------------------ public

  /** Called before any store change of a recorded connection. */
  track(connectionId: string, streamId: string): void {
    if (this.closing || this.conns.has(connectionId)) return;
    this.conns.set(connectionId, {
      id: connectionId,
      streamId,
      visible: false,
      ended: false,
      finalStarted: false,
      rseq: 0,
      nextSeq: 0,
      unsettled: 0,
      total: 0,
      starts: new Map(),
      inits: new Map(),
      pendingInits: [],
      pendingSegs: [],
      index: undefined,
    });
    if (this.tickTimer === undefined) {
      this.tickTimer = setInterval(() => this.tick(), this.o.recording.indexIntervalMs);
      this.tickTimer.unref();
    }
  }

  /** RTMP lifecycle close (D9): a connection that never had a store change is forgotten. */
  closed(connectionId: string): void {
    const c = this.conns.get(connectionId);
    if (c && !c.visible) this.forget(c);
  }

  change(connectionId: string, streamId: string, _ver: number, change: StoreChange): void {
    if (this.closing) return;
    const c = this.conns.get(connectionId);
    if (!c) return;
    c.visible = true;
    c.streamId = streamId;
    switch (change.type) {
      case "init":
        this.onInit(c, change.rendition, change.version);
        break;
      case "segmentStart":
        c.starts.set(`${change.rendition}:${change.msn}`, { initVersion: change.initVersion, discontinuity: change.discontinuity, programDateTime: change.programDateTime });
        break;
      case "segmentEnd":
        this.onSegmentEnd(c, change);
        break;
      case "ended":
        c.ended = true;
        this.maybeFinalize(c);
        break;
      default:
        break;
    }
  }

  removed(_connectionId: string, _streamId: string): void {}

  /** D5: bytes of every held item. */
  bufferBytes(): number {
    return this.bytes;
  }

  /** D11. */
  close(timeoutMs: number): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    if (this.tickTimer !== undefined) clearInterval(this.tickTimer);
    this.tickTimer = undefined;
    this.closePromise = new Promise<void>((resolve) => {
      let deadline: NodeJS.Timeout | undefined;
      this.finishClose = () => {
        if (deadline) clearTimeout(deadline);
        this.finishClose = undefined;
        resolve();
      };
      for (const c of [...this.conns.values()]) {
        if (!c.visible) this.forget(c);
        else {
          c.ended = true;
          this.maybeFinalize(c);
        }
      }
      if (this.conns.size === 0) {
        this.finishClose?.();
        return;
      }
      deadline = setTimeout(() => this.abortAll(), Math.max(0, timeoutMs));
    });
    return this.closePromise;
  }

  // ------------------------------------------------------------ changes

  private onInit(c: Conn, rendition: string, version: number): void {
    const key = this.o.prefix + renditionBaseOf(c.id, rendition) + `init-${version}.mp4`;
    const rec: InitRec = { state: "pending", waiters: [], entry: { rendition, version, key } };
    c.inits.set(`${rendition}:${version}`, rec);
    const src = this.o.store.getRendition(c.id, rendition)?.getInit(version);
    if (!src) {
      this.o.logger?.warn("recording: init bytes missing", { connectionId: c.id, rendition, version });
      rec.state = "dropped";
      return;
    }
    // Always admitted (D5).
    // Store inits are never mutated: no copy.
    const item = this.newItem("init", c, key, src, "video/mp4");
    item.initRec = rec;
    c.unsettled++;
    this.enqueue(item);
    this.pump();
  }

  private onSegmentEnd(c: Conn, ch: Extract<StoreChange, { type: "segmentEnd" }>): void {
    const sk = `${ch.rendition}:${ch.msn}`;
    const start = c.starts.get(sk) ?? { initVersion: 0, discontinuity: false, programDateTime: 0 };
    c.starts.delete(sk);
    const entry: SegEntry = {
      rendition: ch.rendition,
      msn: ch.msn,
      status: "dropped",
      initVersion: start.initVersion,
      discontinuity: start.discontinuity,
      programDateTime: start.programDateTime,
      durationSec: ch.durationSec,
    };
    if (ch.gap === true) {
      this.emitSegment(c, { ...entry, status: "gap" });
      this.maybeFinalize(c);
      return;
    }
    const rec = c.inits.get(`${ch.rendition}:${start.initVersion}`);
    if (rec?.state === "dropped") {
      this.dropNow(c, entry);
      return;
    }
    const src = this.o.store.getRendition(c.id, ch.rendition)?.getSegment(ch.msn);
    if (!src) {
      this.o.logger?.warn("recording: segment bytes missing", { connectionId: c.id, rendition: ch.rendition, msn: ch.msn });
      this.dropNow(c, entry);
      return;
    }
    if (this.bytes + src.length > this.o.recording.maxBufferBytes) {
      this.o.logger?.warn("recording: buffer full, segment dropped", { connectionId: c.id, rendition: ch.rendition, msn: ch.msn, bytes: src.length });
      this.dropNow(c, entry);
      return;
    }
    const key = this.o.prefix + renditionBaseOf(c.id, ch.rendition) + `seg-${ch.msn}.m4s`;
    // getSegment returns a fresh concatenation, independent of later eviction (D3): no second copy.
    const item = this.newItem("segment", c, key, src, "video/iso.segment");
    item.seg = entry;
    if (rec) item.initRec = rec;
    c.unsettled++;
    if (rec?.state === "pending") {
      item.state = "waiting";
      rec.waiters.push(item);
    } else {
      this.enqueue(item);
      this.pump();
    }
  }

  // ------------------------------------------------------------ items and queue

  private newItem(kind: Item["kind"], conn: Conn, key: string, body: Buffer, contentType: string): Item {
    const item: Item = { kind, conn, key, body, contentType, state: "queued", firstAt: undefined, failures: 0, token: 0, backoffTimer: undefined, requestTimer: undefined, abort: undefined };
    this.bytes += body.length;
    this.items.add(item);
    return item;
  }

  private enqueue(item: Item): void {
    item.state = "queued";
    this.ready.push(item);
  }

  private pump(): void {
    if (this.aborted) return;
    while (this.inflight < this.o.recording.maxConcurrentUploads && this.ready.length > 0) {
      this.attempt(this.ready.shift()!);
    }
  }

  private attempt(item: Item): void {
    item.state = "inflight";
    this.inflight++;
    item.firstAt ??= Date.now();
    const token = ++item.token;
    const ac = new AbortController();
    item.abort = ac;
    let finished = false;
    const finish = (err: unknown, failed: boolean): void => {
      if (finished) return;
      finished = true;
      if (item.token !== token || item.state !== "inflight") return;
      clearTimeout(item.requestTimer);
      item.requestTimer = undefined;
      item.abort = undefined;
      if (failed) this.failed(item, err);
      else this.settle(item, "uploaded");
      this.pump();
    };
    item.requestTimer = setTimeout(() => {
      ac.abort();
      finish(new Error(`request timeout after ${this.o.recording.requestTimeoutMs} ms`), true);
    }, this.o.recording.requestTimeoutMs);
    try {
      this.o.objectStore.put(item.key, item.body, { contentType: item.contentType, cacheControl: CACHE_CONTROL, signal: ac.signal }).then(
        () => finish(undefined, false),
        (e: unknown) => finish(e, true),
      );
    } catch (e) {
      finish(e, true);
    }
  }

  /** D6. */
  private failed(item: Item, err: unknown): void {
    // The attempt is over: free its slot now (`release` frees the slot of an in-flight item only).
    item.state = "backoff";
    this.inflight--;
    item.failures++;
    try {
      this.o.onUploadFailure?.();
    } catch {
      /* a metric callback must not break the queue */
    }
    const now = Date.now();
    const limit = item.firstAt! + this.o.recording.retryTimeoutMs;
    this.o.logger?.warn("recording: upload failed", { key: item.key, attempt: item.failures, error: err instanceof Error ? err.message : String(err) });
    if (now >= limit) {
      this.settle(item, "dropped");
      return;
    }
    const delay = Math.min(BACKOFF_FIRST_MS * 2 ** (item.failures - 1), BACKOFF_MAX_MS, limit - now);
    item.backoffTimer = setTimeout(() => {
      item.backoffTimer = undefined;
      if (item.state !== "backoff") return;
      this.enqueue(item);
      this.pump();
    }, delay);
  }

  /** An item reached its final status (it is no longer held). */
  private settle(item: Item, status: "uploaded" | "dropped"): void {
    const c = item.conn;
    this.release(item);
    if (item.kind === "init") {
      const rec = item.initRec!;
      rec.state = status;
      c.unsettled--;
      if (status === "uploaded") {
        c.pendingInits.push(rec.entry);
        this.send(c, { type: "recording_init", connectionId: c.id, streamId: c.streamId, rseq: ++c.rseq, rendition: rec.entry.rendition, version: rec.entry.version, key: rec.entry.key });
      } else {
        this.o.logger?.warn("recording: init dropped", { connectionId: c.id, key: item.key });
      }
      const waiters = rec.waiters;
      rec.waiters = [];
      for (const w of waiters) {
        if (status === "uploaded") {
          this.enqueue(w);
        } else {
          this.settle(w, "dropped");
        }
      }
      this.maybeFinalize(c);
    } else if (item.kind === "segment") {
      c.unsettled--;
      const e = item.seg!;
      if (status === "uploaded") this.emitSegment(c, { ...e, status: "uploaded", key: item.key });
      else this.emitSegment(c, { ...e, status: "dropped" });
      this.maybeFinalize(c);
    } else {
      this.indexSettled(item, status);
    }
    this.pump();
  }

  /** Detaches the item from the queue structures and releases its bytes; marks it done. */
  private release(item: Item): void {
    if (item.state === "done") return;
    if (item.state === "queued") {
      const i = this.ready.indexOf(item);
      if (i >= 0) this.ready.splice(i, 1);
    } else if (item.state === "waiting") {
      const w = item.initRec?.waiters;
      const i = w ? w.indexOf(item) : -1;
      if (w && i >= 0) w.splice(i, 1);
    } else if (item.state === "inflight") {
      this.inflight--;
      item.abort?.abort();
    }
    clearTimeout(item.backoffTimer);
    clearTimeout(item.requestTimer);
    item.backoffTimer = undefined;
    item.requestTimer = undefined;
    item.abort = undefined;
    item.state = "done";
    this.items.delete(item);
    this.bytes -= item.body.length;
  }

  // ------------------------------------------------------------ segment settlement and notification

  /** A segment dropped without ever being an item (D5: dropped init, memory limit, missing bytes). */
  private dropNow(c: Conn, entry: SegEntry): void {
    this.emitSegment(c, { ...entry, status: "dropped" });
    this.maybeFinalize(c);
  }

  /** Records the settled entry for the index, notifies (D7) and counts a drop. */
  private emitSegment(c: Conn, e: SegEntry): void {
    c.total++;
    c.pendingSegs.push(e);
    if (e.status === "dropped") {
      try {
        this.o.onDropped?.();
      } catch {
        /* a metric callback must not break the queue */
      }
    }
    this.send(c, {
      type: "recording_segment",
      connectionId: c.id,
      streamId: c.streamId,
      rseq: ++c.rseq,
      rendition: e.rendition,
      msn: e.msn,
      status: e.status,
      ...(e.key !== undefined ? { key: e.key } : {}),
      initVersion: e.initVersion,
      discontinuity: e.discontinuity,
      programDateTime: e.programDateTime,
      durationSec: e.durationSec,
    });
  }

  private send(c: Conn, m: RecordingMessage): void {
    try {
      this.o.notify(c.id, c.streamId, m);
    } catch (e) {
      this.o.logger?.error("recording notify failed", { error: (e as Error).message });
    }
  }

  // ------------------------------------------------------------ index (D8)

  private tick(): void {
    if (this.closing) return;
    for (const c of this.conns.values()) {
      if (c.index || c.finalStarted) continue;
      if (c.pendingInits.length === 0 && c.pendingSegs.length === 0) continue;
      this.writeIndex(c, false);
    }
  }

  /** The final index once the connection ended, every item settled and no index write is in flight. */
  private maybeFinalize(c: Conn): void {
    if (this.aborted || !c.ended || c.finalStarted || c.unsettled > 0 || c.index) return;
    c.finalStarted = true;
    this.writeIndex(c, true);
  }

  private writeIndex(c: Conn, final: boolean): void {
    if (this.aborted) return;
    const take = { inits: c.pendingInits, segs: c.pendingSegs, final };
    c.pendingInits = [];
    c.pendingSegs = [];
    const seq = c.nextSeq++;
    const doc = {
      version: 1,
      nodeId: this.o.nodeId,
      bootId: this.o.bootId,
      connectionId: c.id,
      streamId: c.streamId,
      seq,
      complete: final,
      ...(final ? { total: c.total } : {}),
      inits: take.inits.map((i) => ({ rendition: i.rendition, version: i.version, key: i.key })),
      segments: take.segs.map((s) => ({
        rendition: s.rendition,
        msn: s.msn,
        status: s.status,
        ...(s.key !== undefined ? { key: s.key } : {}),
        initVersion: s.initVersion,
        discontinuity: s.discontinuity,
        programDateTime: s.programDateTime,
        durationSec: s.durationSec,
      })),
    };
    const key = this.o.prefix + baseOf(c.id) + `index-${seq}.json`;
    const item = this.newItem("index", c, key, Buffer.from(JSON.stringify(doc)), "application/json");
    item.take = take;
    c.index = item;
    this.enqueue(item);
    this.pump();
  }

  private indexSettled(item: Item, status: "uploaded" | "dropped"): void {
    const c = item.conn;
    c.index = undefined;
    const take = item.take!;
    if (status === "dropped") {
      this.o.logger?.warn("recording: index dropped", { connectionId: c.id, key: item.key, final: take.final });
      if (!take.final) {
        // The entries go into the next index (new seq).
        // concat, not unshift(...): a long outage can leave more entries than the argument-count limit.
        c.pendingInits = take.inits.concat(c.pendingInits);
        c.pendingSegs = take.segs.concat(c.pendingSegs);
      }
    }
    if (take.final) {
      this.forget(c);
      return;
    }
    this.maybeFinalize(c);
  }

  // ------------------------------------------------------------ forgetting, deadline

  private forget(c: Conn): void {
    this.conns.delete(c.id);
    if (this.conns.size === 0 && this.tickTimer !== undefined) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
    if (this.closing && this.conns.size === 0) this.finishClose?.();
  }

  /** D11 deadline: abort in-flight requests, report every unsettled segment dropped, abandon unwritten indexes. */
  private abortAll(): void {
    this.aborted = true;
    for (const item of [...this.items]) {
      if (item.state === "done") continue;
      if (item.kind === "index") {
        this.release(item);
        item.conn.index = undefined;
      } else {
        this.settle(item, "dropped");
      }
    }
    this.ready = [];
    this.conns.clear();
    this.finishClose?.();
  }
}
