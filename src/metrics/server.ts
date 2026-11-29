import http from "node:http";
import type { AddressInfo } from "node:net";
import type { MetricsConfig } from "../config/index.js";
import { closeHttpServer } from "../http/close.js";
import type { Logger } from "../log/index.js";
import type { Registry } from "./registry.js";

/** Metrics listener (P4 design §4): `GET /metrics` only, no authentication. */

export interface MetricsServerOptions {
  config: MetricsConfig;
  logger: Logger;
  registry: Registry;
}

export interface MetricsServer {
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

function reply(res: http.ServerResponse, status: number, body: string, extra: http.OutgoingHttpHeaders = {}): void {
  const buf = Buffer.from(body);
  res.writeHead(status, { "Content-Type": status === 200 ? CONTENT_TYPE : "text/plain; charset=utf-8", "Content-Length": buf.length, "Cache-Control": "no-store", ...extra });
  res.end(buf);
}

export function createMetricsServer(opts: MetricsServerOptions): MetricsServer {
  const { config, logger, registry } = opts;
  const server = http.createServer((req, res) => {
    let pathname: string | null;
    try {
      pathname = new URL(req.url ?? "", "http://engine.invalid").pathname;
    } catch {
      pathname = null;
    }
    if (pathname !== "/metrics") return reply(res, 404, "not found\n");
    if (req.method !== "GET") return reply(res, 405, "method not allowed\n", { Allow: "GET" });
    let text: string;
    try {
      text = registry.render();
    } catch (e) {
      logger.error("metrics render failed", { error: e instanceof Error ? e.message : String(e) });
      return reply(res, 500, "internal error\n");
    }
    reply(res, 200, text);
  });
  return {
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (e: Error): void => reject(e);
        server.once("error", onError);
        server.listen({ host: config.host, port: config.port }, () => {
          server.off("error", onError);
          server.on("error", (e: Error) => logger.error("metrics server error", { error: e.message }));
          resolve({ host: config.host, port: (server.address() as AddressInfo).port });
        });
      });
    },
    close: () => closeHttpServer(server),
  };
}
