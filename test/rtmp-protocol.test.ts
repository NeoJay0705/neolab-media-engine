import { afterEach, describe, expect, it } from "vitest";
import { encode } from "../src/rtmp/amf0.js";
import { ChunkWriter } from "../src/rtmp/chunk.js";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { HOOK_SECRET, startEngine, startStubHook, waitFor, type Engine } from "./helpers/harness.js";
import { buildAggregatePayload, buildDigestC1, c1Digest, RawRtmpClient, type DigestScheme, type FlvTag } from "./helpers/rtmp-client.js";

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

  it("aggregate message and media before admission", async () => {
    // an aggregate is no longer rejected as such (V5): a truncated one, and one whose media sub-message precedes admission, are
    for (const [type, payload] of [
      [22, Buffer.alloc(4)],
      [22, buildAggregatePayload([{ type: 9, ts: 0, payload: Buffer.alloc(4) }])],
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

// ---------------------------------------------------------------- V5 (R3.16)

const hasStatus = (c: RawRtmpClient, code: string): boolean => c.messages.some((m) => m.type === 20 && m.payload.includes(Buffer.from(code)));

async function admitted(amf3 = false): Promise<{ engine: Engine; client: RawRtmpClient }> {
  const hook = await startHookServer({ secret: HOOK_SECRET, keys: { k1: "id1" }, port: 0, host: "127.0.0.1" });
  cleanups.push(() => hook.close());
  const engine = await startEngine({ hookUrl: `http://127.0.0.1:${hook.port}/` });
  cleanups.push(() => engine.stop());
  const client = await RawRtmpClient.connect(engine.port);
  cleanups.push(async () => client.destroy());
  await client.handshake();
  client.amf3Commands = amf3;
  client.startPublish("k1");
  await waitFor(() => hasStatus(client, "NetStream.Publish.Start"), 10000, "publish start");
  client.amf3Commands = false;
  return { engine, client };
}

async function expectAdmittedProtocolError(engine: Engine, client: RawRtmpClient): Promise<void> {
  const closed = await waitFor(() => engine.closedLogs()[0], 10000, "close log");
  expect(closed).toMatchObject({ reason: "protocol_error", streamId: "id1" });
  await client.waitClosed();
  expect(engine.sinks[0]!.closes).toEqual(["protocol_error"]);
}

const tag = (type: number, ts: number, len: number): FlvTag => ({ type, ts, payload: Buffer.alloc(len, 1) });

describe("V5 RTMP compatibility (R3.16)", () => {
  for (const scheme of [772, 8] as DigestScheme[]) {
    it(`digest handshake, scheme ${scheme}: S1 and S2 digests verify, then connect works`, async () => {
      const { client } = await engineAndClient();
      const r = await client.handshakeDigest(scheme);
      expect(r.s1).toBe(true);
      expect(r.s2).toBe(true);
      expect(r.s1Version).not.toBe(0);
      client.connectApp();
      await waitFor(() => hasStatus(client, "NetConnection.Connect.Success"), 10000, "connect result");
    });
  }

  it("C1 with version 0 (even with a valid digest) gets the simple echo", async () => {
    const { client } = await engineAndClient();
    const c1 = buildDigestC1(772, 0);
    expect(c1.readUInt32BE(4)).toBe(0);
    expect(c1Digest(c1, 772)).toBeDefined(); // the digest is valid: only the version-0 guard can produce the simple echo
    client.sendC0C1(3, c1);
    await client.waitHandshake();
    const r = client.hsReply!;
    expect(r.subarray(1 + 4, 1 + 8).equals(Buffer.alloc(4))).toBe(true);
    expect(r.subarray(1 + 1536).equals(c1)).toBe(true);
  });

  it("C1 with a non-zero version but no valid digest gets the simple echo", async () => {
    const { client } = await engineAndClient();
    const c1 = Buffer.alloc(1536, 7);
    c1.writeUInt32BE(0x80000702, 4);
    client.sendC0C1(3, c1);
    await client.waitHandshake();
    const r = client.hsReply!;
    expect(r.subarray(1 + 4, 1 + 8).equals(Buffer.alloc(4))).toBe(true);
    expect(r.subarray(1 + 1536).equals(c1)).toBe(true);
    client.connectApp();
    await waitFor(() => hasStatus(client, "NetConnection.Connect.Success"), 10000, "connect result");
  });

  it("aggregate sub-messages reach the sink with D15 timestamps (data is ignored)", async () => {
    const { engine, client } = await admitted();
    // first sub-message at 5000: output = aggregateTs + subTs - 5000
    client.sendAggregate(1, 100, [tag(9, 5000, 3), tag(8, 5010, 4), tag(18, 5015, 5), tag(15, 5016, 2), tag(9, 5040, 6)]);
    const sink = engine.sinks[0]!;
    await waitFor(() => sink.video.length === 2 && sink.audio.length === 1, 10000, "aggregate media");
    expect(sink.video).toEqual([
      { ts: 100, len: 3 },
      { ts: 140, len: 6 },
    ]);
    expect(sink.audio).toEqual([{ ts: 110, len: 4 }]);
    expect(engine.closedLogs()).toHaveLength(0);
  });

  it("aggregate timestamps: sub-timestamp extension byte, and wrap across 2^32", async () => {
    const { engine, client } = await admitted();
    // first sub ts 0x01000000 (extension byte 1): offsets 0 and 30 relative to the aggregate ts
    client.sendAggregate(1, 0xfffffff0, [tag(8, 0x01000000, 2), tag(8, 0x0100001e, 2), tag(9, 0x01000100, 2)]);
    // first sub-message later than a following one: negative delta wraps (>>> 0)
    client.sendAggregate(1, 50, [tag(9, 1000, 1), tag(9, 990, 1)]);
    const sink = engine.sinks[0]!;
    await waitFor(() => sink.video.length === 3 && sink.audio.length === 2, 10000, "aggregates");
    expect(sink.audio.map((a) => a.ts)).toEqual([0xfffffff0, 0xfffffff0 + 30 - 2 ** 32]);
    expect(sink.video.map((v) => v.ts)).toEqual([(0xfffffff0 + 256) % 2 ** 32, 50, 40]);
    expect(engine.closedLogs()).toHaveLength(0);
  });

  it("aggregate: an empty payload is accepted, an empty tag (size 0) is dispatched", async () => {
    const { engine, client } = await admitted();
    client.sendMessage(6, 22, 1, 0, Buffer.alloc(0));
    client.sendAggregate(1, 7, [tag(9, 0, 0)]);
    const sink = engine.sinks[0]!;
    await waitFor(() => sink.video.length === 1, 10000, "empty tag");
    expect(sink.video[0]).toEqual({ ts: 7, len: 0 });
    expect(engine.closedLogs()).toHaveLength(0);
  });

  describe("malformed aggregates -> protocol_error", () => {
    const full = buildAggregatePayload([tag(9, 0, 8)]);
    const cases: Array<[string, Buffer]> = [
      ["tag header cut short", full.subarray(0, 7)],
      ["tag data cut short", full.subarray(0, 15)],
      ["previous-tag-size missing", full.subarray(0, full.length - 4)],
      ["trailing bytes shorter than a tag header", Buffer.concat([full, Buffer.alloc(5)])],
      ["nested aggregate", buildAggregatePayload([{ type: 22, ts: 0, payload: buildAggregatePayload([tag(9, 0, 2)]) }])],
      ["command sub-message", buildAggregatePayload([{ type: 20, ts: 0, payload: encode("x", 0) }])],
      ["unknown sub-message type", buildAggregatePayload([tag(9, 0, 2), tag(1, 0, 4)])],
    ];
    for (const [name, payload] of cases) {
      it(name, async () => {
        const { engine, client } = await admitted();
        client.sendMessage(6, 22, 1, 0, payload);
        await expectAdmittedProtocolError(engine, client);
      });
    }

    it("sub-messages before the malformed tag are still delivered, none after", async () => {
      const { engine, client } = await admitted();
      client.sendMessage(6, 22, 1, 0, Buffer.concat([buildAggregatePayload([tag(9, 0, 2)]), buildAggregatePayload([tag(22, 0, 1), tag(9, 0, 3)])]));
      await expectAdmittedProtocolError(engine, client);
      expect(engine.sinks[0]!.video).toEqual([{ ts: 0, len: 2 }]);
    });
  });

  it("AMF3 command (type 17, leading 0): connect, createStream and publish are admitted", async () => {
    const { engine, client } = await admitted(true);
    expect(engine.sinks[0]!.info.streamId).toBe("id1");
    expect(hasStatus(client, "NetConnection.Connect.Success")).toBe(true);
    expect(client.messages.filter((m) => m.type === 20).length).toBeGreaterThanOrEqual(3); // connect, createStream, onStatus
    expect(engine.closedLogs()).toHaveLength(0);
  });

  it("type 17 with a non-zero first byte -> protocol_error", async () => {
    const { engine, client } = await engineAndClient();
    await client.handshake();
    client.sendMessage(3, 17, 0, 0, Buffer.concat([Buffer.from([3]), encode("connect", 1, { app: "live" })]));
    await expectProtocolError(engine, client);
  });

  it("type 17 with an empty payload -> protocol_error", async () => {
    const { engine, client } = await engineAndClient();
    await client.handshake();
    client.sendMessage(3, 17, 0, 0, Buffer.alloc(0));
    await expectProtocolError(engine, client);
  });

  it("type 15 (AMF3 data) is ignored, also before admission", async () => {
    const { engine, client } = await engineAndClient();
    await client.handshake();
    client.sendData3(0, "@setDataFrame", "onMetaData", { width: 1 });
    client.connectApp();
    await waitFor(() => hasStatus(client, "NetConnection.Connect.Success"), 10000, "connect result");
    expect(engine.closedLogs()).toHaveLength(0);
    const adm = await admitted();
    adm.client.sendData3(1, "@setDataFrame", "onMetaData", { width: 1 });
    adm.client.sendMessage(6, 9, 1, 5, Buffer.alloc(3));
    await waitFor(() => adm.engine.sinks[0]!.video.length === 1, 10000, "video after type 15");
    expect(adm.engine.closedLogs()).toHaveLength(0);
    expect(adm.engine.sinks[0]!.video[0]).toEqual({ ts: 5, len: 3 });
  });
});
