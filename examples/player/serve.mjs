// Example player static server. FOR DEMOS AND MANUAL CHECKS ONLY: no TLS, no caching, serves two fixed files.
//
// Serves  /  (examples/player/index.html)  and  /hls.min.js  (hls.js dist from node_modules).
//
// CLI:  node examples/player/serve.mjs --port 8080 [--host 127.0.0.1]
// Then open  http://127.0.0.1:8080/?src=http://127.0.0.1:<httpPort>/live/<connectionId>/llhls.m3u8

import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const indexPath = fileURLToPath(new URL("./index.html", import.meta.url));
const hlsPath = createRequire(import.meta.url).resolve("hls.js/dist/hls.min.js");

const FILES = {
  "/": [indexPath, "text/html; charset=utf-8"],
  "/index.html": [indexPath, "text/html; charset=utf-8"],
  "/hls.min.js": [hlsPath, "text/javascript; charset=utf-8"],
};

export async function startPlayerServer({ port = 0, host = "127.0.0.1" } = {}) {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const entry = req.method === "GET" || req.method === "HEAD" ? FILES[path] : undefined;
    if (entry === undefined) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found\n");
      return;
    }
    try {
      const body = await readFile(entry[0]);
      res.writeHead(200, { "content-type": entry[1], "content-length": body.length, "cache-control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(500, { "content-type": "text/plain" }).end("internal error\n");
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
  const port = Number(arg("--port") ?? "8080");
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write("usage: node examples/player/serve.mjs --port <n> [--host <addr>]\n");
    process.exit(1);
  }
  const s = await startPlayerServer({ port, host: arg("--host") ?? "127.0.0.1" });
  process.stdout.write(`player server listening on http://${s.host}:${s.port}/\n`);
}
