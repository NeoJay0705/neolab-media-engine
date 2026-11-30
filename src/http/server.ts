import http from "node:http";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";
import type { Config } from "../config/index.js";
import { bearerCheck } from "./bearer.js";
import { closeHttpServer } from "./close.js";
import { renderMaster, renderPlaylist } from "../hls/playlist.js";
import type { HlsStore, RenditionState } from "../hls/store.js";
import { partCheck, playlistCheck, Waiters, type Check, type Held } from "../hls/waiters.js";
import type { Logger } from "../log/index.js";
import type { EngineMetrics, MediaKind } from "../metrics/engine.js";
import { performance } from "node:perf_hooks";
import type { TlsMaterial } from "../tls/index.js";
import { Credentials } from "../reload/credentials.js";

/*
 * HTTP layer (design §6.3, §6.5). Spec: draft-pantos-hls-rfc8216bis-22 §6.2.5.2:
 *  - _HLS_part without _HLS_msn: 400.
 *  - A request already satisfied is answered at once. Otherwise: _HLS_msn > last listed msn + 2, or a requested part
 *    more than the Advance Part Limit (3 / PART-TARGET when PART-TARGET < 1 s, else 3) parts after the last produced
 *    part: 400 ("SHOULD immediately return Bad Request").
 *  - Held longer than 3 x TARGETDURATION: 503 ("SHOULD return Service Unavailable").
 *  - With EXT-X-ENDLIST the directives are ignored and the playlist is returned at once.
 *  - _HLS_skip is ignored: CAN-SKIP-UNTIL is not advertised (§6.2.5.1).
 */

export interface HttpServerOptions {
  config: Config;
  logger: Logger;
  store: HlsStore;
  /** Serve HTTPS (HTTP/1.1) with this material instead of cleartext HTTP (design §7). */
  tls?: TlsMaterial;
  /** Current secrets, read per request (P7 design D4); default: built from `config`. */
  credentials?: Credentials;
  /** Output bytes and request durations (P4 design §3); absent: not measured. */
  metrics?: Pick<EngineMetrics, "outputBytes" | "mediaRequest" | "httpResponse">;
}

export interface HttpServer {
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
  /** Number of requests currently held. */
  heldRequests(): number;
  /** Replaces the certificate and key presented by later TLS handshakes; open connections keep theirs (P7 design D8). Throws for a cleartext server. */
  setTls(material: TlsMaterial): void;
}

const PLAYLIST_TYPE = "application/vnd.apple.mpegurl";
const MEDIA_TYPE = "video/mp4";
const CACHE_MEDIA = "public, max-age=31536000, immutable";
const CACHE_BLOCKING = "public, max-age=1";
const CACHE_PLAYLIST = "no-cache";
const CACHE_ERROR = "no-store";

/** `live/<cid>/<file>` (rendition "0") or `live/<cid>/r<id>/<file>`; there is no `r0/` alias (P9 D12). */
const PATH_RE = /^\/live\/([^/]+)\/(?:r([1-9][0-9]{0,14})\/)?([^/]+)$/;
const MEDIA_FILE_RE = /^(init-[0-9]+\.mp4|seg-[0-9]+\.m4s|part-[0-9]+\.[0-9]+\.m4s)$/;
const CANONICAL_INT = /^(0|[1-9][0-9]{0,14})$/;

/** Canonical decimal only, so one resource has exactly one URL (cacheability). */
const canon = (s: string | undefined): number | undefined => (s !== undefined && CANONICAL_INT.test(s) ? Number(s) : undefined);

function sendError(res: http.ServerResponse, status: number, message: string, extra: http.OutgoingHttpHeaders = {}): void {
  const body = Buffer.from(`${message}\n`);
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": CACHE_ERROR,
    "Access-Control-Allow-Origin": "*",
    ...extra,
  });
  res.end(body);
}

function sendOk(res: http.ServerResponse, contentType: string, cacheControl: string, body: Buffer): void {
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": body.length,
    "Cache-Control": cacheControl,
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

export function createHttpServer(opts: HttpServerOptions): HttpServer {
  const { config, logger, store, metrics } = opts;
  /** Counts the body bytes of every successful response (design §3: `sendOk` only). */
  const ok = (res: http.ServerResponse, contentType: string, cacheControl: string, body: Buffer): void => {
    sendOk(res, contentType, cacheControl, body);
    metrics?.outputBytes(body.length);
  };
  const holdTimeoutMs = config.hls.holdTimeoutMs ?? 3 * config.hls.maxSegmentDurationSec * 1000;
  const waiters = new Waiters(store, holdTimeoutMs);
  const partTargetSec = config.hls.partTargetMs / 1000;
  const advancePartLimit = partTargetSec < 1 ? 3 / partTargetSec : 3;

  const servePlaylist = (res: http.ServerResponse, state: RenditionState, blocking: boolean): void => {
    const body = Buffer.from(renderPlaylist(state.view()));
    ok(res, PLAYLIST_TYPE, blocking ? CACHE_BLOCKING : CACHE_PLAYLIST, body);
  };

  const hold = (res: http.ServerResponse, id: string, rid: string, check: Check, onReady: (s: RenditionState) => void): void => {
    const held: Held = waiters.hold(id, rid, check, (outcome) => {
      if (outcome === "timeout") return sendError(res, 503, "hold timeout", { "Retry-After": "1" });
      const s = store.getRendition(id, rid);
      if (outcome === "gone" || !s) return sendError(res, 404, "not found");
      onReady(s);
    });
    // Client went away while held: drop the waiter and its timer.
    res.on("close", () => held.cancel());
  };

  const handlePlaylist = (res: http.ServerResponse, id: string, rid: string, params: URLSearchParams): void => {
    const read = (name: string): number | undefined | "bad" => {
      const all = params.getAll(name);
      if (all.length === 0) return undefined;
      return all.length === 1 ? (canon(all[0]) ?? "bad") : "bad";
    };
    const msn = read("_HLS_msn");
    const part = read("_HLS_part");
    if (msn === "bad" || part === "bad") return sendError(res, 400, "invalid _HLS_msn / _HLS_part");
    if (part !== undefined && msn === undefined) return sendError(res, 400, "_HLS_part requires _HLS_msn");

    const state = store.getRendition(id, rid);
    if (!state) return sendError(res, 404, "not found");
    const blocking = msn !== undefined;
    if (msn === undefined || state.ended) return servePlaylist(res, state, blocking);

    // Already satisfied (also a slightly trailing request): answered at once, before any limit check.
    const check = playlistCheck(msn, part);
    if (check(state) === "ready") return servePlaylist(res, state, true);

    if (msn > state.lastMsn + 2) return sendError(res, 400, "_HLS_msn too far ahead");
    if (part !== undefined) {
      // Distance in parts from the last produced part to the requested one. Same segment: part - lastIndex. A later
      // segment: at least the remaining part of the current one plus one part for every segment in between, i.e.
      // part + (msn - lastMsn) (a lower bound: it never rejects a request that could be the next part).
      const last = state.lastPart ?? { msn: state.lastMsn, index: -1 };
      const distance = msn === last.msn ? part - last.index : part + (msn - last.msn);
      if (distance > advancePartLimit) return sendError(res, 400, "_HLS_part too far ahead");
    }
    hold(res, id, rid, check, (s) => servePlaylist(res, s, true));
  };

  /** `master.m3u8` (P9 D12): the non-removed renditions with output; 404 until the connection has output. */
  const handleMaster = (res: http.ServerResponse, id: string): void => {
    const entries = store.get(id)?.masterEntries() ?? [];
    if (entries.length === 0) return sendError(res, 404, "not found");
    ok(res, PLAYLIST_TYPE, CACHE_PLAYLIST, Buffer.from(renderMaster(entries)));
  };

  const handleMedia = (res: http.ServerResponse, id: string, rid: string, file: string): void => {
    const state = store.getRendition(id, rid);
    if (!state) return sendError(res, 404, "not found");
    const send = (b: Buffer | undefined): void => (b ? ok(res, MEDIA_TYPE, CACHE_MEDIA, b) : sendError(res, 404, "not found"));

    let m: RegExpExecArray | null;
    if ((m = /^init-([0-9]+)\.mp4$/.exec(file))) {
      const v = canon(m[1]);
      return send(v === undefined ? undefined : state.getInit(v));
    }
    if ((m = /^seg-([0-9]+)\.m4s$/.exec(file))) {
      const msn = canon(m[1]);
      return send(msn === undefined ? undefined : state.getSegment(msn));
    }
    if ((m = /^part-([0-9]+)\.([0-9]+)\.m4s$/.exec(file))) {
      const msn = canon(m[1]);
      const index = canon(m[2]);
      if (msn === undefined || index === undefined) return sendError(res, 404, "not found");
      const check = partCheck(msn, index);
      const v = check(state);
      if (v === "gone") return sendError(res, 404, "not found");
      // "ready" or a hinted part that is not produced yet: held until it exists.
      if (v === "ready") return send(state.getPart(msn, index));
      return hold(res, id, rid, check, (s) => send(s.getPart(msn, index)));
    }
    sendError(res, 404, "not found");
  };

  // Shield credential (design §7): checked before the method and the route.
  // Read per request (P7 design D4); the check's on/off state never changes at runtime (design D5).
  const credentials = opts.credentials ?? Credentials.fromConfig(config);

  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    let kind: MediaKind = "other";
    if (metrics !== undefined) {
      const t0 = performance.now();
      let done = false;
      const observe = (): void => {
        if (done) return;
        done = true;
        metrics.mediaRequest(kind, (performance.now() - t0) / 1000);
      };
      res.once("finish", observe);
      res.once("close", observe);
      // P5 design §6: counted once per response, when headers were sent (a request dropped while held is not a response).
      let counted = false;
      const count = (): void => {
        if (counted || !res.headersSent) return;
        counted = true;
        metrics.httpResponse("media", res.statusCode);
      };
      res.once("finish", count);
      res.once("close", count);
    }
    try {
      const shield = credentials.current.shieldSecrets;
      if (shield !== undefined && !bearerCheck(shield)(req.headers.authorization)) return sendError(res, 401, "unauthorized", { "WWW-Authenticate": "Bearer" });
      if (req.method !== "GET") return sendError(res, 405, "method not allowed", { Allow: "GET" });
      let url: URL;
      try {
        url = new URL(req.url ?? "", "http://engine.invalid");
      } catch {
        return sendError(res, 400, "bad request");
      }
      const m = PATH_RE.exec(url.pathname);
      if (!m) return sendError(res, 404, "not found");
      const [, id, rend, file] = m as unknown as [string, string, string | undefined, string];
      const rid = rend ?? "0";
      if (file === "master.m3u8") {
        if (rend !== undefined) return sendError(res, 404, "not found");
        kind = "playlist";
        return handleMaster(res, id);
      }
      if (file === "llhls.m3u8") {
        kind = url.searchParams.has("_HLS_msn") ? "blocking_playlist" : "playlist";
        return handlePlaylist(res, id, rid, url.searchParams);
      }
      if (MEDIA_FILE_RE.test(file)) kind = "media";
      handleMedia(res, id, rid, file);
    } catch (e) {
      logger.error("http handler failed", { error: (e as Error).message });
      if (!res.headersSent) sendError(res, 500, "internal error");
      else res.destroy();
    }
  };
  /** Raw TCP sockets of the HTTPS listener: `closeAllConnections()` does not reach those still in the TLS handshake. */
  const rawSockets = new Set<Socket>();
  let server: http.Server;
  if (config.http.tls === undefined) {
    server = http.createServer(handler);
  } else {
    if (opts.tls === undefined) throw new Error("http.tls is configured but no TLS material was given");
    server = https.createServer({ cert: opts.tls.cert, key: opts.tls.key, handshakeTimeout: config.rtmp.idleTimeoutMs }, handler) as unknown as http.Server;
    server.on("connection", (raw: Socket) => {
      rawSockets.add(raw);
      raw.once("close", () => rawSockets.delete(raw));
    });
    // Failed handshakes (scanners, timeouts, bad clients) are not engine errors; the socket is already destroyed.
    server.on("tlsClientError", () => {});
  }

  return {
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (e: Error): void => reject(e);
        server.once("error", onError);
        server.listen({ host: config.http.host, port: config.http.port }, () => {
          server.off("error", onError);
          // Permanent listener: post-listen errors are logged instead of crashing the process.
          server.on("error", (e: Error) => logger.error("http server error", { error: e.message }));
          const a = server.address() as AddressInfo;
          resolve({ host: config.http.host, port: a.port });
        });
      });
    },
    close() {
      waiters.close();
      return closeHttpServer(server, undefined, () => {
        for (const raw of [...rawSockets]) raw.destroy();
      });
    },
    heldRequests: () => waiters.size,
    setTls(material) {
      if (config.http.tls === undefined) throw new Error("http.tls is not configured");
      (server as unknown as https.Server).setSecureContext({ cert: material.cert, key: material.key });
    },
  };
}
