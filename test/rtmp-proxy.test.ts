import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startEngine, startStubHook, waitFor, type Engine, type EngineOptions, type Stub } from "./helpers/harness.js";
import { v1, v2Inet, v2Inet6, v2Local, v2Raw, v2Unspec } from "./helpers/proxy.js";
import { RawRtmpClient } from "./helpers/rtmp-client.js";
import { encode } from "../src/rtmp/amf0.js";
import { ChunkWriter } from "../src/rtmp/chunk.js";

/** V7 in-process: PROXY protocol on the RTMP and RTMPS listeners (R3.9, R4.2). */

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function setup(opts: EngineOptions = {}): Promise<{ engine: Engine; hook: Stub }> {
  const hook = await startStubHook((_q, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"allow":true,"streamId":"s1"}');
  });
  cleanups.push(() => hook.close());
  const engine = await startEngine({ hookUrl: hook.url, ...opts });
  cleanups.push(() => engine.stop());
  return { engine, hook };
}

const C0C1 = Buffer.concat([Buffer.from([3]), Buffer.alloc(1536, 7)]);

/** The hook's remoteAddress after a publish through a (plain RTMP) client whose header and first RTMP bytes go in ONE write. */
async function plainPublish(engine: Engine, hook: Stub, header: Buffer): Promise<string> {
  const c = await RawRtmpClient.connect(engine.port);
  cleanups.push(async () => c.destroy());
  c.sendRaw(Buffer.concat([header, C0C1]));
  await c.waitHandshake();
  c.startPublish("k1");
  await waitFor(() => hook.requests[0], 10000, "hook request");
  await waitFor(() => c.onStatus()?.code === "NetStream.Publish.Start", 10000, "publish start");
  return (JSON.parse(hook.requests[0]!.body) as { remoteAddress: string }).remoteAddress;
}

async function tlsPublish(engine: Engine, hook: Stub, header: Buffer, splitPrefix = false): Promise<string> {
  const c = await RawRtmpClient.connectTls(engine.tlsPort!, { prefix: header, splitPrefix });
  cleanups.push(async () => c.destroy());
  c.sendC0C1();
  await c.waitHandshake();
  c.startPublish("k1");
  await waitFor(() => hook.requests[0], 10000, "hook request");
  await waitFor(() => c.onStatus()?.code === "NetStream.Publish.Start", 10000, "publish start");
  return (JSON.parse(hook.requests[0]!.body) as { remoteAddress: string }).remoteAddress;
}

const cases: Array<[string, Buffer, string]> = [
  ["v1 TCP4", v1("PROXY TCP4 203.0.113.7 10.0.0.1 56324 1935"), "203.0.113.7"],
  ["v1 TCP6", v1("PROXY TCP6 2001:db8::1 ::1 56324 1935"), "2001:db8::1"],
  ["v1 UNKNOWN -> peer address", v1("PROXY UNKNOWN"), "127.0.0.1"],
  ["v2 INET + TLV", v2Inet("198.51.100.9"), "198.51.100.9"],
  ["v2 INET6 + TLV", v2Inet6([0x2001, 0xdb8, 0, 0, 0, 0, 0, 0x42]), "2001:db8::42"],
  ["v2 LOCAL + TLV -> peer address", v2Local(), "127.0.0.1"],
  ["v2 UNSPEC + TLV -> peer address", v2Unspec(), "127.0.0.1"],
];

describe("V7 PROXY on RTMP", () => {
  for (const [name, header, expected] of cases) {
    it(`${name}: the hook gets ${expected}; header and first RTMP bytes in one write`, async () => {
      const { engine, hook } = await setup({ rtmp: { proxyProtocol: true } });
      expect(await plainPublish(engine, hook, header)).toBe(expected);
      const line = engine.logs().find((l) => l.msg === "publish accepted");
      expect(line).toBeDefined();
      // the close line carries the same source address
      engine.server.list().forEach((s) => engine.server.terminate(s.connectionId));
      const closed = await waitFor(() => engine.closedLogs()[0], 10000, "close line");
      expect(closed.remoteAddress).toBe(expected);
    });
  }

  it("bytes after the header are reported to onIngestBytes", async () => {
    let total = 0;
    const { engine, hook } = await setup({ rtmp: { proxyProtocol: true }, onIngestBytes: (n) => void (total += n) });
    const c = await RawRtmpClient.connect(engine.port);
    cleanups.push(async () => c.destroy());
    c.sendRaw(Buffer.concat([v1("PROXY TCP4 1.2.3.4 5.6.7.8 1 2"), C0C1]));
    await c.waitHandshake();
    // C0+C1 sent behind the header, then the client's C2 (1536 bytes): all of it counted
    await waitFor(() => total === C0C1.length + 1536, 5000, "all bytes counted");
    expect(hook.requests).toHaveLength(0);
  });

  it("bytes pipelined behind the header (through publish) stay unread while the admission hook is pending", async () => {
    let total = 0;
    let release: (() => void) | undefined;
    const hook = await startStubHook((_q, res) => {
      release = () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"allow":true,"streamId":"s1"}');
      };
      setTimeout(() => release?.(), 500);
    });
    cleanups.push(() => hook.close());
    const engine = await startEngine({ hookUrl: hook.url, rtmp: { proxyProtocol: true }, onIngestBytes: (n) => void (total += n) });
    cleanups.push(() => engine.stop());

    const w = new ChunkWriter();
    const cmd = (sid: number, ...v: Parameters<typeof encode>): Buffer => w.write(3, 20, sid, 0, encode(...v));
    const rtmp = Buffer.concat([
      C0C1,
      Buffer.alloc(1536), // C2, pipelined
      cmd(0, "connect", 1, { app: "live", tcUrl: "rtmp://127.0.0.1/live" }),
      cmd(0, "createStream", 2, null),
      cmd(1, "publish", 0, null, "k1", "live"),
    ]);
    const filler = Buffer.concat(Array.from({ length: 100 }, () => cmd(1, "noop", 0, null, "x".repeat(1000))));
    expect(filler.length).toBeGreaterThan(100_000);

    const s = net.connect({ host: "127.0.0.1", port: engine.port });
    s.on("error", () => undefined);
    cleanups.push(async () => void s.destroy());
    let seen = "";
    s.on("data", (d: Buffer) => (seen += d.toString("latin1")));
    s.write(Buffer.concat([v1("PROXY TCP4 1.2.3.4 5.6.7.8 1 2"), rtmp]));
    await waitFor(() => hook.requests[0], 10000, "hook request");
    await sleep(100);
    s.write(filler);
    await sleep(250); // the hook is still pending (500 ms)
    expect(seen).not.toContain("NetStream.Publish.Start");
    expect(total).toBe(rtmp.length);

    await waitFor(() => seen.includes("NetStream.Publish.Start"), 10000, "publish start");
    // once admitted, the buffered filler is read
    await waitFor(() => total === rtmp.length + filler.length, 10000, "filler ingested after admission");
    expect(engine.server.list()).toHaveLength(1);
  });

  it("the header alone, then the RTMP bytes later, also works", async () => {
    const { engine, hook } = await setup({ rtmp: { proxyProtocol: true } });
    const c = await RawRtmpClient.connect(engine.port);
    cleanups.push(async () => c.destroy());
    const h = v2Inet("198.51.100.9");
    c.sendRaw(h.subarray(0, 5));
    await sleep(50);
    c.sendRaw(h.subarray(5));
    await sleep(50);
    c.sendC0C1();
    await c.waitHandshake();
    c.startPublish("k1");
    await waitFor(() => hook.requests[0], 10000, "hook request");
    expect((JSON.parse(hook.requests[0]!.body) as { remoteAddress: string }).remoteAddress).toBe("198.51.100.9");
  });

  it("no header (RTMP bytes first), invalid header and oversized v2 length: closed, no hook request, nothing above debug", async () => {
    const { engine, hook } = await setup({ rtmp: { proxyProtocol: true } });
    for (const first of [C0C1, v1("PROXY TCP4 999.1.1.1 1.1.1.1 1 2"), v2Raw(0x21, 0x11, Buffer.alloc(0), 5000)]) {
      const c = await RawRtmpClient.connect(engine.port);
      cleanups.push(async () => c.destroy());
      c.sendRaw(first);
      await c.waitClosed();
    }
    expect(hook.requests).toHaveLength(0);
    expect(engine.sinks).toHaveLength(0);
    expect(engine.server.list()).toHaveLength(0);
    expect(engine.logs().filter((l) => l.level !== "debug")).toEqual([]);
    expect(engine.lines.filter((l) => l.includes("proxy header rejected"))).toHaveLength(3);
  });

  it("no header within idleTimeoutMs (nothing sent, or a partial header): closed, no hook request", async () => {
    const { engine, hook } = await setup({ rtmp: { proxyProtocol: true, idleTimeoutMs: 300 } });
    for (const partial of [undefined, v1("PROXY TCP4 1.2.3.4 5.6.7.8 1 2").subarray(0, 10)]) {
      const s = net.connect({ host: "127.0.0.1", port: engine.port });
      s.on("error", () => undefined);
      if (partial !== undefined) s.write(partial);
      const t0 = Date.now();
      await new Promise<void>((r) => s.on("close", () => r()));
      expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    }
    expect(hook.requests).toHaveLength(0);
    expect(engine.lines.filter((l) => l.includes("proxy header rejected"))).toHaveLength(2);
  });

  it("a PROXY header on a listener where it is disabled is not accepted as RTMP", async () => {
    const { engine } = await setup({});
    const c = await RawRtmpClient.connect(engine.port);
    cleanups.push(async () => c.destroy());
    c.sendRaw(Buffer.concat([v1("PROXY TCP4 1.2.3.4 5.6.7.8 1 2"), C0C1]));
    await c.waitClosed();
  });
});

describe("V7 PROXY on RTMPS", () => {
  for (const [name, header, expected] of cases) {
    it(`${name}: the hook gets ${expected}; header and TLS ClientHello in one write`, async () => {
      const { engine, hook } = await setup({ rtmps: { proxyProtocol: true } });
      expect(await tlsPublish(engine, hook, header)).toBe(expected);
      engine.server.list().forEach((s) => engine.server.terminate(s.connectionId));
      const closed = await waitFor(() => engine.closedLogs()[0], 10000, "close line");
      expect(closed.remoteAddress).toBe(expected);
    });
  }

  it("header first, TLS bytes later (nothing left over: no wrapper)", async () => {
    const { engine, hook } = await setup({ rtmps: { proxyProtocol: true } });
    expect(await tlsPublish(engine, hook, v1("PROXY TCP4 203.0.113.7 10.0.0.1 56324 1935"), true)).toBe("203.0.113.7");
  });

  it("closing a connection behind the Duplex wrapper frees the raw socket slot", async () => {
    const { engine } = await setup({ rtmp: { maxConnections: 1 }, rtmps: { proxyProtocol: true } });
    const c = await RawRtmpClient.connectTls(engine.tlsPort!, { prefix: v1("PROXY TCP4 1.2.3.4 5.6.7.8 1 2") });
    c.sendC0C1();
    await c.waitHandshake();
    c.destroy();
    let ok = false;
    const deadline = Date.now() + 10000;
    while (!ok && Date.now() < deadline) {
      try {
        const n = await RawRtmpClient.connectTls(engine.tlsPort!, { prefix: v1("PROXY TCP4 1.2.3.4 5.6.7.8 1 2") });
        n.sendC0C1();
        await n.waitHandshake(500);
        ok = true;
        n.destroy();
      } catch {
        await sleep(50);
      }
    }
    expect(ok).toBe(true);
  });

  it("no header (TLS bytes first) and an invalid header: closed, no hook request", async () => {
    const { engine, hook } = await setup({ rtmps: { proxyProtocol: true } });
    await expect(RawRtmpClient.connectTls(engine.tlsPort!)).rejects.toBeDefined();
    await expect(RawRtmpClient.connectTls(engine.tlsPort!, { prefix: v1("PROXY TCP4 999.1.1.1 1.1.1.1 1 2") })).rejects.toBeDefined();
    expect(hook.requests).toHaveLength(0);
    expect(engine.logs().filter((l) => l.level !== "debug")).toEqual([]);
  });

  it("no header within idleTimeoutMs: closed, no hook request", async () => {
    const { engine, hook } = await setup({ rtmp: { idleTimeoutMs: 300 }, rtmps: { proxyProtocol: true } });
    const s = net.connect({ host: "127.0.0.1", port: engine.tlsPort! });
    s.on("error", () => undefined);
    const t0 = Date.now();
    await new Promise<void>((r) => s.on("close", () => r()));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(hook.requests).toHaveLength(0);
  });

  it("RTMPS without PROXY still works and reports the peer address", async () => {
    const { engine, hook } = await setup({ rtmps: {} });
    const c = await RawRtmpClient.connectTls(engine.tlsPort!);
    cleanups.push(async () => c.destroy());
    c.sendC0C1();
    await c.waitHandshake();
    c.startPublish("k1");
    await waitFor(() => hook.requests[0], 10000, "hook request");
    expect((JSON.parse(hook.requests[0]!.body) as { remoteAddress: string }).remoteAddress).toBe("127.0.0.1");
  });
});
