import { afterEach, describe, expect, it } from "vitest";
import { startHookServer } from "../examples/hook-server/server.mjs";
import type { AdmissionResult } from "../src/rtmp/server.js";
import { HOOK_SECRET, killChildren, recordingObserver, spawnFfmpeg, startEngine, startStubHook, STREAM_KEY, waitFor, type Engine, type EngineOptions, type Stub } from "./helpers/harness.js";
import { RawRtmpClient } from "./helpers/rtmp-client.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await killChildren();
  for (const c of cleanups.splice(0).reverse()) await c();
});
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const allow = (res: import("node:http").ServerResponse, streamId = "s1"): void => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ allow: true, streamId }));
};

async function allowingHook(): Promise<Stub> {
  const stub = await startStubHook((_q, res) => allow(res));
  cleanups.push(() => stub.close());
  return stub;
}

async function start(opts: EngineOptions): Promise<Engine> {
  const engine = await startEngine(opts);
  cleanups.push(() => engine.stop());
  return engine;
}

async function plain(engine: Engine): Promise<RawRtmpClient> {
  const c = await RawRtmpClient.connect(engine.port);
  cleanups.push(async () => c.destroy());
  return c;
}

async function secure(engine: Engine): Promise<RawRtmpClient> {
  const c = await RawRtmpClient.connectTls(engine.tlsPort!);
  cleanups.push(async () => c.destroy());
  return c;
}

/** True when the server completes the RTMP handshake within `ms` (a closed-at-accept socket never does). */
async function accepted(open: () => Promise<RawRtmpClient>, ms = 1500): Promise<{ ok: boolean; client?: RawRtmpClient }> {
  let c: RawRtmpClient;
  try {
    c = await open();
  } catch {
    return { ok: false };
  }
  c.sendC0C1();
  try {
    await c.waitHandshake(ms);
    return { ok: true, client: c };
  } catch {
    c.destroy();
    return { ok: false };
  }
}

/** Retries `accepted` until a connection is accepted (a freed slot appears when the server sees the close). */
async function eventuallyAccepted(open: () => Promise<RawRtmpClient>, label: string): Promise<RawRtmpClient> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const r = await accepted(open, 500);
    if (r.ok) {
      cleanups.push(async () => r.client!.destroy());
      return r.client!;
    }
    await sleep(50);
  }
  throw new Error(`timeout: ${label}`);
}

describe("V3 TCP connection limit", () => {
  it("maxConnections 2: the third socket is closed at once; a slot is freed when one closes", async () => {
    let rejected = 0;
    const engine = await start({ rtmp: { maxConnections: 2 }, onTcpRejected: () => void rejected++ });
    const a = await plain(engine);
    const b = await plain(engine);
    // both are accepted and stay open
    a.sendC0C1();
    b.sendC0C1();
    await a.waitHandshake();
    await b.waitHandshake();
    const t0 = Date.now();
    const c = await plain(engine);
    await c.waitClosed();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(rejected).toBe(1);
    expect(a.closed || b.closed).toBe(false);
    expect(engine.lines.some((l) => l.includes('"tcp rejected"'))).toBe(true);
    // no connectionId, nothing at info or above
    expect(engine.logs().filter((l) => l.level !== "debug")).toEqual([]);

    a.destroy();
    await eventuallyAccepted(() => RawRtmpClient.connect(engine.port), "a new connection accepted after a slot was freed");
  });

  it("the count is shared by RTMP and RTMPS; a slot is freed after an RTMPS close", async () => {
    let rejected = 0;
    const engine = await start({ rtmp: { maxConnections: 2 }, rtmps: {}, onTcpRejected: () => void rejected++ });
    const a = await plain(engine);
    const b = await secure(engine);
    a.sendC0C1();
    b.sendC0C1();
    await a.waitHandshake();
    await b.waitHandshake();
    // third socket on either listener is refused
    expect((await accepted(() => RawRtmpClient.connect(engine.port))).ok).toBe(false);
    expect((await accepted(() => RawRtmpClient.connectTls(engine.tlsPort!))).ok).toBe(false);
    expect(rejected).toBe(2);
    // closing the TLS client frees its slot (for either listener)
    b.destroy();
    await eventuallyAccepted(() => RawRtmpClient.connectTls(engine.tlsPort!), "RTMPS accepted after a slot was freed");
  });

  it("a TCP socket that never starts the TLS handshake is destroyed after idleTimeoutMs and its slot is freed", async () => {
    const engine = await start({ rtmp: { maxConnections: 1, idleTimeoutMs: 300 }, rtmps: {} });
    const { default: net } = await import("node:net");
    const s = net.connect({ host: "127.0.0.1", port: engine.tlsPort! });
    s.on("error", () => undefined);
    const t0 = Date.now();
    await new Promise<void>((r) => s.on("close", () => r()));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(engine.lines.some((l) => l.includes("tls handshake failed"))).toBe(true);
    await eventuallyAccepted(() => RawRtmpClient.connect(engine.port), "accepted after the handshake timeout freed the slot");
  });
});

describe("V4 maximum streams (RTMP part)", () => {
  it("maxStreams 1: the second publish is rejected max_streams with no hook request; isFull follows the stream", async () => {
    const hook = await allowingHook();
    const adm: Array<[AdmissionResult, number | undefined]> = [];
    const rec = recordingObserver();
    const engine = await start({ hookUrl: hook.url, rtmp: { maxStreams: 1 }, observer: rec.observer, onAdmission: (r, s) => void adm.push([r, s]) });
    expect(engine.server.maxStreams()).toBe(1);
    expect(engine.server.isFull()).toBe(false);

    const a = await plain(engine);
    await a.handshake();
    a.startPublish("k1");
    await waitFor(() => a.onStatus()?.code === "NetStream.Publish.Start", 10000, "publish start");
    expect(engine.server.isFull()).toBe(true);
    expect(hook.requests).toHaveLength(1);

    const b = await plain(engine);
    await b.handshake();
    b.startPublish("k2");
    await waitFor(() => b.onStatus(), 10000, "onStatus");
    expect(b.onStatus()).toMatchObject({ level: "error", code: "NetStream.Publish.BadName" });
    await b.waitClosed();
    expect(hook.requests).toHaveLength(1); // zero requests for the second publish
    const closed = engine.closedLogs().find((l) => l.reason === "rejected");
    expect(closed).toMatchObject({ level: "info", reason: "rejected", detail: "max_streams" });
    expect(typeof closed!.connectionId).toBe("string");
    expect(rec.events.filter((e) => e.type === "closed").map((e) => e.reason)).toEqual(["rejected"]);
    expect(engine.server.isFull()).toBe(true);
    expect(engine.server.list()).toHaveLength(1);
    expect(adm.map((x) => x[0])).toEqual(["allowed", "capacity"]);
    expect(typeof adm[0]![1]).toBe("number");
    expect(adm[1]![1]).toBeUndefined();

    a.destroy();
    await waitFor(() => !engine.server.isFull(), 10000, "isFull false after close");
  });

  it("draining takes precedence over full", async () => {
    const hook = await allowingHook();
    const adm: AdmissionResult[] = [];
    const engine = await start({ hookUrl: hook.url, rtmp: { maxStreams: 1 }, onAdmission: (r) => void adm.push(r) });
    const a = await plain(engine);
    await a.handshake();
    a.startPublish("k1");
    await waitFor(() => engine.server.isFull(), 10000, "full");
    engine.server.setDraining(true);
    const b = await plain(engine);
    await b.handshake();
    b.startPublish("k2");
    await b.waitClosed();
    expect(engine.closedLogs().find((l) => l.reason === "rejected")).toMatchObject({ detail: "draining" });
    expect(adm).toContain("draining");
    expect(adm).not.toContain("capacity");
    expect(hook.requests.length).toBeLessThanOrEqual(1);
  });
});

describe("V5 hook concurrency", () => {
  it("maxConcurrent 1: a second concurrent publish is rejected hook_busy; the slot is released on settle and on disconnect", async () => {
    const pending: Array<import("node:http").ServerResponse> = [];
    const hook = await startStubHook((_q, res) => void pending.push(res));
    cleanups.push(async () => {
      for (const r of pending) r.destroy();
      await hook.close();
    });
    const adm: Array<[AdmissionResult, number | undefined]> = [];
    const engine = await start({ hookUrl: hook.url, hookMaxConcurrent: 1, hookTimeoutMs: 20000, onAdmission: (r, s) => void adm.push([r, s]) });
    const publish = async (key: string): Promise<RawRtmpClient> => {
      const c = await plain(engine);
      await c.handshake();
      c.startPublish(key);
      return c;
    };

    // A holds the only slot (hook pending)
    const a = await publish("ka");
    await waitFor(() => hook.requests.length === 1, 10000, "hook request A");
    // B is rejected before the hook
    const b = await publish("kb");
    await b.waitClosed();
    expect(hook.requests).toHaveLength(1);
    expect(engine.closedLogs().find((l) => l.detail === "hook_busy")).toMatchObject({ reason: "rejected", detail: "hook_busy" });
    expect(adm.map((x) => x[0])).toEqual(["capacity"]);
    expect(adm[0]![1]).toBeUndefined();

    // A settles: the slot is free again
    await sleep(100);
    allow(pending[0]!, "sa");
    await waitFor(() => a.onStatus()?.code === "NetStream.Publish.Start", 10000, "A admitted");
    expect(adm.map((x) => x[0])).toEqual(["capacity", "allowed"]);
    expect(adm[1]![1]).toBeGreaterThanOrEqual(0.1);
    const c = await publish("kc");
    await waitFor(() => hook.requests.length === 2, 10000, "hook request C reached the hook");

    // C is still pending and disconnects: its slot is released too
    c.destroy();
    await waitFor(() => engine.closedLogs().some((l) => l.reason === "disconnected"), 10000, "C closed");
    const e = await publish("ke");
    await waitFor(() => hook.requests.length === 3, 10000, "hook request E reached the hook after the disconnect");
    allow(pending[2]!, "se");
    await waitFor(() => e.onStatus()?.code === "NetStream.Publish.Start", 10000, "E admitted");
    // the connection that closed while its hook was pending produced no admission outcome
    expect(adm.map((x) => x[0])).toEqual(["capacity", "allowed", "allowed"]);
  });
});

describe("V6 ingest bitrate cap", () => {
  async function ffmpegSetup(rtmp: Record<string, number>): Promise<{ engine: Engine; events: ReturnType<typeof recordingObserver>["events"] }> {
    const hook = await startHookServer({ secret: HOOK_SECRET, keys: { [STREAM_KEY]: "stream-1" }, port: 0, host: "127.0.0.1" });
    cleanups.push(() => hook.close());
    const rec = recordingObserver();
    const engine = await start({ hookUrl: `http://127.0.0.1:${hook.port}/`, rtmp, sink: { readyOnFirstVideo: true }, observer: rec.observer });
    return { engine, events: rec.events };
  }

  it("a stream above the cap is closed limit_exceeded (observer, sink and warn log)", async () => {
    const { engine, events } = await ffmpegSetup({ maxIngestBitrate: 20000, ingestBitrateWindowSec: 1 });
    spawnFfmpeg(engine.port, STREAM_KEY);
    const closed = await waitFor(() => events.find((e) => e.type === "closed"), 30000, "closed event");
    expect(closed.reason).toBe("limit_exceeded");
    const line = await waitFor(() => engine.closedLogs()[0], 5000, "close log");
    expect(line).toMatchObject({ level: "warn", reason: "limit_exceeded", detail: "ingest_bitrate", streamId: "stream-1" });
    expect(line.ingestBitrateBps as number).toBeGreaterThan(20000);
    expect(engine.sinks[0]!.closes).toEqual(["limit_exceeded"]);
  }, 40000);

  it("the same stream under the cap stays up past the window", async () => {
    const { engine, events } = await ffmpegSetup({ maxIngestBitrate: 50_000_000, ingestBitrateWindowSec: 1 });
    spawnFfmpeg(engine.port, STREAM_KEY);
    const sink = await waitFor(() => engine.sinks[0], 30000, "sink");
    await waitFor(() => sink.video.length > 3, 30000, "media");
    await sleep(3500); // > 3 windows
    expect(engine.closedLogs()).toHaveLength(0);
    expect(events.filter((e) => e.type === "closed")).toHaveLength(0);
    expect(sink.closes).toEqual([]);
  }, 60000);

  // The synthetic stream (testsrc 320x240@30 + sine, x264 ultrafast, aac) measures ~210-290 kbit/s per second (~257 kbit/s mean).
  // A 2 s window with a cap ~2.3x that rate runs past several windows, so the incremental bucket eviction (gap < W) is exercised.
  it("the same stream under a cap ~2.3x its bitrate stays up over a 2 s sliding window, past several windows", async () => {
    const { engine, events } = await ffmpegSetup({ maxIngestBitrate: 600_000, ingestBitrateWindowSec: 2 });
    spawnFfmpeg(engine.port, STREAM_KEY);
    const sink = await waitFor(() => engine.sinks[0], 30000, "sink");
    await waitFor(() => sink.video.length > 3, 30000, "media");
    await sleep(6500); // > 3 windows of 2 s
    expect(engine.closedLogs()).toHaveLength(0);
    expect(events.filter((e) => e.type === "closed")).toHaveLength(0);
    expect(sink.closes).toEqual([]);
  }, 60000);

  it("maxIngestBitrate 0 disables the cap", async () => {
    const { engine, events } = await ffmpegSetup({ maxIngestBitrate: 0, ingestBitrateWindowSec: 1 });
    spawnFfmpeg(engine.port, STREAM_KEY);
    const sink = await waitFor(() => engine.sinks[0], 30000, "sink");
    await waitFor(() => sink.video.length > 3, 30000, "media");
    await sleep(3500);
    expect(engine.closedLogs()).toHaveLength(0);
    expect(events.filter((e) => e.type === "closed")).toHaveLength(0);
  }, 60000);
});

describe("V2 close log line (R10.7)", () => {
  it("admitted connection: info line with connectionId, streamId, reason, detail, remoteAddress, durationMs", async () => {
    const hook = await allowingHook();
    const engine = await start({ hookUrl: hook.url });
    const a = await plain(engine);
    await a.handshake();
    a.startPublish("k1");
    await waitFor(() => a.onStatus()?.code === "NetStream.Publish.Start", 10000, "publish start");
    await sleep(50);
    a.destroy();
    const line = await waitFor(() => engine.closedLogs()[0], 10000, "close line");
    expect(line.level).toBe("info");
    expect(Object.keys(line).sort()).toEqual(["connectionId", "detail", "durationMs", "level", "msg", "reason", "remoteAddress", "streamId", "ts"]);
    expect(line).toMatchObject({ reason: "disconnected", streamId: "s1", remoteAddress: "127.0.0.1" });
    expect(line.durationMs as number).toBeGreaterThanOrEqual(40);
  });

  it("rejected connection: info line with detail and no streamId", async () => {
    const stub = await startStubHook((_q, res) => void res.writeHead(200).end('{"allow":false}'));
    cleanups.push(() => stub.close());
    const engine = await start({ hookUrl: stub.url });
    const a = await plain(engine);
    await a.handshake();
    a.startPublish("k1");
    const line = await waitFor(() => engine.closedLogs()[0], 10000, "close line");
    expect(line).toMatchObject({ level: "info", reason: "rejected", detail: "hook_denied", remoteAddress: "127.0.0.1" });
    expect(line.streamId).toBeUndefined();
    expect(typeof line.connectionId).toBe("string");
    expect(typeof line.durationMs).toBe("number");
  });

  it("protocol_error after publish: warn line", async () => {
    const hook = await allowingHook();
    const engine = await start({ hookUrl: hook.url });
    const a = await plain(engine);
    await a.handshake();
    a.startPublish("k1");
    await waitFor(() => a.onStatus()?.code === "NetStream.Publish.Start", 10000, "publish start");
    a.sendCommand(1, "publish", 0, null, "k1", "live");
    const line = await waitFor(() => engine.closedLogs()[0], 10000, "close line");
    expect(line).toMatchObject({ level: "warn", reason: "protocol_error", streamId: "s1" });
  });

  it("without a connectionId: debug line with reason, detail and remoteAddress only; absent at level info", async () => {
    const engine = await start({ rtmp: { idleTimeoutMs: 200 } });
    const quiet = await start({ rtmp: { idleTimeoutMs: 200 }, logLevel: "info" });
    for (const e of [engine, quiet]) {
      const c = await plain(e);
      await c.waitClosed();
    }
    const line = await waitFor(() => engine.closedLogs()[0], 5000, "close line");
    expect(line.level).toBe("debug");
    expect(Object.keys(line).sort()).toEqual(["detail", "level", "msg", "reason", "remoteAddress", "ts"]);
    expect(line).toMatchObject({ reason: "timeout", detail: "idle", remoteAddress: "127.0.0.1" });
    await sleep(100);
    expect(quiet.lines).toEqual([]);
  });

  it("a protocol error before publish has no connectionId and is not logged above debug", async () => {
    const engine = await start({});
    const a = await plain(engine);
    a.sendC0C1(6);
    const line = await waitFor(() => engine.closedLogs()[0], 10000, "close line");
    expect(line).toMatchObject({ level: "debug", reason: "protocol_error" });
    expect(line.connectionId).toBeUndefined();
    expect(line.durationMs).toBeUndefined();
  });
});
