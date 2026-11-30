import net from "node:net";
import tls from "node:tls";
import type { Config } from "../config/index.js";
import type { Logger } from "../log/index.js";
import { Duplex } from "node:stream";
import { RtmpConnection, type AdmissionResult } from "./connection.js";
import { ProxyParser, type ProxyResult } from "./proxy.js";
import { NOOP_OBSERVER, type LifecycleObserver, type Snapshot } from "./lifecycle.js";
import type { SinkFactory } from "./sink.js";
import type { TlsMaterial } from "../tls/index.js";
import { Credentials } from "../reload/credentials.js";
import type { TranscodeCapacity } from "../transcode/capacity.js";

export type { CloseReason, IngestInfo, MediaSink, SinkControl, SinkFactory } from "./sink.js";
export type { LifecycleObserver, Snapshot } from "./lifecycle.js";
export type { AdmissionResult } from "./connection.js";

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface RtmpServerOptions {
  config: Config;
  nodeId: string;
  bootId: string;
  logger: Logger;
  sinkFactory: SinkFactory;
  /** Lifecycle notifications; default: no-op. */
  observer?: LifecycleObserver;
  /** With `config.rtmps`: certificate and key of the RTMPS listener (design §8). */
  tls?: TlsMaterial;
  /** Current secrets (P7 design D4); default: built from `config`. */
  credentials?: Credentials;
  /** Called with the length of every socket `data` event (P4 design §3); absent: not counted. */
  onIngestBytes?: (n: number) => void;
  /** Called for every TCP connection closed at accept because of `rtmp.maxConnections`. */
  onTcpRejected?: () => void;
  /** Called when an admission outcome is applied; `seconds` = hook call duration, absent for pre-hook rejections. */
  onAdmission?: (result: AdmissionResult, seconds?: number) => void;
  /** P9 D20 T1: the node's transcoding capacity; absent: a hook ladder with entries is rejected with `transcode_capacity`. */
  transcodeCapacity?: TranscodeCapacity;
}

export interface RtmpServer {
  /** Binds plain RTMP and, with `config.rtmps`, RTMPS. `tlsPort` is set only for the latter. */
  listen(): Promise<{ port: number; tlsPort?: number }>;
  /** Server shutdown: all connections close with reason `shutdown`. */
  close(): Promise<void>;
  /** Connections that have a connectionId and are not logically closed. */
  list(): Snapshot[];
  get(connectionId: string): Snapshot | undefined;
  /** Closes the connection with `terminated` (any state). False when not registered. */
  terminate(connectionId: string): boolean;
  /** Closes every registered connection with `shutdown` (drain wait expired). The listener stays open. */
  shutdownConnections(): void;
  /** While on, new publishes are rejected before any hook call. */
  setDraining(on: boolean): void;
  connectionCount(): number;
  /** True when the stream count is at `rtmp.maxStreams` (readiness `full`). */
  isFull(): boolean;
  /** `rtmp.maxStreams`; undefined when unlimited. */
  maxStreams(): number | undefined;
  /** Replaces the secure context used for every later RTMPS handshake; open TLS sockets keep theirs (P7 design D8). */
  setSecureContext(ctx: tls.SecureContext): void;
}

const errCode = (e: Error): string => (e as NodeJS.ErrnoException).code ?? e.message;

/**
 * A Duplex over a raw socket that first delivers `initial` (bytes already read with the PROXY header) and then the
 * socket's data. Closing either side closes the other, so the raw socket's slot is always freed (design §3.1, D6).
 */
function wrapRaw(raw: net.Socket, initial: Buffer): Duplex {
  const d = new Duplex({
    read: () => void raw.resume(),
    write: (chunk: Buffer, _enc, cb) => void raw.write(chunk, (err) => cb(err ?? null)),
    final: (cb) => void raw.end(() => cb()),
    destroy: (err, cb) => {
      raw.destroy();
      cb(err);
    },
  });
  raw.on("data", (c: Buffer) => {
    if (!d.push(c)) raw.pause();
  });
  raw.on("end", () => void d.push(null));
  raw.on("close", () => d.destroy());
  raw.on("error", (e) => d.destroy(e));
  d.on("error", () => undefined);
  d.push(initial);
  return d;
}

export function createRtmpServer(opts: RtmpServerOptions): RtmpServer {
  const rtmpCfg = opts.config.rtmp;
  /** Every RtmpConnection, for teardown. */
  const connections = new Set<RtmpConnection>();
  /** Connections with a connectionId that are not logically closed. */
  const registry = new Map<string, RtmpConnection>();
  /** Every accepted raw TCP socket of both listeners until it closes: the open-socket count (R3.7) and the teardown list. */
  const rawSockets = new Set<net.Socket>();
  const observer = opts.observer ?? NOOP_OBSERVER;
  const credentials = opts.credentials ?? Credentials.fromConfig(opts.config);
  let draining = false;
  let hooksInFlight = 0;
  const isFull = (): boolean => rtmpCfg.maxStreams !== undefined && registry.size >= rtmpCfg.maxStreams;

  const startConnection = (socket: net.Socket, remoteAddress: string, initial?: Buffer): void => {
    const conn = new RtmpConnection(socket, {
      config: opts.config,
      nodeId: opts.nodeId,
      bootId: opts.bootId,
      logger: opts.logger,
      sinkFactory: opts.sinkFactory,
      remoteAddress,
      onClosed: (c) => connections.delete(c),
      observer,
      isDraining: () => draining,
      isFull,
      hookSecret: () => credentials.current.hookSecret,
      tryAcquireHook: () => {
        if (hooksInFlight >= opts.config.hook.maxConcurrent) return false;
        hooksInFlight++;
        return true;
      },
      releaseHook: () => void hooksInFlight--,
      ...(opts.onAdmission === undefined ? {} : { onAdmission: opts.onAdmission }),
      ...(opts.transcodeCapacity === undefined ? {} : { transcodeCapacity: opts.transcodeCapacity }),
      ...(opts.onIngestBytes === undefined ? {} : { onIngestBytes: opts.onIngestBytes }),
      register: (c, id) => void registry.set(id, c),
      unregister: (id) => void registry.delete(id),
    });
    connections.add(conn);
    // After a PROXY header the raw socket was paused; a no-op for a socket that is already flowing.
    // Resume BEFORE ingesting: if the leftover bytes start admission, the connection pauses the socket
    // synchronously and that pause must stay in force while the hook is pending.
    socket.resume();
    if (initial !== undefined && initial.length > 0) conn.ingest(initial);
  };

  /** Reads the PROXY header (design §3.3) with a timeout; hands `(address, rest)` over with the socket paused. */
  const readProxyHeader = (raw: net.Socket, remote: string, done: (address: string | null, rest: Buffer) => void): void => {
    const parser = new ProxyParser();
    const stop = (): void => {
      clearTimeout(timer);
      raw.off("data", onData);
      raw.off("error", onError);
      raw.off("end", onEnd);
      raw.off("close", onEnd);
    };
    const reject = (detail: string): void => {
      stop();
      raw.on("error", () => undefined);
      opts.logger.debug("proxy header rejected", { remoteAddress: remote, detail });
      raw.destroy();
    };
    const onData = (d: Buffer): void => {
      let r: ProxyResult;
      try {
        r = parser.push(d);
      } catch (e) {
        reject(errMessage(e));
        return;
      }
      if (!r.done) return;
      raw.pause();
      stop();
      done(r.address, r.rest);
    };
    const onError = (e: Error): void => reject(errCode(e));
    const onEnd = (): void => reject("socket_closed");
    const timer = setTimeout(() => reject("timeout"), rtmpCfg.idleTimeoutMs);
    raw.on("data", onData);
    raw.on("error", onError);
    raw.on("end", onEnd);
    raw.on("close", onEnd);
  };

  /** RTMPS (design D6): server-side TLS over the raw socket (or a Duplex over it), then the connection takes over. */
  const startTls = (raw: net.Socket, input: net.Socket | Duplex, remote: string, secureContext: tls.SecureContext): void => {
    const sock = new tls.TLSSocket(input as net.Socket, { isServer: true, secureContext });
    // Whichever side closes, the other closes too, so the raw socket's slot is always freed.
    sock.once("close", () => raw.destroy());
    raw.once("close", () => sock.destroy());
    const fail = (detail: string): void => {
      stop();
      sock.on("error", () => undefined);
      raw.on("error", () => undefined);
      opts.logger.debug("tls handshake failed", { remoteAddress: remote, detail });
      sock.destroy();
      raw.destroy();
    };
    const onError = (e: Error): void => fail(errCode(e));
    const onEnd = (): void => fail("socket_closed");
    const stop = (): void => {
      clearTimeout(timer);
      sock.off("error", onError);
      sock.off("end", onEnd);
      sock.off("close", onEnd);
    };
    const timer = setTimeout(() => fail("handshake_timeout"), rtmpCfg.idleTimeoutMs);
    sock.on("error", onError);
    sock.on("end", onEnd);
    sock.on("close", onEnd);
    sock.once("secure", () => {
      stop();
      startConnection(sock, remote);
    });
  };

  const rtmps = opts.config.rtmps;
  if (rtmps !== undefined && opts.tls === undefined) throw new Error("rtmps is configured but no TLS material was given");
  /** Read when each TLSSocket is created, after the PROXY header (P7 design D8). */
  let secureContext = rtmps === undefined || opts.tls === undefined ? undefined : tls.createSecureContext({ cert: opts.tls.cert, key: opts.tls.key });

  /** Both listeners: the TCP limit, accounting, the PROXY header, and for RTMPS the TLS handshake (design §3.1). */
  const accept = (raw: net.Socket, secure: boolean, proxy: boolean): void => {
    const remote = raw.remoteAddress ?? "";
    if (rawSockets.size >= rtmpCfg.maxConnections) {
      raw.on("error", () => undefined);
      raw.destroy();
      opts.onTcpRejected?.();
      opts.logger.debug("tcp rejected", { remoteAddress: remote, detail: "max_connections" });
      return;
    }
    rawSockets.add(raw);
    raw.once("close", () => rawSockets.delete(raw));
    raw.setNoDelay(true);
    // The TLS socket owns the raw socket's reads; its errors must never be unhandled.
    if (secure) raw.on("error", () => undefined);
    const next = (address: string, rest: Buffer | undefined): void => {
      if (!secure) return startConnection(raw, address, rest);
      if (secureContext === undefined) return void raw.destroy();
      startTls(raw, rest === undefined || rest.length === 0 ? raw : wrapRaw(raw, rest), address, secureContext);
    };
    if (proxy) readProxyHeader(raw, remote, (address, rest) => next(address ?? remote, rest));
    else next(remote, undefined);
  };

  const server = net.createServer((raw) => accept(raw, false, rtmpCfg.proxyProtocol));
  const tlsServer = rtmps === undefined ? undefined : net.createServer((raw) => accept(raw, true, rtmps.proxyProtocol));

  const listenOn = (srv: net.Server, host: string, port: number, label: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const onError = (e: Error): void => reject(e);
      srv.once("error", onError);
      srv.listen({ host, port }, () => {
        srv.off("error", onError);
        // Keep a permanent listener so post-listen errors are logged instead of crashing the process.
        srv.on("error", (e: Error) => opts.logger.error(`${label} server error`, { error: e.message }));
        resolve((srv.address() as net.AddressInfo).port);
      });
    });

  const closeListener = (srv: net.Server): Promise<void> => new Promise((resolve) => (srv.listening ? srv.close(() => resolve()) : resolve()));

  return {
    list: () => [...registry.values()].map((c) => c.snapshot()!),
    get: (id) => registry.get(id)?.snapshot(),
    terminate(id) {
      const c = registry.get(id);
      if (c === undefined) return false;
      c.terminate();
      return true;
    },
    shutdownConnections() {
      for (const c of [...registry.values()]) c.shutdown();
    },
    setDraining(on) {
      draining = on;
    },
    connectionCount: () => registry.size,
    isFull,
    maxStreams: () => rtmpCfg.maxStreams,
    setSecureContext(ctx) {
      secureContext = ctx;
    },
    async listen() {
      const port = await listenOn(server, opts.config.rtmp.host, opts.config.rtmp.port, "rtmp");
      if (tlsServer === undefined || rtmps === undefined) return { port };
      return { port, tlsPort: await listenOn(tlsServer, rtmps.host, rtmps.port, "rtmps") };
    },
    async close() {
      const closing = Promise.all([closeListener(server), ...(tlsServer === undefined ? [] : [closeListener(tlsServer)])]);
      for (const c of [...connections]) c.shutdown();
      // Sockets still in the PROXY header read or the TLS handshake have no connection object yet; the rest are already destroyed.
      for (const raw of [...rawSockets]) raw.destroy();
      await closing;
    },
  };
}
