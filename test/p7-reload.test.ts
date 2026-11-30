import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { spawnFfmpeg, startStubHook, STREAM_KEY, waitFor } from "./helpers/harness.js";
import { Subscriber } from "./helpers/metadata.js";
import { parseProm } from "./helpers/prom.js";
import { cleanupProcesses, closers, dir, sleep, spawnNode, type Node } from "./helpers/process.js";

/** Process test of dist/main.js for P7 (design §6 V4): credential reload on SIGHUP (R9.7, R10.6 P7 row). */

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(cleanupProcesses);

const CTRL = { old: "CTRLSECRET-old-3f9a1c", new: "CTRLSECRET-new-7b21de", third: "CTRLSECRET-third-c04e55" };
const SHIELD = { old: "SHIELDSECRET-old-81d2aa", new: "SHIELDSECRET-new-5e60f3" };
const META = { old: "METASECRET-old-49b7c0", new: "METASECRET-new-d8132e" };
const HOOK = { old: "HOOKSECRET-old-a5c19b", new: "HOOKSECRET-new-0e7f64" };
const KEY2 = "KEY2-also-secret-77aa";
const CORRUPT_MARKER = "CORRUPT-CERT-MARKER-5513";
const ALL_SECRETS = [...Object.values(CTRL), ...Object.values(SHIELD), ...Object.values(META), ...Object.values(HOOK), CORRUPT_MARKER];

interface Pair {
  cert: string;
  key: string;
}
function genPair(name: string): Pair {
  const d = join(dir, "pairs", name);
  mkdirSync(d, { recursive: true });
  const cert = join(d, "cert.pem");
  const key = join(d, "key.pem");
  const r = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", `/CN=127.0.0.1`, "-addext", "subjectAltName=IP:127.0.0.1"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`openssl failed: ${r.stderr}`);
  return { cert, key };
}
const fingerprintOf = (certPath: string): string => new X509Certificate(readFileSync(certPath)).fingerprint256;

/** The fingerprint of the certificate a new TLS handshake on `port` presents. */
function handshake(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      const fp = s.getPeerCertificate().fingerprint256;
      s.end();
      resolve(fp);
    });
    s.on("error", reject);
  });
}

interface Recv {
  url: string;
  failing: boolean;
  requests: Array<{ authorization: string | undefined; status: number; events: Array<{ type: string; seq: number; connectionId?: string }> }>;
  close(): Promise<void>;
}
async function startFailingReceiver(): Promise<Recv> {
  const recv: Recv = { url: "", failing: true, requests: [], close: async () => {} };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      const status = recv.failing ? 500 : 200;
      recv.requests.push({ authorization: req.headers.authorization, status, events: (JSON.parse(body) as { events: Recv["requests"][number]["events"] }).events });
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  recv.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
  recv.close = () =>
    new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  return recv;
}

interface Res {
  status: number;
  body: string;
  reusedSocket: boolean;
  peer: string | undefined;
  socket: unknown;
}
/** HTTPS GET with a Shield bearer token. Without `agent` a fresh connection is used and the certificate is not verified. */
function get(port: number, path: string, token: string, agent?: https.Agent): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port, path, method: "GET", headers: { Authorization: `Bearer ${token}` }, ...(agent === undefined ? { agent: false, rejectUnauthorized: false } : { agent }) }, (res) => {
      const chunks: Buffer[] = [];
      const socket = res.socket as tls.TLSSocket; // the socket is detached from `res` at its end
      const peer = socket.getPeerCertificate().fingerprint256;
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString("utf8"), reusedSocket: req.reusedSocket, peer, socket }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("V4 credential reload in the dist/main.js process", () => {
  it("V4: SIGHUP rotates inbound secrets, hook.secret and both certificates without touching open connections; all-or-nothing on a corrupt certificate", async () => {
    const recv = await startFailingReceiver();
    closers.push(() => recv.close());
    const hookSeen: Array<string | undefined> = [];
    const hook = await startStubHook((req, res, body) => {
      hookSeen.push(req.headers.authorization);
      const key = (JSON.parse(body) as { streamKey: string }).streamKey;
      const ok = req.headers.authorization === `Bearer ${HOOK.old}` || req.headers.authorization === `Bearer ${HOOK.new}`;
      res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" }).end(JSON.stringify(ok ? { allow: true, streamId: key === STREAM_KEY ? "stream-p7" : "stream-p7b" } : { error: "unauthorized" }));
    });
    closers.push(() => hook.close());

    // Certificates: live paths hold the first pair; the other pairs are copied over them at the reloads.
    const httpPairs = [genPair("http1"), genPair("http2")];
    const rtmpsPairs = [genPair("rtmps1"), genPair("rtmps2"), genPair("rtmps3")];
    const live = { httpCert: join(dir, "http-cert.pem"), httpKey: join(dir, "http-key.pem"), rtmpsCert: join(dir, "rtmps-cert.pem"), rtmpsKey: join(dir, "rtmps-key.pem") };
    const put = (h: Pair, r: Pair): void => {
      copyFileSync(h.cert, live.httpCert);
      copyFileSync(h.key, live.httpKey);
      copyFileSync(r.cert, live.rtmpsCert);
      copyFileSync(r.key, live.rtmpsKey);
    };
    put(httpPairs[0]!, rtmpsPairs[0]!);
    const fpHttp = httpPairs.map((p) => fingerprintOf(p.cert));
    const fpRtmps = rtmpsPairs.map((p) => fingerprintOf(p.cert));
    expect(new Set([...fpHttp, ...fpRtmps]).size).toBe(5);

    const cfgPath = join(dir, "p7-config.json");
    const writeCfg = (o: { control: string | string[]; shield: string | string[]; meta: string | string[]; hook: string }): void =>
      writeFileSync(
        cfgPath,
        JSON.stringify({
          nodeId: "node-p7",
          rtmp: { host: "127.0.0.1", port: 0 },
          rtmps: { host: "127.0.0.1", port: 0, certPath: live.rtmpsCert, keyPath: live.rtmpsKey },
          http: { host: "127.0.0.1", port: 0, shieldSecret: o.shield, tls: { certPath: live.httpCert, keyPath: live.httpKey } },
          metrics: { host: "127.0.0.1", port: 0 },
          hook: { url: hook.url, secret: o.hook, timeoutMs: 3000 },
          control: { host: "127.0.0.1", port: 0, secret: o.control },
          metadata: { secret: o.meta },
          events: { url: recv.url },
          advertise: { mediaUrl: "https://media.test", controlUrl: "http://control.test:8090" },
          shutdown: { flushTimeoutMs: 1000 },
        }),
      );
    // Before the reload: the single-string form of every secret.
    writeCfg({ control: CTRL.old, shield: SHIELD.old, meta: META.old, hook: HOOK.old });

    const node: Node = spawnNode(cfgPath);
    const port = async (msg: string): Promise<number> => (await waitFor(() => node.out().find((l) => l.msg === msg), 10000, msg)).port as number;
    const mediaPort = await port("http listening");
    const controlPort = await port("control listening");
    const metricsPort = await port("metrics listening");
    const rtmpsPort = await port("rtmps listening");
    node.control = controlPort;

    const metric = async (result: string): Promise<number | undefined> => parseProm(await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text()).get("engine_config_reloads_total", { result });
    const reloads = (): Array<Record<string, unknown>> => node.out().filter((l) => l.msg === "config reloaded" || l.msg === "config reload failed");
    const reload = async (what: string): Promise<Record<string, unknown>> => {
      const n = reloads().length;
      node.proc.kill("SIGHUP");
      return waitFor(() => reloads()[n], 10000, `${what}: reload log line`);
    };

    // Initial certificates.
    expect(await handshake(mediaPort)).toBe(fpHttp[0]);
    expect(await handshake(rtmpsPort)).toBe(fpRtmps[0]);

    // ---- Before the reload: 1. RTMPS publish (produces parts)
    const ff = spawnFfmpeg(rtmpsPort, STREAM_KEY, [], { rtmps: true });
    let ffExited = false;
    void ff.exit.then(() => (ffExited = true));
    const poll = async <T>(fn: () => Promise<T | undefined>, label: string, ms = 20000): Promise<T> => {
      for (const start = Date.now(); ; await sleep(100)) {
        const v = await fn();
        if (v !== undefined) return v;
        if (Date.now() - start > ms) throw new Error(`timeout waiting for ${label}; ffmpeg: ${ff.stderr()}`);
      }
    };
    const connectionId = await poll(async () => ((await node.api("GET", "/v1/connections", { token: CTRL.old })).json as { connections: Array<{ connectionId: string }> }).connections[0]?.connectionId, "connection");
    const playlist = `/live/${connectionId}/llhls.m3u8`;
    await poll(async () => {
      const r = await get(mediaPort, playlist, SHIELD.old);
      return r.status === 200 && r.body.includes("#EXT-X-PART:") ? true : undefined;
    }, "playlist with a part");

    // 3. Metadata subscription (single-string secret, old value).
    const sub = await Subscriber.open(controlPort, { streamIds: ["stream-p7"] }, { token: META.old });
    expect(sub.status).toBe(200);
    await sub.waitFor(() => sub.snapshotEnded() && sub.ofType("part").length > 0, 10000, "subscription with a part");

    // The receiver fails: node_up and ready are queued and retried with the old hook secret.
    await waitFor(() => recv.requests.length >= 1, 10000, "a failed event delivery");
    expect(recv.requests.every((r) => r.status === 500 && r.authorization === `Bearer ${HOOK.old}`)).toBe(true);
    const queuedBefore = new Set(recv.requests.flatMap((r) => r.events.map((e) => e.seq)));
    expect(queuedBefore.size).toBeGreaterThan(0);

    // ---- 2. HTTPS keep-alive connection: one request done on it (right before the reload: the server's idle timeout is 5 s)
    const agent = new https.Agent({ keepAlive: true, maxSockets: 1, ca: readFileSync(httpPairs[0]!.cert) });
    closers.push(async () => agent.destroy());
    const k1 = await get(mediaPort, playlist, SHIELD.old, agent);
    expect(k1.status).toBe(200);
    expect(k1.reusedSocket).toBe(false);
    expect(k1.peer).toBe(fpHttp[0]);
    const partsBefore = sub.ofType("part").length;

    // ---- Reload 1: old + new inbound values, new hook.secret, new certificates at the same paths
    writeCfg({ control: [CTRL.old, CTRL.new], shield: [SHIELD.old, SHIELD.new], meta: [META.old, META.new], hook: HOOK.new });
    put(httpPairs[1]!, rtmpsPairs[1]!);
    const r1 = await reload("reload 1");
    expect(r1.msg).toBe("config reloaded");
    expect(r1.result).toBe("success");
    expect(r1.ignored).toEqual([]);
    expect(r1.level).toBe("info");

    // New handshakes present the new certificates
    expect(await handshake(mediaPort)).toBe(fpHttp[1]);
    expect(await handshake(rtmpsPort)).toBe(fpRtmps[1]);
    // The keep-alive socket is still open and serves another request (reusedSocket true) on the old certificate's session
    const k2 = await get(mediaPort, playlist, SHIELD.old, agent);
    expect(k2.status).toBe(200);
    expect(k2.reusedSocket).toBe(true);
    expect(k2.socket).toBe(k1.socket);
    expect(k2.peer).toBe(fpHttp[0]);
    expect(await metric("success")).toBe(1);

    // Publish and subscription continue: new parts arrive on the subscription; ffmpeg is alive; no closed event
    await sub.waitFor(() => sub.ofType("part").length >= partsBefore + 3, 15000, "new parts on the open subscription after the reload");
    expect(sub.error).toBeUndefined();
    expect(sub.closed).toBe(false);
    expect(ffExited).toBe(false);
    expect(sub.ofType("closed")).toHaveLength(0);
    const pl = await get(mediaPort, playlist, SHIELD.new);
    expect(pl.status).toBe(200);
    expect(pl.body).toContain("#EXT-X-PART:");

    // Old and new inbound values both accepted on control, Shield and metadata
    for (const t of [CTRL.old, CTRL.new]) expect((await node.api("GET", "/v1/connections", { token: t })).status, `control ${t}`).toBe(200);
    expect((await node.api("GET", "/v1/connections", { token: "wrong" })).status).toBe(401);
    for (const t of [SHIELD.old, SHIELD.new]) expect((await get(mediaPort, playlist, t)).status, `shield ${t}`).toBe(200);
    expect((await get(mediaPort, playlist, "wrong")).status).toBe(401);
    const probe = async (token: string): Promise<number> => {
      const s = await Subscriber.open(controlPort, { streamIds: ["stream-p7"] }, { token });
      s.destroy();
      return s.status;
    };
    for (const t of [META.old, META.new]) expect(await probe(t), `metadata ${t}`).toBe(200);
    expect(await probe("wrong")).toBe(401);

    // The next admission hook call (a new publish over RTMPS, new certificate) carries the new hook.secret
    expect(hookSeen).toEqual([`Bearer ${HOOK.old}`]);
    const ff2 = spawnFfmpeg(rtmpsPort, KEY2, [], { rtmps: true });
    await waitFor(() => hookSeen.length >= 2, 20000, `second admission hook call; ffmpeg: ${ff2.stderr()}`);
    expect(hookSeen[1]).toBe(`Bearer ${HOOK.new}`);

    // The retried queued event carries the new hook.secret: let the receiver succeed
    const failedBefore = recv.requests.length;
    expect(failedBefore).toBeGreaterThan(0);
    recv.failing = false;
    const delivered = await waitFor(() => recv.requests.find((r) => r.status === 200), 25000, "a successful event delivery");
    expect(delivered.authorization).toBe(`Bearer ${HOOK.new}`);
    const deliveredSeqs = new Set(delivered.events.map((e) => e.seq));
    for (const seq of queuedBefore) expect(deliveredSeqs.has(seq), `queued event seq ${seq} is in the retried batch`).toBe(true);
    expect(delivered.events.some((e) => e.type === "node_up")).toBe(true);
    // The very events that failed with the old secret were sent again with the new one; the old publish never closed.
    expect(recv.requests[0]!.authorization).toBe(`Bearer ${HOOK.old}`);
    expect(recv.requests.flatMap((r) => r.events).filter((e) => e.type === "closed" && e.connectionId === connectionId)).toHaveLength(0);
    ff2.proc.kill("SIGKILL");

    // ---- Reload 2: old inbound values removed
    writeCfg({ control: [CTRL.new], shield: [SHIELD.new], meta: [META.new], hook: HOOK.new });
    const r2 = await reload("reload 2");
    expect(r2.result).toBe("success");
    expect(await metric("success")).toBe(2);
    expect((await node.api("GET", "/v1/connections", { token: CTRL.old })).status).toBe(401);
    expect((await node.api("GET", "/v1/connections", { token: CTRL.new })).status).toBe(200);
    expect((await get(mediaPort, playlist, SHIELD.old)).status).toBe(401);
    expect((await get(mediaPort, playlist, SHIELD.new)).status).toBe(200);
    expect(await probe(META.old)).toBe(401);
    expect(await probe(META.new)).toBe(200);
    // the three connections of the start are still there
    expect(ffExited).toBe(false);
    expect(sub.closed).toBe(false);

    // ---- Reload 3: corrupt HTTP certificate (all-or-nothing: the valid RTMPS pair and a new control secret are not applied either)
    writeCfg({ control: [CTRL.third], shield: [SHIELD.new], meta: [META.new], hook: HOOK.new });
    writeFileSync(live.httpCert, `${CORRUPT_MARKER}\n`);
    copyFileSync(rtmpsPairs[2]!.cert, live.rtmpsCert);
    copyFileSync(rtmpsPairs[2]!.key, live.rtmpsKey);
    const r3 = await reload("reload 3");
    expect(r3.msg).toBe("config reload failed");
    expect(r3.level).toBe("warn");
    expect(await metric("failure")).toBe(1);
    expect(await metric("success")).toBe(2);
    expect(node.exited()).toBe(false);
    expect(await handshake(mediaPort)).toBe(fpHttp[1]);
    expect(await handshake(rtmpsPort)).toBe(fpRtmps[1]);
    expect((await node.api("GET", "/v1/connections", { token: CTRL.new })).status).toBe(200);
    expect((await node.api("GET", "/v1/connections", { token: CTRL.third })).status).toBe(401);
    // the long-lived connections are untouched
    expect(ffExited).toBe(false);
    expect(sub.closed).toBe(false);
    expect(sub.error).toBeUndefined();

    // ---- No secret value and no key material in any engine log line
    const logs = node.all();
    expect(logs).toContain("config reloaded");
    for (const s of ALL_SECRETS) expect(logs, `log contains ${s}`).not.toContain(s);
    for (const p of [...httpPairs, ...rtmpsPairs]) {
      const body = readFileSync(p.key, "utf8").split("\n").filter((l) => l !== "" && !l.startsWith("-----"));
      for (const l of body) expect(logs, "key material in log").not.toContain(l);
    }
    expect(logs).not.toContain("PRIVATE KEY");
    sub.destroy();
    await sleep(0);
  }, 120000);
});
