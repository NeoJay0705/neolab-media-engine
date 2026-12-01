import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { decodeAll } from "../src/rtmp/amf0.js";
import { RawRtmpClient } from "./helpers/rtmp-client.js";
import { callHook } from "../src/admission/hook.js";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { closedPortUrl, HOOK_SECRET, killChildren, spawnFfmpeg, startEngine, startStubHook, STREAM_KEY, waitFor, type Stub } from "./helpers/harness.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await killChildren();
  for (const c of cleanups.splice(0).reverse()) await c();
});

const json = (res: ServerResponse, status: number, body: string): void => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
};

interface DenyCase {
  name: string;
  detail: string;
  setup: () => Promise<{ url: string; timeoutMs?: number }>;
}

const stubCase = (name: string, detail: string, respond: (res: ServerResponse) => void, timeoutMs?: number): DenyCase => ({
  name,
  detail,
  setup: async () => {
    const stub: Stub = await startStubHook((_req, res) => respond(res));
    cleanups.push(() => stub.close());
    return { url: stub.url, ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  },
});

const denyCases: DenyCase[] = [
  stubCase("allow:false", "hook_denied", (res) => json(res, 200, '{"allow":false}')),
  {
    name: "unreachable (closed port)",
    detail: "hook_unreachable",
    setup: async () => ({ url: await closedPortUrl() }),
  },
  stubCase("timeout (never answers)", "hook_timeout", () => undefined, 300),
  stubCase("non-200", "hook_status", (res) => json(res, 500, '{"allow":true,"streamId":"s1"}')),
  stubCase("invalid JSON", "hook_invalid", (res) => json(res, 200, "not json{")),
  stubCase("missing streamId", "hook_invalid", (res) => json(res, 200, '{"allow":true}')),
  stubCase("invalid transcode ladder (P9: fail closed)", "hook_invalid", (res) => json(res, 200, '{"allow":true,"streamId":"s1","transcode":[{"p":1}]}')),
];

describe("V2 admission", () => {
  for (const c of denyCases) {
    it(`${c.name} -> rejected, publish fails, sink never created`, async () => {
      const { url, timeoutMs } = await c.setup();
      const engine = await startEngine({ hookUrl: url, ...(timeoutMs === undefined ? {} : { hookTimeoutMs: timeoutMs }) });
      cleanups.push(() => engine.stop());
      const ff = spawnFfmpeg(engine.port, STREAM_KEY);
      const closed = await waitFor(() => engine.closedLogs()[0], 20000, "connection closed line");
      expect(closed).toMatchObject({ reason: "rejected", detail: c.detail });
      expect(typeof closed.connectionId).toBe("string");
      const exit = await ff.exit;
      expect(exit.code === 0).toBe(false);
      expect(engine.sinks).toHaveLength(0);
      expect(engine.closedLogs()).toHaveLength(1);
      for (const l of engine.lines) {
        expect(l).not.toContain(STREAM_KEY);
        expect(l).not.toContain(HOOK_SECRET);
      }
    }, 30000);
  }

  it("a denied publish sends onStatus NetStream.Publish.BadName to the client", async () => {
    const stub = await startStubHook((_q, res) => json(res, 200, '{"allow":false}'));
    cleanups.push(() => stub.close());
    const engine = await startEngine({ hookUrl: stub.url });
    cleanups.push(() => engine.stop());
    const client = await RawRtmpClient.connect(engine.port);
    cleanups.push(async () => client.destroy());
    await client.handshake();
    client.connectApp();
    client.sendCommand(0, "createStream", 2, null);
    client.sendCommand(1, "publish", 0, null, "somekey", "live");
    const status = await waitFor(
      () => {
        for (const m of client.messages) {
          if (m.type !== 20) continue;
          const v = decodeAll(m.payload);
          if (v[0] === "onStatus") return v[3] as Record<string, unknown>;
        }
        return undefined;
      },
      10000,
      "onStatus",
    );
    expect(status).toMatchObject({ level: "error", code: "NetStream.Publish.BadName" });
    await client.waitClosed();
    expect(engine.closedLogs()[0]).toMatchObject({ reason: "rejected", detail: "hook_denied" });
    expect(engine.sinks).toHaveLength(0);
  });

  it("allow path via the example hook server: sink gets audio+video; hook request is complete", async () => {
    const seen: Array<{ headers: Record<string, unknown>; body: Record<string, unknown> }> = [];
    const hook = await startHookServer({
      secret: HOOK_SECRET,
      keys: { [STREAM_KEY]: "stream-42" },
      port: 0,
      host: "127.0.0.1",
      onRequest: (i: { headers: Record<string, unknown>; body: unknown }) => void seen.push({ headers: i.headers, body: i.body as Record<string, unknown> }),
    });
    cleanups.push(() => hook.close());
    const engine = await startEngine({ hookUrl: `http://127.0.0.1:${hook.port}/admit` });
    cleanups.push(() => engine.stop());
    const ff = spawnFfmpeg(engine.port, STREAM_KEY);

    const sink = await waitFor(() => engine.sinks[0], 20000, "sink");
    await waitFor(() => sink.audio.length > 3 && sink.video.length > 3, 20000, "media");
    expect(sink.info.streamId).toBe("stream-42");
    expect(sink.info.app).toBe("live");
    expect(sink.audio[0]!.len).toBeGreaterThan(0);
    // timestamps are absolute and non-decreasing per track
    for (const t of [sink.audio, sink.video]) for (let i = 1; i < t.length; i++) expect(t[i]!.ts).toBeGreaterThanOrEqual(t[i - 1]!.ts);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${HOOK_SECRET}`);
    expect(seen[0]!.headers["content-type"]).toBe("application/json");
    const b = seen[0]!.body;
    expect(Object.keys(b).sort()).toEqual(["app", "bootId", "connectionId", "nodeId", "remoteAddress", "streamKey"]);
    expect(b.connectionId).toMatch(UUID_RE);
    expect(b.connectionId).toBe(sink.info.connectionId);
    expect(b).toMatchObject({ nodeId: "node-test", bootId: "boot-test", app: "live", streamKey: STREAM_KEY, remoteAddress: "127.0.0.1" });

    ff.proc.kill("SIGKILL");
    await waitFor(() => engine.closedLogs()[0], 20000, "close");
    for (const l of engine.lines) {
      expect(l).not.toContain(STREAM_KEY);
      expect(l).not.toContain(HOOK_SECRET);
    }
  }, 40000);

  it("example hook server answers 401 without the right bearer and allow:false for unknown keys", async () => {
    const hook = await startHookServer({ secret: "s", keys: { k: "id" }, port: 0, host: "127.0.0.1" });
    cleanups.push(() => hook.close());
    const url = `http://127.0.0.1:${hook.port}/`;
    const post = (auth: string | undefined, key: string): Promise<Response> =>
      fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: auth } : {}) }, body: JSON.stringify({ streamKey: key }) });
    expect((await post(undefined, "k")).status).toBe(401);
    expect((await post("Bearer wrong", "k")).status).toBe(401);
    expect(await (await post("Bearer s", "k")).json()).toEqual({ allow: true, streamId: "id" });
    expect(await (await post("Bearer s", "nope")).json()).toEqual({ allow: false });
    expect(await (await post("Bearer s", "constructor")).json()).toEqual({ allow: false });
  });
});

describe("callHook", () => {
  it("does not follow redirects", async () => {
    const target = await startStubHook((_q, res) => json(res, 200, '{"allow":true,"streamId":"x"}'));
    cleanups.push(() => target.close());
    const redirector = await startStubHook((_q, res) => {
      res.writeHead(302, { Location: target.url });
      res.end();
    });
    cleanups.push(() => redirector.close());
    const r = await callHook(
      { url: redirector.url, secret: "s", timeoutMs: 2000, maxConcurrent: 100 },
      { connectionId: "c", nodeId: "n", bootId: "b", app: "live", streamKey: "k", remoteAddress: "127.0.0.1" },
    );
    expect(r).toEqual({ allowed: false, detail: "hook_status" });
    expect(target.requests).toHaveLength(0);
  });

  it("accepts transcode: []", async () => {
    const s = await startStubHook((_q, res) => json(res, 200, '{"allow":true,"streamId":"x","transcode":[]}'));
    cleanups.push(() => s.close());
    const r = await callHook({ url: s.url, secret: "s", timeoutMs: 2000, maxConcurrent: 100 }, { connectionId: "c", nodeId: "n", bootId: "b", app: "live", streamKey: "k", remoteAddress: "r" });
    expect(r).toEqual({ allowed: true, streamId: "x", transcode: [], record: false });
  });
});


