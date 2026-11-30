import { bearerCheck } from "../http/bearer.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Config } from "../config/index.js";
import { closeHttpServer } from "../http/close.js";
import type { Logger } from "../log/index.js";
import type { EngineMetrics } from "../metrics/engine.js";
import { performance } from "node:perf_hooks";
import { MAX_SUBSCRIBE_BODY_BYTES, type MetadataHub } from "../metadata/index.js";
import type { RtmpServer } from "../rtmp/server.js";
import { Credentials } from "../reload/credentials.js";

/*
 * Control listener (design §5): health endpoints (no authentication), the control API (bearer control.secret) and the
 * metadata subscribe route (bearer metadata.secret, P3 design §6.1).
 */

export type DrainMode = null | "api" | "signal";

/** Draining state shared by the control API, the signal handler and readiness (design §6). */
export class DrainState {
  private current: DrainMode = null;
  constructor(private readonly onChange: (mode: DrainMode) => void = () => undefined) {}

  get mode(): DrainMode {
    return this.current;
  }

  /** API request. Returns false (409) when a signal drain is active and the request wants to leave draining. */
  setApi(on: boolean): boolean {
    if (this.current === "signal") return on;
    const next: DrainMode = on ? "api" : null;
    if (next !== this.current) {
      this.current = next;
      this.onChange(next);
    }
    return true;
  }

  /** Enters signal draining. Returns false when it was already active. */
  enterSignal(): boolean {
    if (this.current === "signal") return false;
    this.current = "signal";
    this.onChange("signal");
    return true;
  }
}

export interface ControlServerOptions {
  config: Config;
  nodeId: string;
  bootId: string;
  logger: Logger;
  rtmp: Pick<RtmpServer, "list" | "get" | "terminate" | "isFull">;
  drain: DrainState;
  metadata: Pick<MetadataHub, "handleSubscribe">;
  /** Current secrets, read per request (P7 design D4); default: built from `config`. */
  credentials?: Credentials;
  /** Request durations (P4 design §3); absent: not measured. */
  metrics?: Pick<EngineMetrics, "controlRequest" | "httpResponse">;
}

export interface ControlServer {
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

export const MAX_BODY_BYTES = 4096;

function send(res: http.ServerResponse, status: number, body?: unknown, extra: http.OutgoingHttpHeaders = {}): void {
  const headers: http.OutgoingHttpHeaders = { "Cache-Control": "no-store", ...extra };
  if (body === undefined) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { ...headers, "Content-Type": "application/json", "Content-Length": buf.length });
  res.end(buf);
}

const error = (res: http.ServerResponse, status: number, code: string, extra: http.OutgoingHttpHeaders = {}): void => send(res, status, { error: code }, extra);

class BodyTooLarge extends Error {}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        reject(new BodyTooLarge());
        req.removeAllListeners("data");
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export const SUBSCRIBE_PATH = "/v1/metadata/subscribe";
const ROUTE_ID = /^\/v1\/connections\/([^/]+)$/;
const ROUTE_TERMINATE = /^\/v1\/connections\/([^/]+)\/terminate$/;

function pathnameOf(req: http.IncomingMessage): string | null {
  try {
    return new URL(req.url ?? "", "http://engine.invalid").pathname;
  } catch {
    return null;
  }
}

export function createControlServer(opts: ControlServerOptions): ControlServer {
  const { config, nodeId, bootId, logger, rtmp, drain, metadata } = opts;
  const credentials = opts.credentials ?? Credentials.fromConfig(config);

  const idOf = (raw: string): string => {
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  };

  const handleDraining = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    let text: string;
    try {
      text = await readBody(req);
    } catch (e) {
      if (e instanceof BodyTooLarge) return error(res, 413, "payload_too_large", { Connection: "close" });
      throw e;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return error(res, 400, "invalid_body");
    }
    const draining = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { draining?: unknown }).draining : undefined;
    if (typeof draining !== "boolean") return error(res, 400, "invalid_body");
    if (!drain.setApi(draining)) return error(res, 409, "signal_draining");
    logger.info("api draining", { draining: drain.mode });
    send(res, 200, { nodeId, bootId, draining: drain.mode });
  };

  const route = async (req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> => {
    const method = req.method ?? "";
    const notAllowed = (allow: string): void => error(res, 405, "method_not_allowed", { Allow: allow });
    let m: RegExpExecArray | null;
    if (pathname === SUBSCRIBE_PATH) {
      if (method !== "POST") return notAllowed("POST");
      return metadata.handleSubscribe(req, res);
    }
    if (pathname === "/v1/node/draining") {
      if (method !== "PUT") return notAllowed("PUT");
      return handleDraining(req, res);
    }
    if (pathname === "/v1/connections") {
      if (method !== "GET") return notAllowed("GET");
      return send(res, 200, { nodeId, bootId, connections: rtmp.list() });
    }
    if ((m = ROUTE_TERMINATE.exec(pathname))) {
      if (method !== "POST") return notAllowed("POST");
      if (!rtmp.terminate(idOf(m[1]!))) return error(res, 404, "not_found");
      return send(res, 204);
    }
    if ((m = ROUTE_ID.exec(pathname))) {
      if (method !== "GET") return notAllowed("GET");
      const connection = rtmp.get(idOf(m[1]!));
      if (connection === undefined) return error(res, 404, "not_found");
      return send(res, 200, { nodeId, bootId, connection });
    }
    error(res, 404, "not_found");
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const pathname = pathnameOf(req);
    if (pathname === "/health/live" || pathname === "/health/ready") {
      if (req.method !== "GET") return error(res, 405, "method_not_allowed", { Allow: "GET" });
      if (pathname === "/health/live") return send(res, 200, { status: "live" });
      // P5 design §5: draining wins over full.
      if (drain.mode !== null) return error(res, 503, "draining");
      return rtmp.isFull() ? error(res, 503, "full") : send(res, 200, { status: "ready" });
    }
    const subscribe = pathname === SUBSCRIBE_PATH;
    const secrets = subscribe ? credentials.current.metadataSecrets : credentials.current.controlSecrets;
    if (!bearerCheck(secrets)(req.headers.authorization)) return error(res, 401, "unauthorized", { "WWW-Authenticate": "Bearer" });
    const len = req.headers["content-length"];
    if (len !== undefined && Number(len) > (subscribe ? MAX_SUBSCRIBE_BODY_BYTES : MAX_BODY_BYTES)) return error(res, 413, "payload_too_large", { Connection: "close" });
    if (pathname === null) return error(res, 400, "bad_request");
    await route(req, res, pathname);
  };

  const server = http.createServer((req, res) => {
    const metrics = opts.metrics;
    // The metadata subscribe route is long-lived and excluded from the duration histogram.
    if (metrics !== undefined) {
      const pathname = pathnameOf(req);
      if (pathname !== SUBSCRIBE_PATH) {
        const t0 = performance.now();
        let done = false;
        const observe = (): void => {
          if (done) return;
          done = true;
          metrics.controlRequest((performance.now() - t0) / 1000);
        };
        res.once("finish", observe);
        res.once("close", observe);
      }
      // P5 design §6: health endpoints are excluded; the subscribe route is counted when it ends.
      if (pathname !== "/health/live" && pathname !== "/health/ready") {
        let counted = false;
        const count = (): void => {
          if (counted || !res.headersSent) return;
          counted = true;
          metrics.httpResponse("control", res.statusCode);
        };
        res.once("finish", count);
        res.once("close", count);
      }
    }
    handle(req, res).catch((e: unknown) => {
      logger.error("control handler failed", { error: e instanceof Error ? e.message : String(e) });
      if (!res.headersSent) error(res, 500, "internal_error");
      else res.destroy();
    });
  });

  return {
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (e: Error): void => reject(e);
        server.once("error", onError);
        server.listen({ host: config.control.host, port: config.control.port }, () => {
          server.off("error", onError);
          server.on("error", (e: Error) => logger.error("control server error", { error: e.message }));
          resolve({ host: config.control.host, port: (server.address() as AddressInfo).port });
        });
      });
    },
    close: () => closeHttpServer(server),
  };
}
