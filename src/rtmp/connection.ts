import type net from "node:net";
import type { Config } from "../config/index.js";
import { callHook, type HookResult } from "../admission/hook.js";
import { newConnectionId } from "../identity/index.js";
import type { Logger } from "../log/index.js";
import { Amf0Error, decodeAll, encode, type Amf0Value } from "./amf0.js";
import {
  ChunkParser,
  ChunkWriter,
  MSG_ACK,
  MSG_AGGREGATE,
  MSG_AUDIO,
  MSG_COMMAND_AMF0,
  MSG_COMMAND_AMF3,
  MSG_DATA_AMF0,
  MSG_DATA_AMF3,
  MSG_SET_CHUNK_SIZE,
  MSG_SET_PEER_BANDWIDTH,
  MSG_USER_CONTROL,
  MSG_VIDEO,
  MSG_WINDOW_ACK_SIZE,
  type RtmpMessage,
} from "./chunk.js";
import { ProtocolError } from "./errors.js";
import { ServerHandshake } from "./handshake.js";
import type { TranscodeCapacity, TranscodeLease } from "../transcode/capacity.js";
import type { LifecycleObserver, Snapshot } from "./lifecycle.js";
import type { CloseReason, MediaSink, SinkFactory } from "./sink.js";

const OWN_WINDOW_ACK_SIZE = 5_000_000;
const OWN_PEER_BANDWIDTH = 5_000_000;
const OWN_CHUNK_SIZE = 4096;
const FLUSH_GRACE_MS = 2000;
const MESSAGE_STREAM_ID = 1;
/** Max bytes queued in the socket's write buffer before the peer is considered too slow. */
const MAX_WRITE_BACKLOG = 256 * 1024;

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const CSID_CONTROL = 2;
const CSID_COMMAND = 3;
const CSID_STREAM = 5;

const UC_STREAM_BEGIN = 0;
const UC_PING_REQUEST = 6;
const UC_PING_RESPONSE = 7;

/** Outcome of an admission as applied (P5 design §6, first row). */
export type AdmissionResult = "allowed" | "denied" | "hook_error" | "hook_timeout" | "capacity" | "draining" | "transcode_capacity";

const ADMISSION_RESULT: Readonly<Record<string, AdmissionResult>> = {
  hook_denied: "denied",
  hook_unreachable: "hook_error",
  hook_status: "hook_error",
  hook_invalid: "hook_error",
  hook_timeout: "hook_timeout",
};

export interface ConnectionDeps {
  config: Config;
  nodeId: string;
  bootId: string;
  logger: Logger;
  sinkFactory: SinkFactory;
  /** Called once the underlying socket has actually closed. */
  onClosed: (conn: RtmpConnection) => void;
  observer: LifecycleObserver;
  /** Source address: the PROXY header address or the TCP peer address. */
  remoteAddress: string;
  /** True while new publishes must be rejected before any hook call. */
  isDraining: () => boolean;
  /** True when the stream count is at the maximum (a publish must be rejected before the hook). */
  isFull: () => boolean;
  /** Current `hook.secret`, read for every hook call. */
  hookSecret: () => string;
  /** Takes one admission hook slot; false when `hook.maxConcurrent` calls are in flight. */
  tryAcquireHook: () => boolean;
  /** Gives the slot back; the connection calls it exactly once per successful acquire. */
  releaseHook: () => void;
  /** Called when an admission outcome is applied; `seconds` is the hook call duration (absent for pre-hook rejections). */
  onAdmission?: (result: AdmissionResult, seconds?: number) => void;
  /**
   * P9 D20 T1: the node's transcoding capacity. Absent: nothing can be reserved, so a hook ladder with entries is rejected
   * (`transcode_capacity`) and an empty one passes without a lease.
   */
  transcodeCapacity?: TranscodeCapacity;
  /** Adds the connection to the registry (it has a connectionId and is not closed). */
  register: (conn: RtmpConnection, connectionId: string) => void;
  /** Called with the length of every socket `data` event. */
  onIngestBytes?: (n: number) => void;
  /** Removes it again; called synchronously inside the logical close, before the observer's `closed`. */
  unregister: (connectionId: string) => void;
}

export class RtmpConnection {
  private readonly cfg: Config;
  private readonly log: Logger;
  private readonly remoteAddress: string;
  /** Bitrate cap state (design §3.4): one counter per second of the window, `bucketSec` = second of the last write. */
  private buckets: number[] | undefined;
  private bucketSec = 0;
  private windowBytes = 0;
  private hookHeld = false;
  private logExtra: Record<string, unknown> = {};
  private readonly handshake = new ServerHandshake();
  private readonly parser: ChunkParser;
  private readonly writer = new ChunkWriter();
  private readonly hookAbort = new AbortController();

  private handshaken = false;
  private closed = false;
  private closeReason: CloseReason | undefined;

  private connectionId: string | undefined;
  private streamId: string | undefined;
  private app: string | undefined;
  private connected = false;
  private streamCreated = false;
  private publishReceived = false;
  private admitted = false;
  private isReady = false;
  private stalled = false;
  private startedAt = 0;
  private lastMediaAt: number | null = null;
  private registered = false;

  private sink: MediaSink | undefined;
  /** T1 reservation; released when the connection closes. */
  private lease: TranscodeLease | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private startupTimer: NodeJS.Timeout | undefined;
  private noMediaTimer: NodeJS.Timeout | undefined;
  private stallTimer: NodeJS.Timeout | undefined;
  private maxDurationTimer: NodeJS.Timeout | undefined;
  private flushTimer: NodeJS.Timeout | undefined;

  private receivedBytes = 0;
  private peerWindow = 0;
  private lastAckAt = 0;

  constructor(
    private readonly socket: net.Socket,
    private readonly deps: ConnectionDeps,
  ) {
    this.cfg = deps.config;
    this.log = deps.logger;
    this.remoteAddress = deps.remoteAddress;
    this.parser = new ChunkParser({
      maxMessageBytes: this.cfg.rtmp.maxMessageBytes,
      onMessage: (m) => this.onMessage(m),
    });

    socket.on("data", (d: Buffer) => this.ingest(d));
    socket.on("end", () => this.close("disconnected", "peer_closed"));
    socket.on("close", () => {
      this.close("disconnected", "socket_closed");
      if (this.flushTimer !== undefined) clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
      this.deps.onClosed(this);
    });
    socket.on("error", (e: NodeJS.ErrnoException) => this.close("disconnected", e.code ?? "socket_error"));
    this.idleTimer = setTimeout(() => this.close("timeout", "idle"), this.cfg.rtmp.idleTimeoutMs);
  }

  /** Bytes read from the socket (or delivered after a PROXY header): counted, rate-checked, then parsed. */
  ingest(d: Buffer): void {
    this.deps.onIngestBytes?.(d.length);
    if (this.admitted && !this.closed && this.cfg.rtmp.maxIngestBitrate > 0 && this.overBitrate(d.length)) {
      const w = this.cfg.rtmp.ingestBitrateWindowSec;
      this.logExtra = { ingestBitrateBps: Math.round((this.windowBytes * 8) / w) };
      this.close("limit_exceeded", "ingest_bitrate");
      return;
    }
    this.onData(d);
  }

  /** Adds `n` bytes to the current 1 s bucket; true when the last W buckets exceed the cap (design D3). */
  private overBitrate(n: number): boolean {
    const w = this.cfg.rtmp.ingestBitrateWindowSec;
    const sec = Math.floor(performance.now() / 1000);
    let b = this.buckets;
    if (b === undefined) {
      b = this.buckets = new Array<number>(w).fill(0);
      this.bucketSec = sec;
    } else if (sec > this.bucketSec) {
      const gap = sec - this.bucketSec;
      if (gap >= w) {
        b.fill(0);
        this.windowBytes = 0;
      } else {
        for (let i = 1; i <= gap; i++) {
          const idx = (this.bucketSec + i) % w;
          this.windowBytes -= b[idx]!;
          b[idx] = 0;
        }
      }
      this.bucketSec = sec;
    }
    b[sec % w]! += n;
    this.windowBytes += n;
    return this.windowBytes * 8 > this.cfg.rtmp.maxIngestBitrate * w;
  }

  /** Server shutdown: closes the connection and force-destroys the socket, also if it is still flushing. */
  shutdown(): void {
    this.close("shutdown", "shutdown");
    this.socket.destroy();
  }

  /** Control API termination, in any state (a pending hook call is aborted). */
  terminate(): void {
    this.close("terminated", "terminated");
  }

  /** Undefined until a connectionId was assigned. */
  snapshot(): Snapshot | undefined {
    if (this.connectionId === undefined) return undefined;
    return {
      connectionId: this.connectionId,
      streamId: this.streamId ?? null,
      state: !this.admitted ? "admitting" : this.isReady ? "ready" : "publishing",
      stalled: this.stalled,
      startedAt: this.startedAt,
      lastMediaAt: this.lastMediaAt,
    };
  }

  private notify(fn: (o: LifecycleObserver, s: Snapshot) => void): void {
    const s = this.snapshot();
    if (s === undefined) return;
    try {
      fn(this.deps.observer, s);
    } catch (e) {
      this.log.error("lifecycle observer failed", { connectionId: s.connectionId, error: errMessage(e) });
    }
  }

  private onStall(): void {
    if (this.closed || this.stalled) return;
    this.stalled = true;
    this.notify((o, s) => o.stalled(s));
  }

  // ------------------------------------------------------------ input

  private onData(data: Buffer): void {
    if (this.closed) return;
    try {
      this.receivedBytes += data.length;
      if (!this.handshaken) {
        const r = this.handshake.push(data);
        if (r.reply !== undefined) this.sendRaw(r.reply);
        if (!r.done) return;
        this.handshaken = true;
        this.parser.push(r.rest);
      } else {
        this.parser.push(data);
      }
      this.maybeAck();
    } catch (e) {
      this.fail(e);
    }
  }

  private fail(e: unknown): void {
    if (e instanceof ProtocolError) {
      this.close("protocol_error", e.message);
    } else {
      this.close("protocol_error", "internal_error");
      this.log.error("internal error", { connectionId: this.connectionId, error: errMessage(e) });
    }
  }

  private onMessage(msg: RtmpMessage): void {
    if (this.closed) return;
    try {
      this.dispatch(msg);
    } catch (e) {
      this.fail(e);
    }
  }

  private dispatch(msg: RtmpMessage): void {
    const p = msg.payload;
    switch (msg.type) {
      case MSG_ACK:
        return;
      case MSG_USER_CONTROL: {
        if (p.length < 2) throw new ProtocolError("malformed User Control message");
        if (p.readUInt16BE(0) === UC_PING_REQUEST) {
          if (p.length < 6) throw new ProtocolError("malformed PingRequest");
          const resp = Buffer.alloc(6);
          resp.writeUInt16BE(UC_PING_RESPONSE, 0);
          p.copy(resp, 2, 2, 6);
          this.sendControl(MSG_USER_CONTROL, resp);
        }
        return;
      }
      case MSG_WINDOW_ACK_SIZE:
        if (p.length < 4) throw new ProtocolError("malformed Window Acknowledgement Size");
        this.peerWindow = p.readUInt32BE(0);
        this.maybeAck();
        return;
      case MSG_SET_PEER_BANDWIDTH:
        if (p.length < 5) throw new ProtocolError("malformed Set Peer Bandwidth");
        return;
      case MSG_COMMAND_AMF0:
        this.onCommand(msg);
        return;
      case MSG_COMMAND_AMF3:
        // D16: format byte 0 = the rest is an AMF0 command; full AMF3 values stay unsupported (R3.3).
        if (p.length === 0 || p[0] !== 0) throw new ProtocolError("unsupported AMF3 command encoding");
        this.onCommand({ ...msg, payload: p.subarray(1) });
        return;
      case MSG_AGGREGATE:
        this.onAggregate(msg);
        return;
      case MSG_DATA_AMF0:
      case MSG_DATA_AMF3:
        return; // @setDataFrame onMetaData etc.: ignored
      case MSG_AUDIO:
      case MSG_VIDEO: {
        const sink = this.sink;
        if (!this.admitted || sink === undefined) throw new ProtocolError("media before admission");
        this.noMediaTimer?.refresh();
        this.lastMediaAt = Date.now();
        if (msg.type === MSG_AUDIO) sink.onAudio(msg.timestamp, p);
        else sink.onVideo(msg.timestamp, p);
        // Only after the sink accepted the message and the connection is still open (design §3.3).
        if (!this.closed && this.stallTimer !== undefined) {
          this.stallTimer.refresh();
          if (this.stalled) {
            this.stalled = false;
            this.notify((o, s) => o.recovered(s));
          }
        }
        return;
      }
      default:
        this.log.debug("message ignored", { connectionId: this.connectionId, type: msg.type });
    }
  }

  /** D15: unpacks the FLV tags of an aggregate message and dispatches each as a message of the aggregate's stream. */
  private onAggregate(msg: RtmpMessage): void {
    const p = msg.payload;
    let pos = 0;
    let firstTs: number | undefined;
    while (pos < p.length) {
      if (this.closed) return;
      if (p.length - pos < 11) throw new ProtocolError("truncated aggregate tag header");
      const type = p[pos]!;
      const size = (p[pos + 1]! << 16) | (p[pos + 2]! << 8) | p[pos + 3]!;
      const subTs = (((p[pos + 7]! << 24) | (p[pos + 4]! << 16) | (p[pos + 5]! << 8) | p[pos + 6]!) >>> 0);
      if (p.length - pos - 11 < size + 4) throw new ProtocolError("truncated aggregate tag");
      if (type !== MSG_AUDIO && type !== MSG_VIDEO && type !== MSG_DATA_AMF0 && type !== MSG_DATA_AMF3) {
        throw new ProtocolError(`unsupported aggregate sub-message type ${type}`);
      }
      firstTs ??= subTs;
      const payload = Buffer.from(p.subarray(pos + 11, pos + 11 + size));
      pos += 11 + size + 4; // header, data, previous tag size
      this.dispatch({ csid: msg.csid, timestamp: (msg.timestamp + subTs - firstTs) >>> 0, type, streamId: msg.streamId, payload });
    }
  }

  private maybeAck(): void {
    if (this.closed || this.peerWindow === 0) return;
    if (this.receivedBytes - this.lastAckAt >= this.peerWindow) {
      this.lastAckAt = this.receivedBytes;
      const b = Buffer.alloc(4);
      b.writeUInt32BE(this.receivedBytes >>> 0);
      this.sendControl(MSG_ACK, b);
    }
  }

  // ------------------------------------------------------------ commands

  private onCommand(msg: RtmpMessage): void {
    let vals: Amf0Value[];
    try {
      vals = decodeAll(msg.payload);
    } catch (e) {
      if (e instanceof Amf0Error) throw new ProtocolError(`malformed AMF0 command: ${e.message}`);
      throw e;
    }
    const name = vals[0];
    const txn = vals[1];
    if (typeof name !== "string" || typeof txn !== "number") throw new ProtocolError("malformed command");

    if (name === "connect") {
      if (this.connected) throw new ProtocolError("duplicate connect");
      this.log.debug("rtmp command", { command: name });
      const obj = vals[2];
      const app = typeof obj === "object" && obj !== null && !Array.isArray(obj) && "app" in obj ? (obj as Record<string, unknown>).app : undefined;
      if (typeof app !== "string") throw new ProtocolError("connect without app");
      this.app = app;
      this.connected = true;
      this.onConnect(txn);
      return;
    }
    if (!this.connected) throw new ProtocolError("command before connect");

    switch (name) {
      case "releaseStream":
      case "FCPublish":
        this.log.debug("rtmp command", { command: name });
        if (txn > 0) this.sendCommand(CSID_COMMAND, 0, "_result", txn, null, undefined);
        return;
      case "createStream":
        this.log.debug("rtmp command", { command: name });
        if (this.streamCreated) throw new ProtocolError("duplicate createStream");
        this.streamCreated = true;
        this.sendCommand(CSID_COMMAND, 0, "_result", txn, null, MESSAGE_STREAM_ID);
        return;
      case "publish": {
        this.log.debug("rtmp command", { command: name });
        if (!this.streamCreated) throw new ProtocolError("publish before createStream");
        if (this.publishReceived) throw new ProtocolError("duplicate publish");
        const key = vals[3];
        if (typeof key !== "string" || key === "") throw new ProtocolError("publish without name");
        this.publishReceived = true;
        this.startAdmission(key);
        return;
      }
      case "FCUnpublish":
      case "deleteStream":
        this.log.debug("rtmp command", { command: name });
        if (this.publishReceived) this.close("unpublished");
        return;
      default:
        this.log.debug("unknown command ignored", { connectionId: this.connectionId, command: name.slice(0, 64) });
    }
  }

  private onConnect(txn: number): void {
    const u32 = (n: number): Buffer => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(n);
      return b;
    };
    this.sendControl(MSG_WINDOW_ACK_SIZE, u32(OWN_WINDOW_ACK_SIZE));
    this.sendControl(MSG_SET_PEER_BANDWIDTH, Buffer.concat([u32(OWN_PEER_BANDWIDTH), Buffer.from([2])])); // 2 = dynamic
    this.sendControl(MSG_SET_CHUNK_SIZE, u32(OWN_CHUNK_SIZE));
    this.writer.chunkSize = OWN_CHUNK_SIZE;
    this.sendCommand(
      CSID_COMMAND,
      0,
      "_result",
      txn,
      {
        fmsVer: "FMS/3,0,1,123",
        capabilities: 31,
        // E-RTMP (R3.20, design P9 D6): ModEx (4) and Multitrack (2) are parsed; every FourCC listed can be forwarded
        // (4 = CanForward). Opus, fLaC and ac-3 are decoded (1 = CanDecode) for the AAC transcoding (R3.18) when an encoder
        // is configured. The client's fourCcList / *FourCcInfoMap / capsEx on connect are accepted and ignored.
        capsEx: 6,
        videoFourCcInfoMap: { avc1: 4, hvc1: 4, av01: 4 },
        audioFourCcInfoMap: this.cfg.transcode.encoder === "none" ? { mp4a: 4 } : { mp4a: 4, Opus: 1, fLaC: 1, "ac-3": 1 },
      },
      {
        level: "status",
        code: "NetConnection.Connect.Success",
        description: "Connection succeeded.",
        objectEncoding: 0,
      },
    );
  }

  // ------------------------------------------------------------ admission

  private startAdmission(streamKey: string): void {
    const connectionId = newConnectionId();
    this.connectionId = connectionId;
    this.startedAt = Date.now();
    const app = this.app ?? "";
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    // Pre-hook checks (P5 design D2): draining, then maximum streams, then hook concurrency.
    // Answered before any hook call; a rejected publish never enters the registry (P1 design §6.1).
    const preHook: [AdmissionResult, string] | undefined = this.deps.isDraining()
      ? ["draining", "draining"]
      : this.deps.isFull()
        ? ["capacity", "max_streams"]
        : !this.deps.tryAcquireHook()
          ? ["capacity", "hook_busy"]
          : undefined;
    if (preHook !== undefined) {
      this.emitAdmission(preHook[0]);
      this.sendCommand(CSID_STREAM, MESSAGE_STREAM_ID, "onStatus", 0, null, {
        level: "error",
        code: "NetStream.Publish.BadName",
        description: "Publish rejected.",
      });
      this.close("rejected", preHook[1], true);
      return;
    }
    this.hookHeld = true;
    this.registered = true;
    this.deps.register(this, connectionId);
    this.maxDurationTimer = setTimeout(() => this.close("max_duration"), this.cfg.rtmp.maxConnectionDurationMs);
    // Stop all input: nothing already buffered may be processed before the hook settles.
    this.parser.pause();
    this.socket.pause();
    const hookStart = performance.now();
    void callHook(
      { ...this.cfg.hook, secret: this.deps.hookSecret() }, // read at use time (P7 design D4)
      { connectionId, nodeId: this.deps.nodeId, bootId: this.deps.bootId, app, streamKey, remoteAddress: this.remoteAddress },
      this.hookAbort.signal,
    )
      .catch((): HookResult => ({ allowed: false, detail: "hook_unreachable" }))
      .then((r) => {
        this.releaseHook();
        this.onAdmission(r, connectionId, app, (performance.now() - hookStart) / 1000);
      });
  }

  /** Releases the hook slot, once: on settle or when the connection closes (abort), whichever comes first. */
  private releaseHook(): void {
    if (!this.hookHeld) return;
    this.hookHeld = false;
    this.deps.releaseHook();
  }

  private emitAdmission(result: AdmissionResult, seconds?: number): void {
    try {
      if (seconds === undefined) this.deps.onAdmission?.(result);
      else this.deps.onAdmission?.(result, seconds);
    } catch (e) {
      this.log.error("admission callback failed", { connectionId: this.connectionId, error: errMessage(e) });
    }
  }

  private onAdmission(result: HookResult, connectionId: string, app: string, seconds: number): void {
    if (this.closed) return;
    // P10 D2: `record: true` needs configured storage; checked before the T1 lease so nothing is held.
    if (result.allowed && result.record && this.cfg.recording.storage === undefined) {
      this.streamId = result.streamId; // the `closed` event carries it
      this.emitAdmission("denied", seconds);
      try {
        this.sendCommand(CSID_STREAM, MESSAGE_STREAM_ID, "onStatus", 0, null, {
          level: "error",
          code: "NetStream.Publish.BadName",
          description: "Publish rejected.",
        });
        this.close("rejected", "record_unsupported", true);
      } catch (e) {
        this.fail(e);
      }
      return;
    }
    // T1 (D20): a non-empty ladder reserves its length before the connection is admitted. Held from here on, so any close releases it.
    let t1Failed = false;
    if (result.allowed) {
      this.lease = this.deps.transcodeCapacity?.lease(result.transcode.length);
      t1Failed = this.lease === undefined && result.transcode.length > 0;
    }
    this.emitAdmission(result.allowed ? (t1Failed ? "transcode_capacity" : "allowed") : (ADMISSION_RESULT[result.detail] ?? "hook_error"), seconds);
    try {
      if (result.allowed && t1Failed) {
        this.streamId = result.streamId; // the `closed` event carries it
        this.sendCommand(CSID_STREAM, MESSAGE_STREAM_ID, "onStatus", 0, null, {
          level: "error",
          code: "NetStream.Publish.BadName",
          description: "Publish rejected.",
        });
        this.close("rejected", "transcode_capacity", true);
        return;
      }
      if (!result.allowed) {
        this.sendCommand(CSID_STREAM, MESSAGE_STREAM_ID, "onStatus", 0, null, {
          level: "error",
          code: "NetStream.Publish.BadName",
          description: "Publish rejected.",
        });
        this.close("rejected", result.detail, true);
        return;
      }
      this.streamId = result.streamId;
      const lease = this.lease;
      const begin = Buffer.alloc(6);
      begin.writeUInt16BE(UC_STREAM_BEGIN, 0);
      begin.writeUInt32BE(MESSAGE_STREAM_ID, 2);
      this.sendControl(MSG_USER_CONTROL, begin);
      this.sendCommand(CSID_STREAM, MESSAGE_STREAM_ID, "onStatus", 0, null, {
        level: "status",
        code: "NetStream.Publish.Start",
        description: "Publishing.",
      });
      this.admitted = true;
      this.log.info("publish accepted", { connectionId, streamId: result.streamId, app });

      this.sink = this.deps.sinkFactory(
        { connectionId, streamId: result.streamId, app, ...(result.record ? { record: true } : {}), ...(lease === undefined ? {} : { transcode: { ladder: result.transcode, lease } }) },
        {
          ready: () => {
            if (this.closed || this.isReady) return;
            this.isReady = true;
            if (this.startupTimer !== undefined) clearTimeout(this.startupTimer);
            this.startupTimer = undefined;
            this.stallTimer = setTimeout(() => this.onStall(), this.cfg.rtmp.stallTimeoutMs);
            this.notify((o, s) => o.ready(s));
          },
          fail: (detail) => this.close("protocol_error", detail),
          limitExceeded: (detail) => this.close("limit_exceeded", detail),
        },
      );
      if (this.closed) {
        // ctl.fail() was called while the factory was running.
        this.callSinkClose(this.closeReason ?? "protocol_error");
        return;
      }
      if (!this.isReady) {
        this.startupTimer = setTimeout(() => this.close("timeout", "startup"), this.cfg.rtmp.startupTimeoutMs);
      }
      this.noMediaTimer = setTimeout(() => this.close("timeout", "no_media"), this.cfg.rtmp.noMediaTimeoutMs);
      this.parser.resume();
      if (!this.closed) this.socket.resume();
    } catch (e) {
      this.fail(e);
    }
  }

  // ------------------------------------------------------------ output

  private sendRaw(buf: Buffer): void {
    if (!this.socket.writable) return;
    if (this.socket.writableLength + buf.length > MAX_WRITE_BACKLOG) {
      this.close("disconnected", "write_backpressure");
      return;
    }
    this.socket.write(buf);
  }

  private sendControl(type: number, payload: Buffer): void {
    this.sendRaw(this.writer.write(CSID_CONTROL, type, 0, 0, payload));
  }

  private sendCommand(csid: number, streamId: number, ...values: Amf0Value[]): void {
    this.sendRaw(this.writer.write(csid, MSG_COMMAND_AMF0, streamId, 0, encode(...values)));
  }

  // ------------------------------------------------------------ close

  private callSinkClose(reason: CloseReason): void {
    try {
      this.sink?.close(reason);
    } catch (e) {
      this.log.error("sink close failed", { connectionId: this.connectionId, error: errMessage(e) });
    }
  }

  /** Closes the connection. Only the first call has an effect (first cause wins). */
  close(reason: CloseReason, detail?: string, flush = false): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    for (const t of [this.idleTimer, this.startupTimer, this.noMediaTimer, this.stallTimer, this.maxDurationTimer]) {
      if (t !== undefined) clearTimeout(t);
    }
    this.idleTimer = this.startupTimer = this.noMediaTimer = this.stallTimer = this.maxDurationTimer = undefined;
    if (this.registered && this.connectionId !== undefined) {
      this.registered = false;
      this.deps.unregister(this.connectionId);
    }
    this.hookAbort.abort();
    this.releaseHook();
    this.lease?.release(); // D20: units are released on close, also before T2
    this.lease = undefined;
    this.parser.pause();

    if (flush && this.socket.writable) {
      // Let the final onStatus reach the peer, then destroy.
      this.socket.destroySoon();
      this.flushTimer = setTimeout(() => this.socket.destroy(), FLUSH_GRACE_MS);
      this.flushTimer.unref();
    } else {
      this.socket.destroy();
    }

    this.callSinkClose(reason);
    // R10.7: with a connectionId at info (warn for protocol_error / limit_exceeded); before one exists, debug only.
    if (this.connectionId === undefined) {
      this.log.debug("connection closed", { reason, ...(detail === undefined ? {} : { detail }), remoteAddress: this.remoteAddress });
    } else {
      this.log.log(reason === "protocol_error" || reason === "limit_exceeded" ? "warn" : "info", "connection closed", {
        connectionId: this.connectionId,
        ...(this.streamId === undefined ? {} : { streamId: this.streamId }),
        reason,
        ...(detail === undefined ? {} : { detail }),
        remoteAddress: this.remoteAddress,
        durationMs: Date.now() - this.startedAt,
        ...this.logExtra,
      });
    }
    this.notify((o, s) => o.closed(s, reason));
  }
}
