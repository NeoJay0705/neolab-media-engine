import { afterEach, describe, expect, it } from "vitest";
import { encode } from "../src/rtmp/amf0.js";
import { ChunkWriter } from "../src/rtmp/chunk.js";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { HOOK_SECRET, startEngine, startStubHook, waitFor, type Engine } from "./helpers/harness.js";
import { RawRtmpClient } from "./helpers/rtmp-client.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function engineAndClient(rtmp: Record<string, number> = {}): Promise<{ engine: Engine; client: RawRtmpClient }> {
  const engine = await startEngine({ rtmp, hookUrl: "http://127.0.0.1:1/hook" });
  cleanups.push(() => engine.stop());
  const client = await RawRtmpClient.connect(engine.port);
  cleanups.push(async () => client.destroy());
  return { engine, client };
}

async function expectProtocolError(engine: Engine, client: RawRtmpClient): Promise<void> {
  const closed = await waitFor(() => engine.closedLogs()[0], 10000, "close log");
  expect(closed).toMatchObject({ reason: "protocol_error" });
  await client.waitClosed();
  expect(engine.closedLogs()).toHaveLength(1);
  expect(engine.sinks).toHaveLength(0);
}

describe("V10 protocol errors", () => {
  it("C0 version != 3", async () => {
    const { engine, client } = await engineAndClient();
    client.sendC0C1(6);
    await expectProtocolError(engine, client);
  });

  it("publish before connect", async () => {
    const { engine, client } = await engineAndClient();
    await client.handshake();
    client.sendCommand(1, "publish", 0, null, "somekey", "live");
    await expectProtocolError(engine, client);
  });

  it("publish before createStream", async () => {
    const { engine, client } = await engineAndClient();
    await client.handshake();
    client.connectApp();
    client.sendCommand(1, "publish", 0, null, "somekey", "live");
    await expectProtocolError(engine, client);
  });

  it("second publish", async () => {
    const hook = await startHookServer({ secret: HOOK_SECRET, keys: { k1: "id1" }, port: 0, host: "127.0.0.1" });
    cleanups.push(() => hook.close());
    const engine = await startEngine({ hookUrl: `http://127.0.0.1:${hook.port}/` });
    cleanups.push(() => engine.stop());
    const client = await RawRtmpClient.connect(engine.port);
    cleanups.push(async () => client.destroy());
    await client.handshake();
    client.connectApp();
    client.sendCommand(0, "createStream", 2, null);
    client.sendCommand(1, "publish", 0, null, "k1", "live");
    await waitFor(() => client.messages.some((m) => m.type === 20 && m.payload.includes(Buffer.from("NetStream.Publish.Start"))), 10000, "publish start");
    client.sendCommand(1, "publish", 0, null, "k1", "live");
    const closed = await waitFor(() => engine.closedLogs()[0], 10000, "close log");
    expect(closed).toMatchObject({ reason: "protocol_error", streamId: "id1" });
    expect(engine.sinks[0]!.closes).toEqual(["protocol_error"]);
    await client.waitClosed();
  });

  it("media pipelined right behind publish is held until admission, then delivered", async () => {
    const hook = await startStubHook((_q, res) => {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"allow":true,"streamId":"id9"}');
      }, 300);
    });
    cleanups.push(() => hook.close());
    const engine = await startEngine({ hookUrl: hook.url });
    cleanups.push(() => engine.stop());
    const client = await RawRtmpClient.connect(engine.port);
    cleanups.push(async () => client.destroy());
    await client.handshake();
    client.connectApp();
    client.sendCommand(0, "createStream", 2, null);
    // publish and a video message in ONE write
    const w = new ChunkWriter();
    client.sendRaw(Buffer.concat([w.write(3, 20, 1, 0, encode("publish", 0, null, "k", "live")), w.write(6, 9, 1, 777, Buffer.from([1, 2, 3]))]));
    await new Promise((r) => setTimeout(r, 100));
    expect(engine.sinks).toHaveLength(0);
    expect(engine.closedLogs()).toHaveLength(0);
    const sink = await waitFor(() => engine.sinks[0], 10000, "sink");
    await waitFor(() => sink.video.length === 1, 10000, "video");
    expect(sink.video[0]).toEqual({ ts: 777, len: 3 });
    expect(sink.info.streamId).toBe("id9");
  });

  it("message length > maxMessageBytes", async () => {
    const { engine, client } = await engineAndClient({ maxMessageBytes: 1024 });
    await client.handshake();
    client.connectApp();
    // fmt 0 header announcing a 2000-byte video message
    client.sendRaw(Buffer.from([0x06, 0, 0, 0, 0, 0x07, 0xd0, 9, 1, 0, 0, 0]));
    await expectProtocolError(engine, client);
  });

  for (const size of [0, 65537]) {
    it(`peer Set Chunk Size ${size}`, async () => {
      const { engine, client } = await engineAndClient();
      await client.handshake();
      client.setChunkSize(size);
      await expectProtocolError(engine, client);
    });
  }

  it("AMF3 command, aggregate message and media before admission", async () => {
    for (const [type, payload] of [
      [17, Buffer.concat([Buffer.from([0]), encode("connect", 1, {})])],
      [22, Buffer.alloc(4)],
      [9, Buffer.alloc(4)],
    ] as const) {
      const { engine, client } = await engineAndClient();
      await client.handshake();
      if (type === 9) {
        client.connectApp();
      }
      client.sendMessage(4, type, 1, 0, payload);
      await expectProtocolError(engine, client);
    }
  });

  it("answers connect/createStream and PingRequest", async () => {
    const { client } = await engineAndClient();
    await client.handshake();
    client.connectApp();
    await waitFor(() => client.messages.filter((m) => m.type === 20).length >= 1, 10000, "connect result");
    const types = client.messages.map((m) => m.type);
    expect(types.slice(0, 3)).toEqual([5, 6, 20]) // Set Chunk Size is consumed by the client's parser;
    const result = client.messages.find((m) => m.type === 20)!.payload;
    expect(result.includes(Buffer.from("NetConnection.Connect.Success"))).toBe(true);
    expect(result.includes(Buffer.from("FMS/3,0,1,123"))).toBe(true);
    client.sendCommand(0, "releaseStream", 2, null, "k");
    client.sendCommand(0, "FCPublish", 0, null, "k"); // txn 0: no reply
    client.sendCommand(0, "createStream", 3, null);
    const ping = Buffer.alloc(6);
    ping.writeUInt16BE(6, 0);
    ping.writeUInt32BE(1234, 2);
    client.sendMessage(2, 4, 0, 0, ping);
    await waitFor(() => client.messages.some((m) => m.type === 4), 10000, "ping response");
    const pong = client.messages.find((m) => m.type === 4)!.payload;
    expect([pong.readUInt16BE(0), pong.readUInt32BE(2)]).toEqual([7, 1234]);
    const cmdResults = client.messages.filter((m) => m.type === 20).length;
    expect(cmdResults).toBe(3); // connect, releaseStream, createStream
  });

  it("closes a peer that never reads once the write backlog exceeds 256 KiB", async () => {
    const { engine, client } = await engineAndClient();
    await client.handshake();
    client.socket.pause(); // never read the replies
    const ping = Buffer.alloc(6);
    ping.writeUInt16BE(6, 0);
    const w = new ChunkWriter();
    const one = w.write(2, 4, 0, 0, ping);
    const batch = Buffer.concat(Array.from({ length: 5000 }, () => one));
    const deadline = Date.now() + 20000;
    while (engine.closedLogs().length === 0 && Date.now() < deadline) {
      if (client.socket.destroyed) break;
      if (!client.socket.write(batch)) await new Promise((r) => client.socket.once("drain", r));
      await new Promise((r) => setImmediate(r));
    }
    const closed = await waitFor(() => engine.closedLogs()[0], 10000, "close log");
    expect(closed).toMatchObject({ reason: "disconnected", detail: "write_backpressure" });
    expect(engine.closedLogs()).toHaveLength(1);
  }, 40000);

  it("sends Acknowledgement when the peer window is crossed", async () => {
    const { client } = await engineAndClient();
    await client.handshake();
    const w = Buffer.alloc(4);
    w.writeUInt32BE(200);
    client.sendMessage(2, 5, 0, 0, w);
    client.connectApp();
    await waitFor(() => client.messages.some((m) => m.type === 3), 10000, "ack");
    expect(client.messages.find((m) => m.type === 3)!.payload.readUInt32BE(0)).toBeGreaterThanOrEqual(200);
  });
});
