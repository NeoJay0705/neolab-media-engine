// Example admission hook + lifecycle-event backend (R4.7, P2 design section 9).
// FOR TESTS AND DEMOS ONLY: not hardened, no TLS, no rate limiting, keys live in a static JSON file, the connection
// table lives in memory, and the takeover policy below is an example of business logic, not a recommendation.
//
// Hook contract (see the P1 design, section 4):
//   POST <any path except /events>   Authorization: Bearer <secret>
//   body  { connectionId, nodeId, bootId, app, streamKey, remoteAddress }
//   200   { allow: true, streamId[, transcode][, record] }   when streamKey is in the allow list; `transcode` (P9, R4.6) is the
//         entry's ladder [{ height, bitrate, maxFrameRate }] when the allow file gives one; `record` (P10, R4.9) is the
//         entry's boolean when the allow file gives one (the engine rejects a non-boolean with hook_invalid)
//   200   { allow: false }            otherwise
//   401   when the Authorization header is missing or wrong
//
// Events (P2 design, sections 4 and 9):
//   POST /events   Authorization: Bearer <secret>   body { events: [...] }   (limit 512 KiB)
//   Keeps a table of active connections (connectionId -> { nodeId, bootId, connectionId, streamId }). A seq gap makes it
//   call GET /v1/connections on that node (Authorization: Bearer <controlSecret>) and replace that node's entries.
//   The response is sent after the batch is fully processed; a failed reconciliation answers 500 so the engine
//   retries the batch (already processed seqs are ignored).
//
// Takeover (only when config.takeover is set): a publish of a stream that the table shows as active on a node
//   asks that node: 404 -> allow; lastMediaAt ?? startedAt older than staleMs -> terminate (204/404) -> allow;
//   otherwise, or on any failure -> deny (fail closed).
//
// CLI:  node examples/hook-server/server.mjs --config examples/hook-server/allow.example.json --port 9000
// Config file: { "secret": "...", "keys": { "<streamKey>": "<streamId>" | { "streamId": "...", "transcode": [{ "height": 720, "bitrate": 2500000, "maxFrameRate": 30 }], "record": true } },
//                "controlSecret": "...", "takeover": { "staleMs": 5000 } }
// The ladder is passed through as given (the engine validates it: even height 144-4320, bitrate 100000-50000000, maxFrameRate 1-120, at most 8 entries).

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_EVENTS_BODY_BYTES = 512 * 1024;
const CONTROL_TIMEOUT_MS = 2000;

function secretMatches(header, secret) {
  const expected = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(typeof header === "string" ? header : "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * @param {{ secret: string, keys: Record<string, string | { streamId: string, transcode?: unknown[], record?: boolean }>, port?: number, host?: string,
 *           controlSecret?: string, takeover?: { staleMs: number },
 *           onRequest?: (info: { headers: import("node:http").IncomingHttpHeaders, body: unknown }) => void }} opts
 * @returns {Promise<{ port: number, host: string, close: () => Promise<void>,
 *           table: () => Array<{ nodeId: string, bootId: string, connectionId: string, streamId: string }>,
 *           reconciliations: () => number, lastSeq: (nodeId: string, bootId: string) => number | undefined }>}
 */
export async function startHookServer({ secret, keys, port = 0, host = "127.0.0.1", controlSecret, takeover, onRequest }) {
  /** connectionId -> { nodeId, bootId, connectionId, streamId } */
  const active = new Map();
  /** `${nodeId}\n${bootId}` -> last processed seq */
  const lastSeq = new Map();
  /** `${nodeId}\n${bootId}` -> endpoints from node_up */
  const endpointsOf = new Map();
  /** nodeId -> latest bootId seen in a node_up */
  const latestBoot = new Map();
  let reconciliations = 0;
  /** Event batches are processed one at a time, in arrival order. */
  let eventsChain = Promise.resolve();
  /** streamId -> tail of the hook decisions for that stream (so two concurrent publishes cannot both pass). */
  const streamChains = new Map();

  const nodeKey = (nodeId, bootId) => `${nodeId}\n${bootId}`;

  async function controlCall(endpoints, method, path) {
    if (controlSecret === undefined || typeof endpoints?.control !== "string") throw new Error("no control access");
    const res = await fetch(new URL(path, endpoints.control), {
      method,
      headers: { Authorization: `Bearer ${controlSecret}` },
      redirect: "manual",
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    });
    const text = await res.text();
    let json;
    if (text !== "") {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return { status: res.status, json };
  }

  async function reconcile(nodeId, bootId) {
    const r = await controlCall(endpointsOf.get(nodeKey(nodeId, bootId)), "GET", "/v1/connections");
    if (r.status !== 200 || !isObj(r.json) || !Array.isArray(r.json.connections)) throw new Error(`reconcile status ${r.status}`);
    for (const [id, e] of active) if (e.nodeId === nodeId) active.delete(id);
    for (const c of r.json.connections) {
      if (!isObj(c) || typeof c.connectionId !== "string" || typeof c.streamId !== "string") continue; // streamId null: not admitted
      active.set(c.connectionId, { nodeId, bootId: typeof r.json.bootId === "string" ? r.json.bootId : bootId, connectionId: c.connectionId, streamId: c.streamId });
    }
    reconciliations++;
  }

  async function applyEvent(ev) {
    if (!isObj(ev) || typeof ev.nodeId !== "string" || typeof ev.bootId !== "string" || !Number.isInteger(ev.seq) || typeof ev.type !== "string") return;
    const k = nodeKey(ev.nodeId, ev.bootId);
    const last = lastSeq.get(k) ?? 0;
    if (ev.seq <= last) return;
    if (ev.type === "node_up" && isObj(ev.endpoints)) {
      endpointsOf.set(k, ev.endpoints);
      const prev = latestBoot.get(ev.nodeId);
      if (prev !== ev.bootId) {
        for (const [id, e] of active) if (e.nodeId === ev.nodeId && e.bootId !== ev.bootId) active.delete(id);
        latestBoot.set(ev.nodeId, ev.bootId);
      }
    }
    if (ev.seq > last + 1 && endpointsOf.has(k)) {
      // The gap event is not recorded as processed if the reconciliation fails, so a retried batch hits the gap again.
      await reconcile(ev.nodeId, ev.bootId);
    }
    lastSeq.set(k, ev.seq);
    if (typeof ev.connectionId !== "string") return;
    if (ev.type === "ready" && typeof ev.streamId === "string") {
      active.set(ev.connectionId, { nodeId: ev.nodeId, bootId: ev.bootId, connectionId: ev.connectionId, streamId: ev.streamId });
    } else if (ev.type === "closed") {
      active.delete(ev.connectionId);
    }
  }

  async function handleEvents(req, res) {
    let body;
    try {
      body = JSON.parse(await readBody(req, MAX_EVENTS_BODY_BYTES));
    } catch {
      return send(res, 400, { error: "invalid body" });
    }
    if (!isObj(body) || !Array.isArray(body.events)) return send(res, 400, { error: "invalid body" });
    onRequest?.({ headers: req.headers, body });
    const run = eventsChain.then(async () => {
      for (const ev of body.events) await applyEvent(ev);
    });
    eventsChain = run.catch(() => undefined);
    try {
      await run;
    } catch {
      return send(res, 500, { error: "reconcile failed" });
    }
    return send(res, 200, {});
  }

  /** Returns true when the stream may be published (the old holder is gone), false to deny. */
  async function takeoverAllows(streamId) {
    for (const old of [...active.values()].filter((e) => e.streamId === streamId)) {
      const endpoints = endpointsOf.get(nodeKey(old.nodeId, old.bootId));
      try {
        const id = encodeURIComponent(old.connectionId);
        const q = await controlCall(endpoints, "GET", `/v1/connections/${id}`);
        if (q.status === 404) {
          active.delete(old.connectionId);
          continue;
        }
        if (q.status !== 200 || !isObj(q.json) || !isObj(q.json.connection)) return false;
        const c = q.json.connection;
        const at = c.lastMediaAt ?? c.startedAt;
        if (!Number.isFinite(at) || Date.now() - at <= takeover.staleMs) return false;
        const t = await controlCall(endpoints, "POST", `/v1/connections/${id}/terminate`);
        if (t.status !== 204 && t.status !== 404) return false;
        active.delete(old.connectionId);
      } catch {
        return false;
      }
    }
    return true;
  }

  async function decide(body) {
    const key = isObj(body) ? body.streamKey : undefined;
    if (typeof key !== "string" || !Object.hasOwn(keys, key)) return { allow: false };
    const entry = keys[key];
    const streamId = typeof entry === "string" ? entry : entry.streamId;
    const transcode = isObj(entry) && Array.isArray(entry.transcode) ? entry.transcode : undefined;
    const record = isObj(entry) && Object.hasOwn(entry, "record") ? entry.record : undefined;
    const admit = () => {
      if (typeof body.connectionId === "string" && typeof body.nodeId === "string") {
        active.set(body.connectionId, { nodeId: body.nodeId, bootId: String(body.bootId), connectionId: body.connectionId, streamId });
      }
      return { allow: true, streamId, ...(transcode === undefined ? {} : { transcode }), ...(record === undefined ? {} : { record }) };
    };
    if (takeover === undefined) return admit();
    const prev = streamChains.get(streamId) ?? Promise.resolve();
    const run = prev.then(async () => {
      if (!(await takeoverAllows(streamId))) return { allow: false };
      return admit();
    });
    const tail = run.catch(() => undefined);
    streamChains.set(streamId, tail);
    void tail.then(() => {
      if (streamChains.get(streamId) === tail) streamChains.delete(streamId);
    });
    return run;
  }

  const server = createServer(async (req, res) => {
    try {
      if (!secretMatches(req.headers.authorization, secret)) return send(res, 401, { error: "unauthorized" });
      if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
      if (new URL(req.url ?? "/", "http://x").pathname === "/events") return await handleEvents(req, res);
      let body;
      try {
        body = JSON.parse(await readBody(req, MAX_BODY_BYTES));
      } catch {
        return send(res, 400, { error: "invalid body" });
      }
      onRequest?.({ headers: req.headers, body });
      return send(res, 200, await decide(body));
    } catch {
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port, host }, resolve);
  });
  return {
    port: server.address().port,
    host,
    table: () => [...active.values()].map((e) => ({ ...e })),
    reconciliations: () => reconciliations,
    lastSeq: (nodeId, bootId) => lastSeq.get(nodeKey(nodeId, bootId)),
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  const v = i === -1 ? undefined : process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? undefined : v;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const configPath = arg("--config");
  const port = Number(arg("--port") ?? "9000");
  if (configPath === undefined || !Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write("usage: node server.mjs --config <file> [--port <n>]\n");
    process.exit(1);
  }
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  const h = await startHookServer({ secret: cfg.secret, keys: cfg.keys, controlSecret: cfg.controlSecret, takeover: cfg.takeover, port, host: arg("--host") ?? "127.0.0.1" });
  process.stdout.write(`hook server listening on ${h.host}:${h.port}\n`);
}
