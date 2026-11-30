// Example playlist builder (P3 design section 7). FOR TESTS AND DEMOS ONLY: not hardened, no TLS, no re-subscription.
//
// Subscribes once to the engine's metadata stream (POST /v1/metadata/subscribe, NDJSON, one batch per line), reduces the
// messages with ./state.mjs (protocol v2) and serves, for every connection it knows:
//   GET /live/{connectionId}/llhls.m3u8[?_HLS_msn=M[&_HLS_part=N]]      the media playlist of the primary rendition
//   GET /live/{connectionId}/r{id}/llhls.m3u8[?...]                      the media playlist of rendition {id} (>= 1)
//   GET /live/{connectionId}/master.m3u8                                 the multivariant playlist (relative URIs: the builder's own playlists)
// Every URI in a media playlist is absolute, under the engine's media origin. It never requests the engine's playlists.
//
// Blocking reload follows the engine (src/http/server.ts, src/hls/waiters.ts): _HLS_msn alone is satisfied when a segment
// with msn >= M is complete; with _HLS_part N when the part (M, N) or a later one exists; an ended connection is returned
// at once. A request held longer than 3 x TARGETDURATION answers 503; _HLS_part without _HLS_msn answers 400; an
// unknown connection answers 404.
//
// A reducer error (e.g. a ver gap) or a transport failure is logged as an error and ends the subscription; the server
// then keeps serving its last state. Only the CLI exits (code 1) in that case.
//
// CLI:  node examples/playlist-builder/server.mjs --config examples/playlist-builder/config.example.json
// Config: { "listen": { "host", "port" }, "metadataUrl": "<control origin>/v1/metadata/subscribe", "metadataSecret",
//           "mediaUrl": "<media origin>", "filter": { "streamIds": [...] } | { "shard": { "k", "n" } } }

import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";
import { apply, createState, render, renderMaster } from "./state.mjs";

const PLAYLIST_TYPE = "application/vnd.apple.mpegurl";
const PATH_RE = /^\/live\/([^/]+)\/(?:r([1-9][0-9]{0,14})\/)?(llhls|master)\.m3u8$/;
const CANONICAL_INT = /^(0|[1-9][0-9]{0,14})$/;

/** Canonical decimal only (as the engine does); "bad" otherwise, undefined when absent. */
function readInt(params, name) {
  const all = params.getAll(name);
  if (all.length === 0) return undefined;
  return all.length === 1 && CANONICAL_INT.test(all[0]) ? Number(all[0]) : "bad";
}

/** Same meaning as the engine's playlistCheck, evaluated on the reduced connection state. */
function satisfied(conn, msn, part) {
  if (conn.ended) return true;
  if (part === undefined) return conn.segments.some((s) => s.complete && s.msn >= msn);
  // The highest (msn, index) produced: the last part of the last segment that has parts.
  for (let i = conn.segments.length - 1; i >= 0; i--) {
    const parts = conn.segments[i].parts;
    if (parts.length === 0) continue;
    const lastIndex = parts[parts.length - 1].index;
    const m = conn.segments[i].msn;
    return m > msn || (m === msn && lastIndex >= part);
  }
  return false;
}

function send(res, status, body, type = "text/plain; charset=utf-8") {
  const buf = Buffer.from(body);
  res.writeHead(status, { "Content-Type": type, "Content-Length": buf.length, "Cache-Control": "no-cache", "Access-Control-Allow-Origin": "*" });
  res.end(buf);
}

const defaultLog = (level, msg, extra = {}) => process.stdout.write(`${JSON.stringify({ level, msg, ...extra })}\n`);

/**
 * @param {{ listen: { host: string, port: number }, metadataUrl: string, metadataSecret: string, mediaUrl: string,
 *           filter: { streamIds: string[] } | { shard: { k: number, n: number } },
 *           onBatch?: (batch: Array<Record<string, unknown>>) => void, log?: (level: string, msg: string, extra?: object) => void }} config
 * @returns {Promise<{ port: number, host: string, close: () => Promise<void>, state: () => ReturnType<typeof createState>,
 *           ended: Promise<{ error?: Error }>, heldRequests: () => number }>}
 */
export async function startPlaylistBuilder(config) {
  const { listen, metadataUrl, metadataSecret, mediaUrl, filter, onBatch, log = defaultLog } = config;
  const mediaRoot = `${mediaUrl.replace(/\/+$/, "")}/`;

  let state = createState();
  /** Held blocking requests: { cid, rid, msn, part, settle(outcome), timer } */
  const held = new Set();

  const evaluate = () => {
    for (const w of [...held]) {
      const r = state.connections.get(w.cid)?.renditions.get(w.rid);
      if (r && satisfied(r, w.msn, w.part)) w.settle("ready");
    }
  };

  const servePlaylist = (res, r) => send(res, 200, render(r, new URL(r.base, mediaRoot).href), PLAYLIST_TYPE);

  const handler = (req, res) => {
    try {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return send(res, 405, "method not allowed\n");
      }
      const url = new URL(req.url ?? "", "http://builder.invalid");
      const m = PATH_RE.exec(url.pathname);
      if (!m) return send(res, 404, "not found\n");
      const cid = decodeURIComponent(m[1]);
      const rid = m[2] ?? "0";
      const conn = state.connections.get(cid);
      if (m[3] === "master") {
        const text = m[2] === undefined && conn ? renderMaster(conn) : null;
        return text === null ? send(res, 404, "not found\n") : send(res, 200, text, PLAYLIST_TYPE);
      }
      const r = conn?.renditions.get(rid);
      const msn = readInt(url.searchParams, "_HLS_msn");
      const part = readInt(url.searchParams, "_HLS_part");
      if (msn === "bad" || part === "bad") return send(res, 400, "invalid _HLS_msn / _HLS_part\n");
      if (part !== undefined && msn === undefined) return send(res, 400, "_HLS_part requires _HLS_msn\n");
      if (!r) return send(res, 404, "not found\n");
      if (msn === undefined || satisfied(r, msn, part)) return servePlaylist(res, r);

      const w = {
        cid,
        rid,
        msn,
        part,
        timer: setTimeout(() => w.settle("timeout"), 3 * r.targetDuration * 1000),
        settle(outcome) {
          if (!held.delete(w)) return;
          clearTimeout(w.timer);
          if (res.destroyed) return;
          const now = state.connections.get(cid)?.renditions.get(rid);
          if (outcome === "timeout" || !now) return send(res, outcome === "timeout" ? 503 : 404, outcome === "timeout" ? "hold timeout\n" : "not found\n");
          servePlaylist(res, now);
        },
      };
      held.add(w);
      res.on("close", () => {
        if (held.delete(w)) clearTimeout(w.timer);
      });
    } catch (e) {
      log("error", "builder handler failed", { error: e.message });
      if (!res.headersSent) send(res, 500, "internal error\n");
      else res.destroy();
    }
  };

  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: listen.host, port: listen.port }, resolve);
  });
  server.on("error", (e) => log("error", "builder server error", { error: e.message }));

  // ---- the one subscription
  let resolveEnded;
  const ended = new Promise((r) => (resolveEnded = r));
  let subscriptionDone = false;
  let closing = false;
  let subReq;

  const finish = (error) => {
    if (subscriptionDone) return;
    subscriptionDone = true;
    if (error && !closing) log("error", "metadata subscription ended", { error: error.message });
    else if (!closing) log("info", "metadata subscription ended");
    subReq.destroy();
    resolveEnded(error ? { error } : {});
  };

  const handleLine = (line) => {
    const batch = JSON.parse(line);
    if (!Array.isArray(batch)) throw new Error("a line is not a JSON array");
    try {
      for (const m of batch) state = apply(state, m);
    } finally {
      evaluate();
    }
    onBatch?.(batch);
  };

  const body = JSON.stringify(filter);
  const target = new URL(metadataUrl);
  subReq = (target.protocol === "https:" ? https : http).request(
    target,
    { method: "POST", agent: false, headers: { Authorization: `Bearer ${metadataSecret}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } },
    (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(new Error(`subscribe answered ${res.statusCode}`));
      }
      res.setEncoding("utf8");
      let partial = "";
      res.on("data", (chunk) => {
        if (subscriptionDone) return;
        partial += chunk;
        let i;
        while (!subscriptionDone && (i = partial.indexOf("\n")) >= 0) {
          const line = partial.slice(0, i);
          partial = partial.slice(i + 1);
          if (line === "") continue;
          try {
            handleLine(line);
          } catch (e) {
            return finish(e);
          }
        }
      });
      res.on("end", () => finish());
      res.on("error", (e) => finish(e));
      res.on("close", () => finish(res.complete ? undefined : new Error("subscription connection lost")));
    },
  );
  subReq.on("error", (e) => finish(e));
  subReq.end(body);

  return {
    port: server.address().port,
    host: listen.host,
    state: () => state,
    ended,
    heldRequests: () => held.size,
    close: async () => {
      closing = true;
      finish();
      for (const w of [...held]) {
        clearTimeout(w.timer);
        held.delete(w);
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  const v = i === -1 ? undefined : process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? undefined : v;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const configPath = arg("--config");
  if (configPath === undefined) {
    process.stderr.write("usage: node server.mjs --config <file>\n");
    process.exit(1);
  }
  const b = await startPlaylistBuilder(JSON.parse(readFileSync(configPath, "utf8")));
  defaultLog("info", "playlist builder listening", { host: b.host, port: b.port });
  b.ended.then(({ error }) => {
    if (error) process.exit(1);
  });
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => void b.close().then(() => process.exit(0)));
}
