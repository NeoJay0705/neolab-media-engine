import { X509Certificate } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/index.js";
import { DrainState, createControlServer, type ControlServer } from "../src/control/server.js";
import { EventSender } from "../src/events/index.js";
import { HlsStore } from "../src/hls/store.js";
import { createHttpServer, type HttpServer } from "../src/http/server.js";
import { createLogger } from "../src/log/index.js";
import { createEngineMetrics } from "../src/metrics/engine.js";
import { Credentials } from "../src/reload/credentials.js";
import { createReloader, type Reloader } from "../src/reload/index.js";
import { createRtmpServer, type RtmpServer } from "../src/rtmp/server.js";
import { loadTlsMaterial } from "../src/tls/index.js";
import { startStubHook, waitFor, type Stub } from "./helpers/harness.js";
import { RawRtmpClient } from "./helpers/rtmp-client.js";

/*
 * P7 V3: in-process `reload` with temporary files, on real in-process listeners (HTTPS, RTMPS, control, hook and event
 * receivers). Every secret and key below is also checked against every captured log line.
 */

const dir = mkdtempSync(join(tmpdir(), "engine-reload-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// ------------------------------------------------------------------ certificates

interface Pair {
  certPath: string;
  keyPath: string;
  fingerprint: string;
}
const keyBodies: string[] = [];
let certN = 0;
function makePair(cn = `cert${certN}`): Pair {
  const n = certN++;
  const certPath = join(dir, `${n}-cert.pem`);
  const keyPath = join(dir, `${n}-key.pem`);
  const r = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", `/CN=${cn}`, "-addext", "subjectAltName=IP:127.0.0.1"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`openssl failed: ${r.stderr}`);
  return { certPath, keyPath, fingerprint: new X509Certificate(readFileSync(certPath)).fingerprint256 };
}
const pairs = { httpA: makePair(), httpB: makePair(), rtmpsA: makePair(), rtmpsB: makePair(), spare: makePair() };
for (const p of Object.values(pairs)) {
  // Any 20+ character line of the PEM body is key material that must never be logged.
  for (const line of readFileSync(p.keyPath, "utf8").split("\n")) if (line.length >= 20 && !line.startsWith("-----")) keyBodies.push(line);
}

// ------------------------------------------------------------------ secrets (all values appear in some config file written here)

const S = {
  hookOld: "HOOKSECRET-OLD-7f1a", hookNew: "HOOKSECRET-NEW-91bc",
  ctlOld: "CTLSECRET-OLD-33d2", ctlNew: "CTLSECRET-NEW-5e0f",
  metaOld: "METASECRET-OLD-a912", metaNew: "METASECRET-NEW-c4d8",
  shieldOld: "SHIELDSECRET-OLD-0b7e", shieldNew: "SHIELDSECRET-NEW-d65a",
};
const allSecrets = Object.values(S);

// ------------------------------------------------------------------ fixture

type Json = Record<string, unknown>;

interface Fixture {
  reloader: Reloader;
  credentials: Credentials;
  httpServer: HttpServer;
  rtmp: RtmpServer;
  httpPort: number;
  rtmpsPort: number | undefined;
  rtmpPort: number;
  controlPort: number;
  hook: Stub;
  eventsStub: Stub;
  events: EventSender;
  configPath: string;
  lines: string[];
  logs(): Array<{ level: string; msg: string; [k: string]: unknown }>;
  /** Rewrites the config file: `mutate` gets the start config JSON and returns the new one. */
  write(mutate: (c: Json) => Json): void;
  writeRaw(text: string): void;
  reload(): ReturnType<Reloader["reload"]>;
  counter(result: "success" | "failure"): number;
  stop(): Promise<void>;
}

const fixtures: Fixture[] = [];

/** The no-secret-in-logs check: no captured line contains a secret value or key material. Then stops the fixture. */
async function finish(f: Fixture): Promise<void> {
  const text = f.lines.join("");
  try {
    for (const s of allSecrets) expect(text, `log contains ${s}`).not.toContain(s);
    for (const k of keyBodies) expect(text, "log contains key material").not.toContain(k);
    expect(text).not.toContain("PRIVATE KEY");
  } finally {
    await f.stop();
  }
}
afterEach(async () => {
  for (const f of fixtures.splice(0)) await finish(f);
});

interface StartOpts {
  tlsHttp?: boolean;
  tlsRtmps?: boolean;
  shield?: boolean;
}

async function start(o: StartOpts = {}): Promise<Fixture> {
  const { tlsHttp = true, tlsRtmps = true, shield = true } = o;
  const hook = await startStubHook((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ allow: false }));
  });
  let eventsOk = true;
  const eventsStub = await startStubHook((_req, res) => {
    res.writeHead(eventsOk ? 204 : 500);
    res.end();
  });
  const configPath = join(dir, `config-${certN++}.json`);
  const initial: Json = {
    nodeId: "node-reload",
    rtmp: { host: "127.0.0.1", port: 0, idleTimeoutMs: 20000 },
    ...(tlsRtmps ? { rtmps: { host: "127.0.0.1", port: 0, certPath: pairs.rtmpsA.certPath, keyPath: pairs.rtmpsA.keyPath } } : {}),
    hook: { url: hook.url, secret: S.hookOld },
    http: {
      host: "127.0.0.1",
      port: 0,
      ...(shield ? { shieldSecret: S.shieldOld } : {}),
      ...(tlsHttp ? { tls: { certPath: pairs.httpA.certPath, keyPath: pairs.httpA.keyPath } } : {}),
    },
    control: { host: "127.0.0.1", port: 0, secret: S.ctlOld },
    metadata: { secret: S.metaOld },
    events: { url: eventsStub.url, timeoutMs: 2000 },
    advertise: { mediaUrl: "http://127.0.0.1:8080", controlUrl: "http://127.0.0.1:8090" },
    log: { level: "debug" },
  };
  writeFileSync(configPath, JSON.stringify(initial));
  const config = loadConfig(configPath);
  const lines: string[] = [];
  const logger = createLogger((l) => lines.push(l));
  const credentials = Credentials.fromConfig(config);
  const metrics = createEngineMetrics({ connections: () => 0, drainMode: () => null, subscriptions: () => [] });
  const events = new EventSender(config.events, { nodeId: config.nodeId, bootId: "boot-reload", secret: () => credentials.current.hookSecret, logger, initialBackoffMs: 30, maxBackoffMs: 60 });
  const store = new HlsStore({ hls: config.hls, logger });
  const httpServer = createHttpServer({ config, credentials, logger, store, ...(config.http.tls === undefined ? {} : { tls: loadTlsMaterial("http.tls", config.http.tls) }) });
  const rtmp = createRtmpServer({
    config,
    credentials,
    nodeId: config.nodeId,
    bootId: "boot-reload",
    logger,
    ...(config.rtmps === undefined ? {} : { tls: loadTlsMaterial("rtmps", config.rtmps) }),
    sinkFactory: () => ({ onAudio: () => undefined, onVideo: () => undefined, close: () => undefined }),
  });
  // A metadata stand-in that keeps the subscription open.
  const metadata = {
    handleSubscribe: async (_req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write("{}\n");
    },
  };
  const control: ControlServer = createControlServer({ config, credentials, nodeId: config.nodeId, bootId: "boot-reload", logger, rtmp, drain: new DrainState(), metadata });
  const h = await httpServer.listen();
  const c = await control.listen();
  const r = await rtmp.listen();
  const reloader = createReloader({ config, credentials, http: httpServer, rtmp, logger, onResult: metrics.configReload });
  const f: Fixture = {
    reloader,
    credentials,
    httpServer,
    rtmp,
    httpPort: h.port,
    rtmpsPort: r.tlsPort,
    rtmpPort: r.port,
    controlPort: c.port,
    hook,
    eventsStub,
    events,
    configPath,
    lines,
    logs: () => lines.map((l) => JSON.parse(l) as { level: string; msg: string }),
    write: (mutate) => writeFileSync(configPath, JSON.stringify(mutate(structuredClone(initial)))),
    writeRaw: (text) => writeFileSync(configPath, text),
    reload: () => reloader.reload(configPath),
    counter: (result) => {
      const m = new RegExp(`^engine_config_reloads_total\\{result="${result}"\\} (\\d+)$`, "m").exec(metrics.registry.render());
      return m === null ? -1 : Number(m[1]);
    },
    stop: async () => {
      await events.flush(50);
      await Promise.all([httpServer.close(), control.close(), rtmp.close(), hook.close(), eventsStub.close()]);
      store.close();
    },
  };
  (f as { setEventsOk?: (v: boolean) => void }).setEventsOk = (v) => void (eventsOk = v);
  fixtures.push(f);
  return f;
}
const setEventsOk = (f: Fixture, v: boolean): void => (f as unknown as { setEventsOk: (v: boolean) => void }).setEventsOk(v);

// ------------------------------------------------------------------ clients

function fingerprintOf(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      const fp = s.getPeerCertificate().fingerprint256;
      s.destroy();
      resolve(fp);
    });
    s.once("error", reject);
  });
}

function request(opts: { port: number; tls?: boolean; method?: string; path: string; auth?: string | undefined; agent?: http.Agent | https.Agent | false; early?: boolean }): Promise<{ status: number; reused: boolean }> {
  return new Promise((resolve, reject) => {
    const mod = opts.tls === true ? https : http;
    const req = mod.request(
      { host: "127.0.0.1", port: opts.port, method: opts.method ?? "GET", path: opts.path, headers: opts.auth === undefined ? {} : { Authorization: `Bearer ${opts.auth}` }, agent: opts.agent ?? false, rejectUnauthorized: false },
      (res) => {
        if (opts.early === true) {
          resolve({ status: res.statusCode!, reused: req.reusedSocket });
          res.destroy();
          return;
        }
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode!, reused: req.reusedSocket }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const control = (f: Fixture, token?: string): Promise<number> => request({ port: f.controlPort, path: "/v1/connections", auth: token }).then((r) => r.status);
const subscribe = (f: Fixture, token?: string): Promise<number> => request({ port: f.controlPort, method: "POST", path: "/v1/metadata/subscribe", auth: token, early: true }).then((r) => r.status);
const shield = (f: Fixture, token?: string, tlsOn = true): Promise<number> => request({ port: f.httpPort, tls: tlsOn, path: "/live/none/llhls.m3u8", auth: token }).then((r) => r.status);

/** One admission hook call; resolves with the Authorization header the backend received. */
async function hookCallAuth(f: Fixture): Promise<string | undefined> {
  const before = f.hook.requests.length;
  const c = await RawRtmpClient.connect(f.rtmpPort);
  await c.handshake();
  c.startPublish("stream-key");
  const req = await waitFor(() => f.hook.requests[before], 5000, "hook call");
  c.socket.destroy();
  return req.headers.authorization;
}

// ------------------------------------------------------------------ tests

describe("P7 V3: reload failures change nothing (all-or-nothing)", () => {
  /** Runs one failing reload and checks that nothing was applied. */
  async function expectFailure(f: Fixture, prepare: () => void, expected: RegExp): Promise<string> {
    const before = f.credentials.current;
    const fpHttp = await fingerprintOf(f.httpPort);
    const fpRtmps = await fingerprintOf(f.rtmpsPort!);
    prepare();
    const r = f.reload();
    expect(r.ok).toBe(false);
    const error = r.ok ? "" : r.error;
    expect(error).toMatch(expected);
    expect(f.credentials.current).toBe(before); // the very same snapshot object
    expect(await fingerprintOf(f.httpPort)).toBe(fpHttp);
    expect(await fingerprintOf(f.rtmpsPort!)).toBe(fpRtmps);
    // old secrets still accepted, new ones still refused
    expect(await control(f, S.ctlOld)).toBe(200);
    expect(await control(f, S.ctlNew)).toBe(401);
    expect(f.counter("failure")).toBe(1);
    expect(f.counter("success")).toBe(0);
    const warn = f.logs().filter((l) => l.msg === "config reload failed");
    expect(warn).toHaveLength(1);
    expect(warn[0]!.level).toBe("warn");
    expect(warn[0]!.error).toBe(error);
    expect(f.logs().some((l) => l.msg === "config reloaded")).toBe(false);
    return error;
  }
  const withNewSecrets = (c: Json): Json => ({
    ...c,
    hook: { ...(c.hook as Json), secret: S.hookNew },
    control: { ...(c.control as Json), secret: [S.ctlOld, S.ctlNew] },
    metadata: { secret: [S.metaOld, S.metaNew] },
  });

  it("invalid JSON with a secret next to the syntax error: failure, the message names the path and quotes no content", async () => {
    const f = await start();
    const error = await expectFailure(f, () => f.writeRaw(`{"control":{"secret":["${S.ctlOld}","${S.ctlNew}",]}}`), /invalid JSON/);
    expect(error).toContain(f.configPath);
    expect(error).not.toContain(S.ctlNew);
    expect(error).not.toContain("Unexpected token");
  });

  it("an unreadable config file: failure with path and error code", async () => {
    const f = await start();
    const error = await expectFailure(f, () => rmSync(f.configPath), /cannot read config file .*ENOENT/);
    expect(error).toContain(f.configPath);
  });

  it("an invalid value (an empty control.secret list next to a new hook.secret): failure", async () => {
    const f = await start();
    await expectFailure(f, () => f.write((c) => ({ ...withNewSecrets(c), control: { host: "127.0.0.1", port: 0, secret: [] } })), /control\.secret/);
  });

  it("an unreadable certificate (missing file) in http.tls or rtmps: failure with path and code, new secrets not applied", async () => {
    for (const block of ["http.tls", "rtmps"] as const) {
      const f = await start();
      const missing = join(dir, `missing-${certN++}.pem`);
      const error = await expectFailure(
        f,
        () =>
          f.write((c) => {
            const n = withNewSecrets(c);
            if (block === "rtmps") return { ...n, rtmps: { ...(n.rtmps as Json), certPath: missing } };
            return { ...n, http: { ...(n.http as Json), tls: { certPath: missing, keyPath: pairs.httpA.keyPath } } };
          }),
        /cannot read certPath file/,
      );
      expect(error).toContain(missing);
      expect(error).toContain("ENOENT");
      expect(error).toContain(block);
      await finish(fixtures.pop()!); // one fixture per iteration; counters are per fixture
    }
  });

  it("a corrupt certificate file: failure", async () => {
    const f = await start();
    const bad = join(dir, `garbage-${certN++}.pem`);
    writeFileSync(bad, "not a certificate\n");
    await expectFailure(f, () => f.write((c) => ({ ...withNewSecrets(c), rtmps: { ...(c.rtmps as Json), certPath: bad } })), /is not a valid certificate/);
  });

  it("a key that does not match the certificate: failure", async () => {
    for (const block of ["http.tls", "rtmps"] as const) {
      const f = await start();
      const error = await expectFailure(
        f,
        () =>
          f.write((c) => {
            const n = withNewSecrets(c);
            if (block === "rtmps") return { ...n, rtmps: { ...(n.rtmps as Json), certPath: pairs.rtmpsB.certPath, keyPath: pairs.rtmpsA.keyPath } };
            return { ...n, http: { ...(n.http as Json), tls: { certPath: pairs.httpB.certPath, keyPath: pairs.httpA.keyPath } } };
          }),
        /does not match certPath/,
      );
      expect(error).toContain(block);
      await finish(fixtures.pop()!);
    }
  });
});

describe("P7 V3: reloadable keys are applied", () => {
  it("changed certPath / keyPath pointing to new files: new handshakes present the new certificates, open TLS connections stay open", async () => {
    const f = await start();
    expect(await fingerprintOf(f.httpPort)).toBe(pairs.httpA.fingerprint);
    expect(await fingerprintOf(f.rtmpsPort!)).toBe(pairs.rtmpsA.fingerprint);

    // Open before the reload: an RTMPS socket (handshake not yet done) and an HTTPS keep-alive connection.
    const oldRtmps = await RawRtmpClient.connectTls(f.rtmpsPort!);
    expect(oldRtmps.socket).toBeInstanceOf(tls.TLSSocket);
    const agent = new https.Agent({ keepAlive: true });
    try {
      expect((await request({ port: f.httpPort, tls: true, path: "/live/none/llhls.m3u8", auth: S.shieldOld, agent })).reused).toBe(false);

      f.write((c) => ({
        ...c,
        rtmps: { ...(c.rtmps as Json), certPath: pairs.rtmpsB.certPath, keyPath: pairs.rtmpsB.keyPath },
        http: { ...(c.http as Json), tls: { certPath: pairs.httpB.certPath, keyPath: pairs.httpB.keyPath } },
      }));
      expect(f.reload()).toEqual({ ok: true, ignored: [] });

      expect(await fingerprintOf(f.httpPort)).toBe(pairs.httpB.fingerprint);
      expect(await fingerprintOf(f.rtmpsPort!)).toBe(pairs.rtmpsB.fingerprint);
      // The open connections keep working with their old session.
      const again = await request({ port: f.httpPort, tls: true, path: "/live/none/llhls.m3u8", auth: S.shieldOld, agent });
      expect(again).toEqual({ status: 404, reused: true });
      expect(oldRtmps.closed).toBe(false);
      await oldRtmps.handshake();
      expect(oldRtmps.hsReply).toBeDefined();
      oldRtmps.socket.destroy();
    } finally {
      agent.destroy();
    }
    expect(f.counter("success")).toBe(1);
    expect(f.counter("failure")).toBe(0);
    const line = f.logs().find((l) => l.msg === "config reloaded")!;
    expect(line).toMatchObject({ level: "info", result: "success", ignored: [] });
    expect(f.reloader.running().http.tls).toEqual({ certPath: pairs.httpB.certPath, keyPath: pairs.httpB.keyPath });
    expect(f.reloader.running().rtmps).toMatchObject({ certPath: pairs.rtmpsB.certPath, keyPath: pairs.rtmpsB.keyPath });
  });

  it("files are re-read when the paths are unchanged", async () => {
    const f = await start();
    const mine = makePair();
    const other = makePair();
    // Point the running config's files at a pair of our own, then overwrite the files in place.
    f.write((c) => ({ ...c, http: { ...(c.http as Json), tls: { certPath: mine.certPath, keyPath: mine.keyPath } } }));
    expect(f.reload().ok).toBe(true);
    expect(await fingerprintOf(f.httpPort)).toBe(mine.fingerprint);
    writeFileSync(mine.certPath, readFileSync(other.certPath));
    writeFileSync(mine.keyPath, readFileSync(other.keyPath));
    expect(f.reload()).toEqual({ ok: true, ignored: [] });
    expect(await fingerprintOf(f.httpPort)).toBe(other.fingerprint);
    expect(f.counter("success")).toBe(2);
  });

  it("per-use reading: old and new inbound values are both accepted after a reload; then only the new value after the old is removed", async () => {
    const f = await start();
    const keepAlive = new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: f.controlPort, method: "POST", path: "/v1/metadata/subscribe", headers: { Authorization: `Bearer ${S.metaOld}` } }, resolve);
      req.on("error", reject);
      req.end();
    });
    const sub = await keepAlive;
    let subClosed = false;
    sub.on("close", () => (subClosed = true));
    sub.resume();

    expect([await control(f, S.ctlOld), await control(f, S.ctlNew)]).toEqual([200, 401]);
    expect([await subscribe(f, S.metaOld), await subscribe(f, S.metaNew)]).toEqual([200, 401]);
    expect([await shield(f, S.shieldOld), await shield(f, S.shieldNew)]).toEqual([404, 401]);

    f.write((c) => ({
      ...c,
      control: { ...(c.control as Json), secret: [S.ctlOld, S.ctlNew] },
      metadata: { secret: [S.metaOld, S.metaNew] },
      http: { ...(c.http as Json), shieldSecret: [S.shieldOld, S.shieldNew] },
    }));
    expect(f.reload()).toEqual({ ok: true, ignored: [] });
    expect([await control(f, S.ctlOld), await control(f, S.ctlNew), await control(f, "x"), await control(f)]).toEqual([200, 200, 401, 401]);
    expect([await subscribe(f, S.metaOld), await subscribe(f, S.metaNew), await subscribe(f, "x")]).toEqual([200, 200, 401]);
    expect([await shield(f, S.shieldOld), await shield(f, S.shieldNew), await shield(f, "x"), await shield(f)]).toEqual([404, 404, 401, 401]);
    // The control secret does not open the metadata route and vice versa.
    expect([await subscribe(f, S.ctlNew), await control(f, S.metaNew)]).toEqual([401, 401]);

    f.write((c) => ({
      ...c,
      control: { ...(c.control as Json), secret: S.ctlNew },
      metadata: { secret: S.metaNew },
      http: { ...(c.http as Json), shieldSecret: S.shieldNew },
    }));
    expect(f.reload().ok).toBe(true);
    expect([await control(f, S.ctlOld), await control(f, S.ctlNew)]).toEqual([401, 200]);
    expect([await subscribe(f, S.metaOld), await subscribe(f, S.metaNew)]).toEqual([401, 200]);
    expect([await shield(f, S.shieldOld), await shield(f, S.shieldNew)]).toEqual([401, 404]);
    expect(f.reloader.running().http.shieldSecret).toEqual([S.shieldNew]);

    expect(subClosed).toBe(false); // the open metadata subscription was not touched
    sub.destroy();
    expect(f.counter("success")).toBe(2);
  });

  it("per-use reading: the next admission hook call sends the new hook.secret", async () => {
    const f = await start();
    expect(await hookCallAuth(f)).toBe(`Bearer ${S.hookOld}`);
    f.write((c) => ({ ...c, hook: { ...(c.hook as Json), secret: S.hookNew } }));
    expect(f.reload().ok).toBe(true);
    expect(await hookCallAuth(f)).toBe(`Bearer ${S.hookNew}`);
  });

  it("per-use reading: a retried event delivery attempt sends the new hook.secret", async () => {
    const f = await start();
    setEventsOk(f, false);
    f.events.nodeUp({ media: "http://m", control: "http://c", metadata: "http://md" });
    f.events.start();
    const first = await waitFor(() => f.eventsStub.requests[0], 5000, "first delivery attempt");
    expect(first.headers.authorization).toBe(`Bearer ${S.hookOld}`);

    f.write((c) => ({ ...c, hook: { ...(c.hook as Json), secret: S.hookNew } }));
    expect(f.reload().ok).toBe(true);
    setEventsOk(f, true);
    const retried = await waitFor(() => f.eventsStub.requests.find((r) => r.headers.authorization === `Bearer ${S.hookNew}`), 5000, "retry with the new secret");
    expect(retried.body).toContain("node_up");
  });
});

describe("P7 V3: non-reloadable changes are ignored with a warning", () => {
  it("rtmp.port (and log.level) changes: key paths in the warning, running values kept, reloadable keys applied, success counted; the running config is what runs", async () => {
    const f = await start();
    const runningPort = f.reloader.running().rtmp.port;
    f.write((c) => ({
      ...c,
      rtmp: { ...(c.rtmp as Json), port: 31935 },
      log: { level: "warn" },
      control: { ...(c.control as Json), secret: S.ctlNew },
    }));
    const r = f.reload();
    expect(r).toEqual({ ok: true, ignored: ["log.level", "rtmp.port"] });
    const line = f.logs().find((l) => l.msg === "config reloaded")!;
    expect(line).toMatchObject({ level: "warn", result: "success", ignored: ["log.level", "rtmp.port"] });
    expect(f.reloader.running().rtmp.port).toBe(runningPort);
    expect(f.reloader.running().log.level).toBe("debug");
    expect(f.reloader.running().control.secret).toEqual([S.ctlNew]); // reloadable key applied
    expect(await control(f, S.ctlNew)).toBe(200);
    expect(await control(f, S.ctlOld)).toBe(401);
    expect(f.counter("success")).toBe(1);
    expect(f.counter("failure")).toBe(0);

    // Later comparisons use what is running: the same file warns again; reverting the keys is silent.
    expect(f.reload()).toEqual({ ok: true, ignored: ["log.level", "rtmp.port"] });
    f.write((c) => ({ ...c, control: { ...(c.control as Json), secret: S.ctlNew } }));
    expect(f.reload()).toEqual({ ok: true, ignored: [] });
    expect(f.counter("success")).toBe(3);
  });

  it("P9 V12: transcode.* changes need a restart: listed by key path, running values kept", async () => {
    const f = await start();
    f.write((c) => ({ ...c, transcode: { encoder: "cpu", maxEncoders: 3, ffmpegPath: "/usr/bin/ffmpeg" } }));
    expect(f.reload()).toEqual({ ok: true, ignored: ["transcode.encoder", "transcode.ffmpegPath", "transcode.maxEncoders"] });
    expect(f.reloader.running().transcode).toMatchObject({ encoder: "none", maxEncoders: 0, ffmpegPath: "ffmpeg" });
    expect(f.logs().find((l) => l.msg === "config reloaded")).toMatchObject({ level: "warn", ignored: ["transcode.encoder", "transcode.ffmpegPath", "transcode.maxEncoders"] });
  });

  it("adding http.tls and rtmps (not running with them): listed by name only, their files are not read, listeners stay cleartext / absent", async () => {
    const f = await start({ tlsHttp: false, tlsRtmps: false });
    expect(f.rtmpsPort).toBeUndefined();
    const missing = join(dir, `never-read-${certN++}.pem`);
    f.write((c) => ({
      ...c,
      rtmps: { host: "127.0.0.1", port: 0, certPath: missing, keyPath: missing },
      http: { ...(c.http as Json), tls: { certPath: missing, keyPath: missing } },
      control: { ...(c.control as Json), secret: S.ctlNew },
    }));
    expect(f.reload()).toEqual({ ok: true, ignored: ["http.tls", "rtmps"] });
    expect(f.reloader.running().rtmps).toBeUndefined();
    expect(f.reloader.running().http.tls).toBeUndefined();
    expect(await shield(f, S.shieldOld, false)).toBe(404); // still cleartext HTTP
    expect(await control(f, S.ctlNew)).toBe(200);
    expect(f.counter("success")).toBe(1);
    const line = f.logs().find((l) => l.msg === "config reloaded")!;
    expect(line.level).toBe("warn");
    expect(f.lines.join("")).not.toContain(missing); // never read, never named
  });

  it("removing http.tls and rtmps: listed by name only, the listeners keep serving their certificates", async () => {
    const f = await start();
    f.write((c) => {
      const { rtmps: _r, ...rest } = c;
      const { tls: _t, ...http } = c.http as Json;
      return { ...rest, http, hook: { ...(c.hook as Json), secret: S.hookNew } };
    });
    expect(f.reload()).toEqual({ ok: true, ignored: ["http.tls", "rtmps"] });
    expect(await fingerprintOf(f.httpPort)).toBe(pairs.httpA.fingerprint);
    expect(await fingerprintOf(f.rtmpsPort!)).toBe(pairs.rtmpsA.fingerprint);
    expect(f.reloader.running().rtmps).toBeDefined();
    expect(f.reloader.running().http.tls).toBeDefined();
    expect(f.credentials.current.hookSecret).toBe(S.hookNew); // reloadable key applied
    expect(f.counter("success")).toBe(1);
    // A later reload with the blocks back replaces the certificates again.
    f.write((c) => ({ ...c, http: { ...(c.http as Json), tls: { certPath: pairs.httpB.certPath, keyPath: pairs.httpB.keyPath } } }));
    expect(f.reload()).toEqual({ ok: true, ignored: [] });
    expect(await fingerprintOf(f.httpPort)).toBe(pairs.httpB.fingerprint);
  });

  it("adding http.shieldSecret: listed by name only, the Shield check stays off", async () => {
    const f = await start({ shield: false });
    expect(await shield(f)).toBe(404);
    f.write((c) => ({ ...c, http: { ...(c.http as Json), shieldSecret: [S.shieldNew] } }));
    expect(f.reload()).toEqual({ ok: true, ignored: ["http.shieldSecret"] });
    expect(f.credentials.current.shieldSecrets).toBeUndefined();
    expect(f.reloader.running().http.shieldSecret).toBeUndefined();
    expect(await shield(f)).toBe(404); // no credential needed
    expect(await shield(f, S.shieldNew)).toBe(404);
    expect(f.counter("success")).toBe(1);
  });

  it("removing http.shieldSecret: listed by name only, the Shield check stays on with the running values", async () => {
    const f = await start();
    f.write((c) => {
      const { shieldSecret: _s, ...http } = c.http as Json;
      return { ...c, http };
    });
    expect(f.reload()).toEqual({ ok: true, ignored: ["http.shieldSecret"] });
    expect(f.credentials.current.shieldSecrets).toEqual([S.shieldOld]);
    expect(await shield(f)).toBe(401);
    expect(await shield(f, S.shieldOld)).toBe(404);
    expect(f.counter("success")).toBe(1);
    expect(f.logs().find((l) => l.msg === "config reloaded")!.level).toBe("warn");
  });
});

describe("P7 V3: metric", () => {
  it("engine_config_reloads_total starts at 0 for both results and counts each reload", async () => {
    const f = await start();
    expect([f.counter("success"), f.counter("failure")]).toEqual([0, 0]);
    expect(f.reload().ok).toBe(true);
    f.writeRaw("{");
    expect(f.reload().ok).toBe(false);
    expect([f.counter("success"), f.counter("failure")]).toEqual([1, 1]);
  });
});
