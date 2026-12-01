import type http from "node:http";
import { performance } from "node:perf_hooks";
import type { MetadataConfig } from "../config/index.js";
import type { HlsStore, StoreChange, StoreObserver } from "../hls/store.js";
import type { RecordingMessage } from "../recording/recorder.js";
import type { Logger } from "../log/index.js";
import { matchesFilter, parseSubscribeBody, type SubscribeFilter } from "./filter.js";
import type { SubscriptionMetrics } from "../metrics/engine.js";
import { changeMessage, closedMessage, helloMessage, snapshotEndMessage, streamMessage, type Message } from "./messages.js";

/*
 * Metadata hub (design P3 §4, §5, §6.2 step 4a): one long-lived NDJSON response per subscription. The caller (the
 * control listener) has already checked the credential, the method and the Content-Length.
 */

/** Request body limit of the subscribe route (design §4.1). */
export const MAX_SUBSCRIBE_BODY_BYTES = 64 * 1024;
/** Backlog threshold of coalescing (design §5.2). */
export const DEFAULT_BACKLOG_THRESHOLD_BYTES = 1048576;
const MIN_BACKLOG_THRESHOLD_BYTES = 65536;
const WATCHDOG_INTERVAL_MS = 1000;

export interface MetadataHubOptions {
  nodeId: string;
  bootId: string;
  metadata: Pick<MetadataConfig, "batchMaxMessages" | "batchMaxWaitMs" | "noProgressTimeoutMs" | "heartbeatIntervalMs">;
  store: Pick<HlsStore, "snapshot" | "visibleConnectionIds">;
  logger: Logger;
  /** Override of the backlog threshold, for tests (>= 65536). */
  backlogThresholdBytes?: number;
}

/** Read-only view of one subscription's internal state (tests, diagnostics). */
export interface SubscriptionStats {
  filter: "streamIds" | "shard";
  queued: number;
  known: number;
  dirty: number;
  pendingClosed: number;
  coalescing: boolean;
  writableLength: number;
  writableNeedDrain: boolean;
}

/** Design P5 §4.3: its own line, no `ver`, never batched. */
const HEARTBEAT: Message = { type: "heartbeat" };

class BodyTooLarge extends Error {}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    req.on("data", (c: Buffer) => {
      if (settled) return;
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        done(() => reject(new BodyTooLarge()));
        req.removeAllListeners("data");
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => done(() => resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", (e) => done(() => reject(e)));
    req.on("close", () => done(() => reject(new Error("request closed"))));
  });
}

function sendError(res: http.ServerResponse, status: number, code: string, extra: http.OutgoingHttpHeaders = {}): void {
  const buf = Buffer.from(JSON.stringify({ error: code }));
  res.writeHead(status, { "Cache-Control": "no-store", ...extra, "Content-Type": "application/json", "Content-Length": buf.length });
  res.end(buf);
}

interface Known {
  closedSent: boolean;
  /** `removed` arrived before the closed message was sent. */
  removed: boolean;
  /** The `ver` of the last `stream` message sent: changes up to it are contained in it and are not sent again. */
  sentVer: number;
}

interface HubCtx {
  nodeId: string;
  bootId: string;
  n: number;
  t: number;
  noProgressMs: number;
  heartbeatMs: number;
  threshold: number;
  store: MetadataHubOptions["store"];
  logger: Logger;
}

class Subscription {
  private readonly known = new Map<string, Known>();
  private queue: Message[] = [];
  private batchTimer: NodeJS.Timeout | undefined;
  private microtaskPending = false;
  private coalescing = false;
  private ending = false;
  private dead = false;
  private readonly dirty = new Set<string>();
  private readonly pendingClosed = new Map<string, number>();
  /** `performance.now()` when the queue went from empty to non-empty (metrics). */
  private queueHeadAt = 0;
  /** `performance.now()` of the first dirty/pendingClosed insertion while coalescing; cleared when coalescing ends (metrics). */
  private dirtySince: number | undefined;
  private watchdog: NodeJS.Timeout | undefined;
  /** Design P5 D7: one idle timer per subscription; refreshed by every line written. */
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private lastLength = 0;
  private lastProgressAt = 0;
  private drained = false;
  private readonly startedAt = Date.now();
  private reason = "client";
  private readonly settle: () => void;
  /** Resolves when the response emitted `finish` or `close` (or was destroyed). */
  readonly done: Promise<void>;

  constructor(
    private readonly ctx: HubCtx,
    private readonly res: http.ServerResponse,
    readonly id: string,
    private readonly remote: string,
    readonly filter: SubscribeFilter,
    private readonly onGone: (s: Subscription) => void,
  ) {
    let settle!: () => void;
    this.done = new Promise<void>((r) => (settle = r));
    this.settle = settle;
    res.on("close", () => this.cleanup());
    res.on("finish", () => this.cleanup());
    res.on("error", () => undefined); // the close event follows
    res.on("drain", () => {
      this.drained = true;
      if (this.coalescing && !this.dead) this.resume();
    });
  }

  /** Sends the snapshot; called by the hub after the subscription was registered, so a synchronous close cannot leak it. */
  start(): void {
    this.sendSnapshot();
    if (this.dead) return;
    this.ctx.logger.info("metadata subscription opened", { subscription: this.id, ...this.filterFields(), remoteAddress: this.remote, known: this.known.size });
  }

  /** Live state for the metrics scrape (P4 design §3). */
  metrics(now: number): SubscriptionMetrics {
    let age = 0;
    if (this.coalescing) {
      if (this.dirtySince !== undefined && this.dirty.size + this.pendingClosed.size > 0) age = now - this.dirtySince;
    } else if (this.queue.length > 0) {
      age = now - this.queueHeadAt;
    }
    return {
      id: this.id,
      backlogBytes: this.res.writableLength,
      queuedMessages: this.queue.length + this.dirty.size + this.pendingClosed.size,
      coalescing: this.coalescing,
      pendingAgeSeconds: Math.max(0, age) / 1000,
    };
  }

  private filterFields(): Record<string, unknown> {
    return this.filter.kind === "streamIds" ? { filter: "streamIds", streamIds: this.filter.ids.size } : { filter: "shard", k: this.filter.k, n: this.filter.n };
  }

  stats(): SubscriptionStats {
    return {
      filter: this.filter.kind,
      queued: this.queue.length,
      known: this.known.size,
      dirty: this.dirty.size,
      pendingClosed: this.pendingClosed.size,
      coalescing: this.coalescing,
      writableLength: this.res.writableLength,
      writableNeedDrain: this.res.writableNeedDrain,
    };
  }

  // ------------------------------------------------------------ writing

  private writable(): boolean {
    return !this.dead && !this.res.destroyed && !this.res.writableEnded;
  }

  private writeLine(msgs: Message[]): void {
    if (msgs.length === 0 || !this.writable()) return;
    this.res.write(JSON.stringify(msgs) + "\n");
    this.armHeartbeat();
  }

  /** (Re)starts the heartbeat timer: the gap between two lines is at most the interval (design P5 D7). */
  private armHeartbeat(): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    if (this.dead || this.ending || this.coalescing) return;
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = undefined;
      if (this.dead || this.ending || this.coalescing) return;
      this.writeLine([HEARTBEAT]); // arms the next one
      this.checkBacklog();
    }, this.ctx.heartbeatMs);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  private backlog(): boolean {
    return this.res.writableNeedDrain && this.res.writableLength > this.ctx.threshold;
  }

  /** Writes messages in lines of at most N. */
  private writeChunked(msgs: Message[]): void {
    for (let i = 0; i < msgs.length; i += this.ctx.n) this.writeLine(msgs.slice(i, i + this.ctx.n));
  }

  /** §4.2: hello, matching streams (+ closed), snapshot_end, written at once. */
  private sendSnapshot(): void {
    const msgs: Message[] = [helloMessage(this.ctx.nodeId, this.ctx.bootId, this.ctx.heartbeatMs)];
    for (const id of this.ctx.store.visibleConnectionIds()) {
      const snap = this.ctx.store.snapshot(id);
      if (!snap || !matchesFilter(this.filter, snap.streamId)) continue;
      msgs.push(streamMessage(id, snap));
      this.known.set(id, { closedSent: false, removed: false, sentVer: snap.ver });
      if (snap.ended) {
        msgs.push(closedMessage(id, snap.ver));
        this.known.get(id)!.closedSent = true;
      }
    }
    msgs.push(snapshotEndMessage());
    this.writeChunked(msgs);
    this.checkBacklog();
  }

  // ------------------------------------------------------------ incrementals (§5.1)

  private push(msg: Message): void {
    this.queue.push(msg);
    if (this.queue.length === 1) {
      this.queueHeadAt = performance.now();
      this.batchTimer = setTimeout(() => {
        this.batchTimer = undefined;
        this.flush();
      }, this.ctx.t);
    }
    if (!this.microtaskPending) {
      this.microtaskPending = true;
      // End of the current store operation: a part and the hint after it are queued by then.
      queueMicrotask(() => {
        this.microtaskPending = false;
        if (this.queue.length >= this.ctx.n) this.flush();
      });
    }
  }

  private flush(): void {
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    if (this.queue.length === 0) return;
    const msgs = this.queue;
    this.queue = [];
    this.writeLine(msgs);
    if (!this.ending) this.checkBacklog();
  }

  change(connectionId: string, streamId: string, ver: number, change: StoreChange, msg: () => Message): void {
    if (this.dead || this.ending || !matchesFilter(this.filter, streamId)) return;
    if (this.coalescing) {
      this.dirtySince ??= performance.now();
      this.dirty.add(connectionId);
      if (change.type === "ended") this.pendingClosed.set(connectionId, ver);
      return;
    }
    const k = this.known.get(connectionId);
    if (!k) {
      // P9 D14, every change type: an unknown connection gets its `stream` first, which already contains the change.
      // Not visible yet (changes before the primary's first segment): nothing to send, `stream` follows later.
      const snap = this.ctx.store.snapshot(connectionId);
      if (!snap) return;
      this.push(streamMessage(connectionId, snap));
      const entry: Known = { closedSent: false, removed: false, sentVer: snap.ver };
      this.known.set(connectionId, entry);
      if (change.type === "ended") {
        this.push(closedMessage(connectionId, ver));
        entry.closedSent = true;
      }
      return;
    }
    // One store operation reports several changes after applying all of them (`rendition_added`, `init`,
    // `segment_start`): when the `stream` message above was taken in the middle, the rest is already contained in it.
    // `closed` is always sent.
    if (change.type !== "ended" && ver <= k.sentVer) return;
    this.push(msg());
    if (change.type === "ended") k.closedSent = true;
  }

  /** P10 D10: a recording message is timely only: queued as is, dropped while coalescing, never part of a snapshot. */
  recording(streamId: string, msg: Message): void {
    if (this.dead || this.ending || this.coalescing || !matchesFilter(this.filter, streamId)) return;
    this.push(msg);
  }

  removed(connectionId: string): void {
    if (this.dead || this.ending) return;
    this.dirty.delete(connectionId); // the state is gone
    const k = this.known.get(connectionId);
    if (!k) {
      this.pendingClosed.delete(connectionId); // never known: nothing to close
      return;
    }
    if (k.closedSent) this.known.delete(connectionId);
    else k.removed = true;
  }

  // ------------------------------------------------------------ coalescing (§5.2, §5.3)

  private checkBacklog(): void {
    if (this.coalescing || !this.writable() || !this.backlog()) return;
    this.coalescing = true;
    this.clearHeartbeat();
    this.lastLength = this.res.writableLength;
    this.lastProgressAt = Date.now();
    this.drained = false;
    this.watchdog = setInterval(() => this.watch(), WATCHDOG_INTERVAL_MS);
  }

  private leaveCoalescing(): void {
    this.coalescing = false;
    this.dirtySince = undefined;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = undefined;
    this.armHeartbeat();
  }

  /** §5.3: a decrease of writableLength (or a drain event) is progress. */
  private watch(): void {
    if (this.dead) return;
    const now = Date.now();
    const len = this.res.writableLength;
    if (len < this.lastLength || this.drained) this.lastProgressAt = now;
    this.lastLength = len;
    this.drained = false;
    if (now - this.lastProgressAt >= this.ctx.noProgressMs) {
      this.ctx.logger.warn("metadata subscription stalled", { subscription: this.id, ...this.filterFields(), noProgressMs: now - this.lastProgressAt, writableLength: len });
      this.destroy("stalled");
    }
  }

  private resume(): void {
    if (!this.writable()) return;
    while (this.dirty.size > 0) {
      const msgs: Message[] = [];
      for (const id of this.dirty) {
        this.dirty.delete(id);
        const snap = this.ctx.store.snapshot(id);
        if (!snap) continue;
        msgs.push(streamMessage(id, snap));
        const known = this.known.get(id);
        if (known) known.sentVer = snap.ver;
        else this.known.set(id, { closedSent: false, removed: false, sentVer: snap.ver });
        if (msgs.length >= this.ctx.n) break;
      }
      this.writeLine(msgs);
      if (this.backlog()) return; // wait for the next drain
    }
    const closed: Message[] = [];
    for (const [id, ver] of this.pendingClosed) {
      const k = this.known.get(id);
      if (k && !k.closedSent) {
        closed.push(closedMessage(id, ver));
        k.closedSent = true;
      }
      if (k?.removed) this.known.delete(id);
    }
    this.pendingClosed.clear();
    // Known connections that were removed after their closed message was sent are already deleted by removed().
    this.leaveCoalescing();
    this.writeChunked(closed);
    if (this.ending) this.endResponse();
    else this.checkBacklog();
  }

  // ------------------------------------------------------------ end

  /** Hub close (§6.2 4a): send what is pending, then end the response. */
  finish(): void {
    if (this.dead || this.ending) return;
    this.ending = true;
    this.reason = "shutdown";
    this.clearHeartbeat();
    if (this.coalescing) {
      if (this.writable() && !this.backlog()) this.resume();
      return; // otherwise resume() runs on drain and ends the response
    }
    this.flush();
    this.endResponse();
  }

  private endResponse(): void {
    if (this.writable()) this.res.end();
  }

  destroy(reason: string): void {
    if (this.dead) return;
    this.reason = reason;
    this.res.destroy();
    this.cleanup();
  }

  private cleanup(): void {
    if (this.dead) return;
    this.dead = true;
    if (this.batchTimer) clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = undefined;
    this.clearHeartbeat();
    this.queue = [];
    this.dirty.clear();
    this.pendingClosed.clear();
    this.onGone(this);
    this.ctx.logger.info("metadata subscription closed", { subscription: this.id, ...this.filterFields(), reason: this.reason, known: this.known.size, durationMs: Date.now() - this.startedAt });
    this.known.clear();
    this.settle();
  }
}

export class MetadataHub implements StoreObserver {
  private readonly subs = new Set<Subscription>();
  private closing = false;
  private nextId = 0;
  private readonly ctx: HubCtx;

  constructor(opts: MetadataHubOptions) {
    const threshold = opts.backlogThresholdBytes ?? DEFAULT_BACKLOG_THRESHOLD_BYTES;
    if (!Number.isFinite(threshold) || threshold < MIN_BACKLOG_THRESHOLD_BYTES) {
      throw new RangeError(`backlogThresholdBytes must be >= ${MIN_BACKLOG_THRESHOLD_BYTES}`);
    }
    this.ctx = {
      nodeId: opts.nodeId,
      bootId: opts.bootId,
      n: opts.metadata.batchMaxMessages,
      t: opts.metadata.batchMaxWaitMs,
      noProgressMs: opts.metadata.noProgressTimeoutMs,
      heartbeatMs: opts.metadata.heartbeatIntervalMs,
      threshold,
      store: opts.store,
      logger: opts.logger,
    };
  }

  get subscriptionCount(): number {
    return this.subs.size;
  }

  /** Read-only internal state of every subscription. */
  stats(): SubscriptionStats[] {
    return [...this.subs].map((s) => s.stats());
  }

  /** Live state of every subscription, for the metrics scrape (series disappear with the subscription). */
  subscriptionMetrics(): SubscriptionMetrics[] {
    const now = performance.now();
    return [...this.subs].map((s) => s.metrics(now));
  }

  // ------------------------------------------------------------ StoreObserver

  change(connectionId: string, streamId: string, ver: number, change: StoreChange): void {
    if (this.closing || this.subs.size === 0) return;
    let built: Message | undefined;
    const msg = (): Message => (built ??= changeMessage(connectionId, ver, change));
    for (const s of [...this.subs]) s.change(connectionId, streamId, ver, change, msg);
  }

  /** P10 D10: forwards a recorder notification; no `ver`, works for connections the subscriptions do not know. */
  recording(_connectionId: string, streamId: string, message: RecordingMessage): void {
    if (this.closing || this.subs.size === 0) return;
    const msg: Message = { ...message };
    for (const s of [...this.subs]) s.recording(streamId, msg);
  }

  removed(connectionId: string, _streamId: string): void {
    if (this.closing) return;
    for (const s of [...this.subs]) s.removed(connectionId);
  }

  // ------------------------------------------------------------ requests

  async handleSubscribe(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.closing) return sendError(res, 503, "shutting_down");
    let text: string;
    try {
      text = await readBody(req, MAX_SUBSCRIBE_BODY_BYTES);
    } catch (e) {
      if (e instanceof BodyTooLarge) return sendError(res, 413, "payload_too_large", { Connection: "close" });
      return; // the client went away
    }
    const filter = parseSubscribeBody(text);
    if (!filter) return sendError(res, 400, "invalid_body");
    if (this.closing) return sendError(res, 503, "shutting_down");
    if (res.destroyed) return;
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
    const sub = new Subscription(this.ctx, res, `s${++this.nextId}`, req.socket?.remoteAddress ?? "", filter, (s) => this.subs.delete(s));
    this.subs.add(sub);
    sub.start();
  }

  /**
   * Design §6.2 4a: enters closing at once, lets every subscription send what is pending and end, and resolves when
   * every response finished or closed; at the deadline the remaining responses are destroyed.
   */
  async close(timeoutMs: number): Promise<void> {
    this.closing = true;
    const subs = [...this.subs];
    for (const s of subs) s.finish();
    if (subs.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"deadline">((r) => {
      timer = setTimeout(() => r("deadline"), timeoutMs);
    });
    const outcome = await Promise.race([Promise.all(subs.map((s) => s.done)).then(() => "done" as const), deadline]);
    clearTimeout(timer);
    if (outcome === "deadline") {
      const remaining = subs.filter((s) => this.subs.has(s));
      this.ctx.logger.warn("metadata flush deadline reached", { subscriptions: remaining.length });
      for (const s of remaining) s.destroy("deadline");
    }
  }
}
