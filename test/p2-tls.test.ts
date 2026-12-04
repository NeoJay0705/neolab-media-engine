import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { ffprobe, writeBuf, attr } from "./helpers/e2e.js";
import { HOOK_SECRET, killChildren, STREAM_KEY, waitFor } from "./helpers/harness.js";
import { engineCmd } from "./helpers/engine-cmd.js";

/** Process-level tests of dist/main.js: transport security (design §10: V8, V9, V10 certificate part). */

const CONTROL_SECRET = "CONTROLSECRET-tls-5b2d";
const SHIELD_SECRET = "SHIELDSECRET-tls-9a4f";
const ADVERTISE = { mediaUrl: "https://media.test", controlUrl: "http://control.test:8090" };

const dir = mkdtempSync(join(tmpdir(), "p2-tls-"));
const certPath = join(dir, "cert.pem");
const keyPath = join(dir, "key.pem");
const badKeyPath = join(dir, "bad-key.pem");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

beforeAll(() => {
  const r = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`openssl failed: ${r.stderr}`);
  writeFileSync(badKeyPath, "-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----\n");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Receiver {
  url: string;
  requests: Array<{ headers: http.IncomingHttpHeaders; body: string }>;
  events(): Array<{ type: string; connectionId?: string; [k: string]: unknown }>;
  close(): Promise<void>;
}

async function startReceiver(): Promise<Receiver> {
  const requests: Receiver["requests"] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      requests.push({ headers: req.headers, body });
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`,
    requests,
    events: () => requests.flatMap((r) => (JSON.parse(r.body) as { events: Array<{ type: string }> }).events),
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

const children = new Set<ChildProcess>();
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await killChildren();
  for (const c of children) c.kill("SIGKILL");
  children.clear();
  for (const f of closers.splice(0)) await f();
});

interface Node {
  proc: ChildProcess;
  out(): Record<string, unknown>[];
  all(): string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnNode(config: Record<string, unknown>): Node {
  const cfg = join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(cfg, JSON.stringify({ nodeId: "node-tls", rtmp: { host: "127.0.0.1", port: 0 }, metrics: { host: "127.0.0.1", port: 0 }, ...config }));
  const proc = spawn(...engineCmd("--config", cfg), { stdio: ["ignore", "pipe", "pipe"] });
  children.add(proc);
  let out = "";
  let err = "";
  proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
  proc.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  return {
    proc,
    out: () => out.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>),
    all: () => out + err,
    exit: new Promise((resolve) => proc.on("close", (code, signal) => resolve({ code, signal }))),
  };
}

const baseConfig = (receiver: Receiver, extra: Record<string, unknown>): Record<string, unknown> => ({
  hook: { url: "http://127.0.0.1:1/hook", secret: HOOK_SECRET, timeoutMs: 3000 },
  control: { host: "127.0.0.1", port: 0, secret: CONTROL_SECRET },
  metadata: { secret: "METADATASECRET-tls" },
  events: { url: receiver.url },
  advertise: ADVERTISE,
  shutdown: { flushTimeoutMs: 1000 },
  ...extra,
});

interface HttpsRes {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** HTTPS request that verifies the server against the generated certificate. */
function request(port: number, method: string, path: string, authorization?: string): Promise<HttpsRes> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: "127.0.0.1", port, method, path, ca: readFileSync(certPath), headers: authorization === undefined ? {} : { Authorization: authorization }, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("V8 + V9 RTMPS, HTTPS and the Shield credential in one process", () => {
  it("V8: ffmpeg publishes over rtmps:// and the HTTPS output plays; V9: Shield credential on the HTTPS listener", async () => {
    const receiver = await startReceiver();
    closers.push(() => receiver.close());
    let hookCalls = 0;
    const hook = await startHookServer({ secret: HOOK_SECRET, keys: { [STREAM_KEY]: "stream-tls" }, port: 0, host: "127.0.0.1", onRequest: () => void hookCalls++ });
    closers.push(() => hook.close());
    const node = spawnNode(
      baseConfig(receiver, {
        hook: { url: `http://127.0.0.1:${hook.port}/`, secret: HOOK_SECRET, timeoutMs: 3000 },
        rtmps: { host: "127.0.0.1", port: 0, certPath, keyPath },
        http: { host: "127.0.0.1", port: 0, shieldSecret: SHIELD_SECRET, tls: { certPath, keyPath } },
      }),
    );
    const find = async (msg: string): Promise<number> => (await waitFor(() => node.out().find((l) => l.msg === msg), 10000, msg)).port as number;
    const mediaPort = await find("http listening");
    const controlPort = await find("control listening");
    const rtmpPort = await find("rtmp listening");
    const rtmpsPort = await find("rtmps listening");
    expect(new Set([mediaPort, controlPort, rtmpPort, rtmpsPort]).size).toBe(4);
    expect(node.out().filter((l) => l.level === "warn" && String(l.msg).includes("Shield"))).toHaveLength(0);

    // ---- V8: publish over RTMPS
    const ff = spawn(
      "ffmpeg",
      ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30", "-f", "lavfi", "-i", "sine=frequency=440",
        "-c:v", "libx264", "-preset", "ultrafast", "-g", "60", "-sc_threshold", "0", "-c:a", "aac", "-tls_verify", "0", "-f", "flv", `rtmps://127.0.0.1:${rtmpsPort}/live/${STREAM_KEY}`],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    children.add(ff);
    let ffErr = "";
    ff.stderr!.on("data", (d: Buffer) => (ffErr += d.toString()));

    const ready = await waitFor(() => receiver.events().find((e) => e.type === "ready"), 20000, `ready event; ffmpeg: ${ffErr}`);
    const id = ready.connectionId as string;
    expect(ready.streamId).toBe("stream-tls");
    expect(hookCalls).toBe(1);

    const auth = `Bearer ${SHIELD_SECRET}`;
    const list = await fetch(`http://127.0.0.1:${controlPort}/v1/connections`, { headers: { Authorization: `Bearer ${CONTROL_SECRET}` } });
    expect(list.status).toBe(200);
    const body = (await list.json()) as { connections: Array<{ connectionId: string; streamId: string }> };
    expect(body.connections.map((c) => c.connectionId)).toEqual([id]);

    const playlistUrl = `/live/${id}/llhls.m3u8`;
    let text = "";
    for (const start = Date.now(); ; await sleep(100)) {
      const r = await request(mediaPort, "GET", playlistUrl, auth);
      text = r.body.toString("utf8");
      if (r.status === 200 && text.includes("#EXT-X-PART:") && text.includes("#EXT-X-MAP:")) break;
      if (Date.now() - start > 20000) throw new Error(`playlist never had a part: ${r.status}\n${text}`);
    }
    const fetchOk = async (name: string): Promise<Buffer> => {
      const r = await request(mediaPort, "GET", `/live/${id}/${name}`, auth);
      expect(r.status, name).toBe(200);
      return r.body;
    };
    const init = await fetchOk(attr(text, /#EXT-X-MAP:URI="([^"]+)"/));
    const part = await fetchOk(attr(text, /#EXT-X-PART:[^\n]*URI="([^"]+)"/));
    const file = join(dir, "rtmps-part.mp4");
    writeBuf(file, init, part);
    const probe = ffprobe(file);
    expect(probe.streams.find((s) => s.codec_type === "video")!.codec_tag_string).toBe("avc1");
    expect(probe.streams.find((s) => s.codec_type === "audio")!.codec_tag_string).toBe("mp4a");

    // ---- V9: Shield credential
    for (const [label, method, a] of [
      ["no credential", "GET", undefined],
      ["wrong bearer", "GET", "Bearer wrong-secret"],
      ["secret without scheme", "GET", SHIELD_SECRET],
      ["secret with a suffix", "GET", `${auth}x`],
      ["non-GET without credential", "POST", undefined],
    ] as const) {
      const r = await request(mediaPort, method, playlistUrl, a);
      expect(r.status, label).toBe(401);
      expect(r.headers["cache-control"], label).toBe("no-store");
    }
    const ok = await request(mediaPort, "GET", playlistUrl, auth);
    expect(ok.status).toBe(200);
    expect(ok.headers["content-type"]).toBe("application/vnd.apple.mpegurl");
    // A correct credential does not bypass the method check or routing.
    expect((await request(mediaPort, "POST", playlistUrl, auth)).status).toBe(405);
    expect((await request(mediaPort, "GET", "/nope", auth)).status).toBe(404);
    // Unknown path without credential: 401 (checked before routing).
    expect((await request(mediaPort, "GET", "/nope")).status).toBe(401);
    // Cleartext HTTP is not served on the media port.
    await expect(fetch(`http://127.0.0.1:${mediaPort}${playlistUrl}`, { headers: { Authorization: auth } })).rejects.toThrow();

    expect(node.all()).not.toContain(SHIELD_SECRET);
    expect(node.all()).not.toContain(CONTROL_SECRET);
    ff.kill("SIGINT");
    node.proc.kill("SIGTERM");
    expect((await node.exit).code).toBe(0);
    expect(node.all()).not.toContain(SHIELD_SECRET);
  }, 90000);

  it("V9: without http.shieldSecret one warning says the Shield credential check is disabled; requests need no credential", async () => {
    const receiver = await startReceiver();
    closers.push(() => receiver.close());
    const node = spawnNode(baseConfig(receiver, { http: { host: "127.0.0.1", port: 0 } }));
    const media = (await waitFor(() => node.out().find((l) => l.msg === "http listening"), 10000, "http listening")).port as number;
    const warns = node.out().filter((l) => l.level === "warn");
    expect(warns).toHaveLength(1);
    expect(String(warns[0]!.msg)).toMatch(/Shield credential check is disabled/);
    expect((await fetch(`http://127.0.0.1:${media}/live/x/llhls.m3u8`)).status).toBe(404);
    node.proc.kill("SIGTERM");
    expect((await node.exit).code).toBe(0);
  }, 30000);
});

describe("RTMPS shutdown (design §6.2 step 4)", () => {
  it("a socket still in the TLS handshake is destroyed at SIGTERM and the process exits 0 promptly", async () => {
    const receiver = await startReceiver();
    closers.push(() => receiver.close());
    const node = spawnNode(baseConfig(receiver, { http: { host: "127.0.0.1", port: 0 }, rtmps: { host: "127.0.0.1", port: 0, certPath, keyPath } }));
    const port = (await waitFor(() => node.out().find((l) => l.msg === "rtmps listening"), 10000, "rtmps listening")).port as number;
    const sock = net.connect(port, "127.0.0.1"); // never sends a ClientHello
    let closed = false;
    sock.on("close", () => (closed = true));
    sock.on("error", () => {});
    await new Promise((r) => sock.once("connect", r));
    await sleep(200);
    const t0 = Date.now();
    node.proc.kill("SIGTERM");
    expect((await node.exit).code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(3000);
    await waitFor(() => closed, 2000, "handshake socket closed");
  }, 30000);
});

describe("HTTPS media listener shutdown (design §6.2 step 4, R9.4)", () => {
  it("a raw TCP socket on the HTTPS media port that never sends a ClientHello is destroyed at SIGTERM and the process exits 0 promptly", async () => {
    const receiver = await startReceiver();
    closers.push(() => receiver.close());
    const node = spawnNode(baseConfig(receiver, { http: { host: "127.0.0.1", port: 0, tls: { certPath, keyPath } } }));
    const port = (await waitFor(() => node.out().find((l) => l.msg === "http listening"), 10000, "http listening")).port as number;
    const sock = net.connect(port, "127.0.0.1"); // never sends a ClientHello
    let closed = false;
    sock.on("close", () => (closed = true));
    sock.on("error", () => {});
    await new Promise((r) => sock.once("connect", r));
    await sleep(200);
    const t0 = Date.now();
    node.proc.kill("SIGTERM");
    expect((await node.exit).code).toBe(0);
    const elapsed = Date.now() - t0;
    console.log(`HTTPS handshake-socket shutdown exit time: ${elapsed} ms`);
    expect(elapsed).toBeLessThan(3000);
    await waitFor(() => closed, 2000, "handshake socket closed");
  }, 30000);
});

describe("V10 certificate failures exit with code 1 before node_up", () => {
  it("V10: http.tls.certPath pointing to a missing file -> exit 1, the receiver gets no request", async () => {
    const receiver = await startReceiver();
    closers.push(() => receiver.close());
    const node = spawnNode(baseConfig(receiver, { http: { host: "127.0.0.1", port: 0, tls: { certPath: join(dir, "missing.pem"), keyPath } } }));
    expect((await node.exit).code).toBe(1);
    await sleep(700);
    expect(receiver.requests).toHaveLength(0);
    expect(node.out().some((l) => l.msg === "http listening")).toBe(false);
  }, 30000);

  it("V10: rtmps.keyPath pointing to a file with invalid content -> exit 1, the receiver gets no request", async () => {
    const receiver = await startReceiver();
    closers.push(() => receiver.close());
    const node = spawnNode(baseConfig(receiver, { http: { host: "127.0.0.1", port: 0 }, rtmps: { host: "127.0.0.1", port: 0, certPath, keyPath: badKeyPath } }));
    expect((await node.exit).code).toBe(1);
    await sleep(700);
    expect(receiver.requests).toHaveLength(0);
    expect(node.all()).toMatch(/not a valid private key/);
  }, 30000);
});
