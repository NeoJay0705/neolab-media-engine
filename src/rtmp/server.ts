import net from "node:net";
import type { Config } from "../config/index.js";
import type { Logger } from "../log/index.js";
import { RtmpConnection } from "./connection.js";
import type { SinkFactory } from "./sink.js";

export type { CloseReason, IngestInfo, MediaSink, SinkControl, SinkFactory } from "./sink.js";

export interface RtmpServerOptions {
  config: Config;
  nodeId: string;
  bootId: string;
  logger: Logger;
  sinkFactory: SinkFactory;
}

export interface RtmpServer {
  listen(): Promise<{ port: number }>;
  close(): Promise<void>;
}

export function createRtmpServer(opts: RtmpServerOptions): RtmpServer {
  const connections = new Set<RtmpConnection>();
  const server = net.createServer((socket) => {
    const conn = new RtmpConnection(socket, {
      config: opts.config,
      nodeId: opts.nodeId,
      bootId: opts.bootId,
      logger: opts.logger,
      sinkFactory: opts.sinkFactory,
      onClosed: (c) => connections.delete(c),
    });
    connections.add(conn);
  });

  return {
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (e: Error): void => reject(e);
        server.once("error", onError);
        server.listen({ host: opts.config.rtmp.host, port: opts.config.rtmp.port }, () => {
          server.off("error", onError);
          // Keep a permanent listener so post-listen errors are logged instead of crashing the process.
          server.on("error", (e: Error) => opts.logger.error("rtmp server error", { error: e.message }));
          resolve({ port: (server.address() as net.AddressInfo).port });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        if (!server.listening) {
          for (const c of [...connections]) c.shutdown();
          resolve();
          return;
        }
        server.close(() => resolve());
        for (const c of [...connections]) c.shutdown();
      });
    },
  };
}
