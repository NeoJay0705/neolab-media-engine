import type { EventsConfig } from "../config/index.js";
import type { Logger } from "../log/index.js";
import type { CloseReason } from "../rtmp/sink.js";
import type { Snapshot } from "../rtmp/lifecycle.js";

/** Wire format of lifecycle events (design §4.1). */
export interface EventCommon {
  nodeId: string;
  bootId: string;
  /** 1, 2, 3 … per instance; assigned at emit time. */
  seq: number;
  /** Epoch ms at emit time. */
  ts: number;
}
export interface NodeUpEvent extends EventCommon {
  type: "node_up";
  endpoints: { media: string; control: string; metadata: string };
}
export interface StreamEvent extends EventCommon {
  type: "ready" | "stalled" | "recovered";
  connectionId: string;
  streamId: string;
}
export interface ClosedEvent extends EventCommon {
  type: "closed";
  connectionId: string;
  /** null only when the connection closed before admission succeeded. */
  streamId: string | null;
  reason: CloseReason;
}
export type LifecycleEvent = NodeUpEvent | StreamEvent | ClosedEvent;

export interface EventSenderOptions {
  nodeId: string;
  bootId: string;
  /** hook.secret (design D3), read on every delivery attempt (P7 design D4). Sent only as the bearer credential; never logged. */
  secret: () => string;
  logger: Logger;
  /** First retry delay. Default 500. */
  initialBackoffMs?: number;
  /** Backoff ceiling. Default 10000. */
  maxBackoffMs?: number;
  /** Cap on the retry delay while flushing. Default 500. */
  flushBackoffMs?: number;
  /** Called from emit() with the number of events dropped by a buffer overflow. */
  onDropped?: (n: number) => void;
  /** Called once per failed delivery attempt. */
  onDeliveryFailed?: () => void;
}

const BATCH_MAX = 100;

/**
 * Sequencer + bounded buffer + single-flight sender (design §4.2).
 * Emit methods never throw. Nothing is sent before start(); after flush() resolves nothing is sent at all.
 */
export class EventSender {
  private readonly cfg: EventsConfig;
  private readonly o: Required<Omit<EventSenderOptions, "onDropped" | "onDeliveryFailed">> & Pick<EventSenderOptions, "onDropped" | "onDeliveryFailed">;
  private seq = 0;
  /** Events waiting behind the in-flight batch (oldest first). */
  private buffer: LifecycleEvent[] = [];
  /** The batch being delivered; kept unchanged across retries. */
  private inflight: LifecycleEvent[] | null = null;
  private dropped = 0;
  private started = false;
  private stopped = false;
  private flushing = false;
  private flushPromise: Promise<void> | null = null;
  private finishFlush: (() => void) | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private abort: AbortController | null = null;
  private wake: (() => void) | null = null;
  /** True while the loop waits for work (as opposed to sleeping a backoff). */
  private idle = false;

  constructor(cfg: EventsConfig, opts: EventSenderOptions) {
    this.cfg = cfg;
    this.o = {
      initialBackoffMs: 500,
      maxBackoffMs: 10_000,
      flushBackoffMs: 500,
      ...opts,
    };
  }

  nodeUp(endpoints: { media: string; control: string; metadata: string }): void {
    this.emit({ type: "node_up", endpoints: { media: endpoints.media, control: endpoints.control, metadata: endpoints.metadata } });
  }
  ready(s: Snapshot): void {
    this.stream("ready", s);
  }
  stalled(s: Snapshot): void {
    this.stream("stalled", s);
  }
  recovered(s: Snapshot): void {
    this.stream("recovered", s);
  }
  closed(s: Snapshot, reason: CloseReason): void {
    this.emit({ type: "closed", connectionId: s.connectionId, streamId: s.streamId, reason });
  }

  /** Starts delivery of everything queued so far and of later events. Idempotent. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.run().catch((e: unknown) => {
      this.o.logger.error("events_sender_crashed", { error: errName(e) });
    });
  }

  /**
   * Best-effort delivery of what is queued, bounded by timeoutMs; then the sender stops for good.
   * Never rejects. If the sender was never started nothing is sent and it resolves at once.
   */
  flush(timeoutMs: number): Promise<void> {
    if (this.flushPromise !== null) return this.flushPromise;
    this.flushPromise = new Promise<void>((resolve) => {
      this.finishFlush = () => {
        if (this.flushTimer !== null) clearTimeout(this.flushTimer);
        this.flushTimer = null;
        this.stopped = true;
        this.abort?.abort();
        this.wake?.();
        resolve();
      };
    });
    if (!this.started || (this.buffer.length === 0 && this.inflight === null)) {
      this.finishFlush?.();
    } else {
      this.flushing = true;
      this.flushTimer = setTimeout(() => this.finishFlush?.(), Math.max(0, timeoutMs));
      this.wake?.(); // cut a sleeping backoff short
    }
    return this.flushPromise;
  }

  private stream(type: StreamEvent["type"], s: Snapshot): void {
    if (s.streamId === null) {
      this.o.logger.error("events_invalid_snapshot", { type, connectionId: s.connectionId });
      return;
    }
    this.emit({ type, connectionId: s.connectionId, streamId: s.streamId });
  }

  private emit(body: Omit<NodeUpEvent, keyof EventCommon> | Omit<StreamEvent, keyof EventCommon> | Omit<ClosedEvent, keyof EventCommon>): void {
    try {
      if (this.stopped) return;
      const ev = { nodeId: this.o.nodeId, bootId: this.o.bootId, seq: ++this.seq, ts: Date.now(), ...body } as LifecycleEvent;
      this.buffer.push(ev);
      let dropped = 0;
      while (this.buffer.length > this.cfg.bufferSize) {
        this.buffer.shift();
        this.dropped++;
        dropped++;
      }
      if (dropped > 0) this.callback(() => this.o.onDropped?.(dropped));
      if (this.idle) this.wake?.(); // a backoff sleep is not cut short by new events
    } catch (e) {
      this.o.logger.error("events_emit_failed", { error: errName(e) });
    }
  }

  private async run(): Promise<void> {
    let backoff = this.o.initialBackoffMs;
    while (!this.stopped) {
      if (this.inflight === null) {
        if (this.buffer.length === 0) {
          if (this.flushing) this.finishFlush?.();
          else await this.sleep(null);
          continue;
        }
        this.inflight = this.buffer.splice(0, BATCH_MAX);
      }
      if (this.dropped > 0) {
        this.o.logger.warn("events_dropped", { dropped: this.dropped, bufferSize: this.cfg.bufferSize });
        this.dropped = 0;
      }
      const batch = this.inflight;
      const failure = await this.attempt(batch);
      if (this.stopped) return;
      if (failure === null) {
        this.inflight = null;
        backoff = this.o.initialBackoffMs;
        continue;
      }
      this.callback(() => this.o.onDeliveryFailed?.());
      const delay = this.flushing ? Math.min(backoff, this.o.flushBackoffMs) : backoff;
      this.o.logger.warn("events_delivery_failed", {
        reason: failure,
        events: batch.length,
        firstSeq: batch[0]?.seq,
        retryInMs: delay,
      });
      backoff = Math.min(backoff * 2, this.o.maxBackoffMs);
      await this.sleep(delay);
      // flush() cut the sleep short: retry at once (a flush-time retry never waits longer than flushBackoffMs anyway)
    }
  }

  /** Metric callbacks must never break the sender. */
  private callback(f: () => void): void {
    try {
      f();
    } catch (e) {
      this.o.logger.error("events_callback_failed", { error: errName(e) });
    }
  }

  /** Returns null on a 2xx acknowledgement, otherwise a short failure reason. */
  private async attempt(batch: LifecycleEvent[]): Promise<string | null> {
    const ctl = new AbortController();
    this.abort = ctl;
    const sig = AbortSignal.any([ctl.signal, AbortSignal.timeout(this.cfg.timeoutMs)]);
    try {
      const res = await fetch(this.cfg.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.o.secret()}` },
        body: JSON.stringify({ events: batch }),
        redirect: "manual", // never forward the bearer secret to a redirect target
        signal: sig,
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.status >= 200 && res.status < 300) return null;
      return `status_${res.status}`;
    } catch (e) {
      return errName(e) === "TimeoutError" ? "timeout" : "unreachable";
    } finally {
      if (this.abort === ctl) this.abort = null;
    }
  }

  /** Sleeps for ms (null: until woken). Woken early by emit() or flush(). */
  private sleep(ms: number | null): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const done = (): void => {
        if (timer !== null) clearTimeout(timer);
        this.wake = null;
        this.idle = false;
        resolve();
      };
      if (ms !== null) timer = setTimeout(done, ms);
      this.idle = ms === null;
      this.wake = done;
    });
  }
}

const errName = (e: unknown): string => (typeof e === "object" && e !== null && typeof (e as { name?: unknown }).name === "string" ? (e as { name: string }).name : "Error");
