// Example admission hook server (R4.7).
// FOR TESTS AND DEMOS ONLY: not hardened, no TLS, no rate limiting, keys live in a static JSON file.
//
// Contract (see the P1 design, section 4):
//   POST <any path>   Authorization: Bearer <secret>
//   body  { connectionId, nodeId, bootId, app, streamKey, remoteAddress }
//   200   { allow: true, streamId }   when streamKey is in the allow list
//   200   { allow: false }            otherwise
//   401   when the Authorization header is missing or wrong
//
// CLI:  node examples/hook-server/server.mjs --config examples/hook-server/allow.example.json --port 9000
// Config file: { "secret": "...", "keys": { "<streamKey>": "<streamId>" } }

import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

const MAX_BODY_BYTES = 64 * 1024;

function secretMatches(header, secret) {
  const expected = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(typeof header === "string" ? header : "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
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

/**
 * @param {{ secret: string, keys: Record<string, string>, port?: number, host?: string,
 *           onRequest?: (info: { headers: import("node:http").IncomingHttpHeaders, body: unknown }) => void }} opts
 * @returns {Promise<{ port: number, host: string, close: () => Promise<void> }>}
 */
export async function startHookServer({ secret, keys, port = 0, host = "127.0.0.1", onRequest }) {
  const server = createServer(async (req, res) => {
    try {
      if (!secretMatches(req.headers.authorization, secret)) return send(res, 401, { error: "unauthorized" });
      if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { error: "invalid body" });
      }
      onRequest?.({ headers: req.headers, body });
      const key = body !== null && typeof body === "object" ? body.streamKey : undefined;
      if (typeof key === "string" && Object.hasOwn(keys, key)) return send(res, 200, { allow: true, streamId: keys[key] });
      return send(res, 200, { allow: false });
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
  const h = await startHookServer({ secret: cfg.secret, keys: cfg.keys, port, host: arg("--host") ?? "127.0.0.1" });
  process.stdout.write(`hook server listening on ${h.host}:${h.port}\n`);
}
