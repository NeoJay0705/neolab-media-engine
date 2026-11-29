import net from "node:net";
import tls from "node:tls";
import type { Config } from "../config/index.js";
import type { Logger } from "../log/index.js";
import { RtmpConnection } from "./connection.js";
import { NOOP_OBSERVER, type LifecycleObserver, type Snapshot } from "./lifecycle.js";
import type { SinkFactory } from "./sink.js";
import type { TlsMaterial } from "../tls/index.js";

export type { CloseReason, IngestInfo, MediaSink, SinkControl, SinkFactory } from "./sink.js";
export type { LifecycleObserver, Snapshot } from "./lifecycle.js";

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
  /** Called with the length of every socket `data` event (P4 design §3); absent: not counted. */
  onIngestBytes?: (n: number) => void;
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
}

export function createRtmpServer(opts: RtmpServerOptions): RtmpServer {
  /** Every raw connection, for teardown. */
  const connections = new Set<RtmpConnection>();
  /** Connections with a connectionId that are not logically closed. */
  const registry = new Map<string, RtmpConnection>();
  const observer = opts.observer ?? NOOP_OBSERVER;
  let draining = false;
  const onSocket = (socket: net.Socket): void => {
    const conn = new RtmpConnection(socket, {
      config: opts.config,
      nodeId: opts.nodeId,
      bootId: opts.bootId,
      logger: opts.logger,
      sinkFactory: opts.sinkFactory,
      onClosed: (c) => connections.delete(c),
      observer,
      isDraining: () => draining,
      ...(opts.onIngestBytes === undefined ? {} : { onIngestBytes: opts.onIngestBytes }),
      register: (c, id) => void registry.set(id, c),
      unregister: (id) => void registry.delete(id),
    });
    connections.add(conn);
  };
  const server = net.createServer(onSocket);

  // RTMPS (design §8): a separate listener, the same connection code, registry and observer.
  const rtmps = opts.config.rtmps;
  let tlsServer: tls.Server | undefined;
  /** Raw TCP sockets of the TLS listener: `tls.Server` has no closeAllConnections, so shutdown destroys them itself. */
  const rawSockets = new Set<net.Socket>();
  if (rtmps !== undefined) {
    if (opts.tls === undefined) throw new Error("rtmps is configured but no TLS material was given");
    tlsServer = tls.createServer({ cert: opts.tls.cert, key: opts.tls.key, handshakeTimeout: opts.config.rtmp.idleTimeoutMs }, onSocket);
    tlsServer.on("connection", (raw: net.Socket) => {
      rawSockets.add(raw);
      raw.once("close", () => rawSockets.delete(raw));
    });
    // Failed handshakes (scanners, timeouts, bad clients) are not engine errors; the socket is already destroyed.
    tlsServer.on("tlsClientError", () => {});
  }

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
    async listen() {
      const port = await listenOn(server, opts.config.rtmp.host, opts.config.rtmp.port, "rtmp");
      if (tlsServer === undefined || rtmps === undefined) return { port };
      return { port, tlsPort: await listenOn(tlsServer, rtmps.host, rtmps.port, "rtmps") };
    },
    async close() {
      const closing = Promise.all([closeListener(server), ...(tlsServer === undefined ? [] : [closeListener(tlsServer)])]);
      for (const c of [...connections]) c.shutdown();
      // Sockets still in the TLS handshake have no connection object yet; the rest are already destroyed by shutdown().
      for (const raw of [...rawSockets]) raw.destroy();
      await closing;
    },
  };
}
