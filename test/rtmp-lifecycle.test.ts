import { afterEach, describe, expect, it } from "vitest";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { RawRtmpClient } from "./helpers/rtmp-client.js";
import { HOOK_SECRET, killChildren, recordingObserver, spawnFfmpeg, startEngine, startStubHook, STREAM_KEY, waitFor, type Engine, type EngineOptions, type ObservedEvent } from "./helpers/harness.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await killChildren();
  for (const c of cleanups.splice(0).reverse()) await c();
});

interface Setup {
  engine: Engine;
  events: ObservedEvent[];
  /** Count read inside the observer's `closed` callback, per connectionId. */
  countAtClosed: Map<string, number>;
}

async function setup(opts: EngineOptions = {}): Promise<Setup> {
  const hook = await startHookServer({ secret: HOOK_SECRET, keys: { [STREAM_KEY]: "stream-1" }, port: 0, host: "127.0.0.1" });
  cleanups.push(() => hook.close());
  return setupWith(`http://127.0.0.1:${hook.port}/`, opts);
}

async function setupWith(hookUrl: string, opts: EngineOptions = {}): Promise<Setup> {
  const rec = recordingObserver();
  const countAtClosed = new Map<string, number>();
  let engine!: Engine;
  const observer = {
    ...rec.observer,
    closed: (s: Parameters<typeof rec.observer.closed>[0], r: Parameters<typeof rec.observer.closed>[1]) => {
      countAtClosed.set(s.connectionId, engine.server.connectionCount());
      rec.observer.closed(s, r);
    },
  };
  engine = await startEngine({ hookUrl, sink: { readyOnFirstVideo: true }, observer, ...opts });
  cleanups.push(() => engine.stop());
  return { engine, events: rec.events, countAtClosed };
}

const types = (events: ObservedEvent[]): string[] => events.map((e) => e.type);

/** Performs the RTMP command sequence up to `publish` on a raw client. */
async function rawPublish(port: number, key = STREAM_KEY): Promise<RawRtmpClient> {
  const c = await RawRtmpClient.connect(port);
  cleanups.push(async () => c.destroy());
  await c.handshake();
  c.connectApp();
  c.sendCommand(0, "createStream", 2, null);
  c.sendCommand(1, "publish", 3, null, key, "live");
  return c;
}

describe("P2 T1 lifecycle", () => {
  it("(1) observer sequence ready -> stalled -> recovered -> closed (SIGSTOP/SIGCONT)", async () => {
    const { engine, events } = await setup({ rtmp: { stallTimeoutMs: 1000, noMediaTimeoutMs: 20000 } });
    const ff = spawnFfmpeg(engine.port, STREAM_KEY);
    await waitFor(() => events.find((e) => e.type === "ready"), 20000, "ready");
    expect(types(events)).toEqual(["ready"]);
    ff.proc.kill("SIGSTOP");
    await waitFor(() => events.find((e) => e.type === "stalled"), 10000, "stalled");
    expect(engine.server.list()[0]).toMatchObject({ state: "ready", stalled: true });
    ff.proc.kill("SIGCONT");
    await waitFor(() => events.find((e) => e.type === "recovered"), 10000, "recovered");
    expect(engine.server.list()[0]).toMatchObject({ state: "ready", stalled: false });
    ff.proc.kill("SIGKILL");
    await waitFor(() => events.find((e) => e.type === "closed"), 10000, "closed");
    expect(types(events)).toEqual(["ready", "stalled", "recovered", "closed"]);
    const ids = new Set(events.map((e) => e.snapshot.connectionId));
    expect(ids.size).toBe(1);
    expect(events[3]).toMatchObject({ reason: "disconnected", snapshot: { streamId: "stream-1", state: "ready" } });
    expect(engine.server.connectionCount()).toBe(0);
  }, 60000);

  it("(2a) hook denial: closed exactly once, streamId null, not left in the registry", async () => {
    const stub = await startStubHook((_q, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"allow":false}');
    });
    cleanups.push(() => stub.close());
    const { engine, events, countAtClosed } = await setupWith(stub.url);
    spawnFfmpeg(engine.port, STREAM_KEY);
    await waitFor(() => events.length > 0, 20000, "closed");
    await new Promise((r) => setTimeout(r, 300));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "closed", reason: "rejected", snapshot: { streamId: null, state: "admitting", lastMediaAt: null } });
    expect(countAtClosed.get(events[0]!.snapshot.connectionId)).toBe(0);
    expect(engine.server.list()).toEqual([]);
    expect(stub.requests).toHaveLength(1);
  }, 30000);

  it("(2b) draining rejection: zero hook requests, closed once with streamId null, never registered; works again after draining off", async () => {
    const stub = await startStubHook((_q, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"allow":true,"streamId":"s-1"}');
    });
    cleanups.push(() => stub.close());
    const { engine, events, countAtClosed } = await setupWith(stub.url);
    engine.server.setDraining(true);
    const c = await rawPublish(engine.port);
    await c.until(() => events.length > 0, "closed event");
    await c.waitClosed();
    await new Promise((r) => setTimeout(r, 300));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "closed", reason: "rejected", snapshot: { streamId: null, state: "admitting" } });
    expect(countAtClosed.get(events[0]!.snapshot.connectionId)).toBe(0);
    expect(stub.requests).toHaveLength(0);
    expect(engine.server.list()).toEqual([]);
    const closedLog = engine.closedLogs()[0]!;
    expect(closedLog).toMatchObject({ reason: "rejected", detail: "draining" });
    // The peer got NetStream.Publish.BadName.
    expect(c.messages.some((m) => m.type === 20 && m.payload.includes(Buffer.from("NetStream.Publish.BadName")))).toBe(true);

    engine.server.setDraining(false);
    const ff = spawnFfmpeg(engine.port, STREAM_KEY);
    await waitFor(() => events.find((e) => e.type === "ready"), 20000, "ready after draining off");
    expect(stub.requests).toHaveLength(1);
    expect(engine.server.connectionCount()).toBe(1);
    ff.proc.kill("SIGKILL");
    await waitFor(() => events.filter((e) => e.type === "closed").length === 2, 10000, "second closed");
  }, 40000);

  it("(3a) terminate while admitting: hook aborted, closed once with terminated, registry empty", async () => {
    const aborted: Promise<void>[] = [];
    const stub = await startStubHook((req) => {
      aborted.push(new Promise<void>((r) => req.on("close", () => r())));
    });
    cleanups.push(() => stub.close());
    const { engine, events, countAtClosed } = await setupWith(stub.url);
    const c = await rawPublish(engine.port);
    await waitFor(() => stub.requests.length === 1 && engine.server.list()[0], 10000, "hook request pending");
    const snap = engine.server.list()[0]!;
    expect(snap).toMatchObject({ state: "admitting", streamId: null, stalled: false, lastMediaAt: null });
    expect(engine.server.terminate(snap.connectionId)).toBe(true);
    expect(engine.server.connectionCount()).toBe(0);
    expect(engine.server.get(snap.connectionId)).toBeUndefined();
    await Promise.race([Promise.all(aborted), new Promise((_r, rej) => setTimeout(() => rej(new Error("hook request not aborted")), 5000))]);
    await c.waitClosed();
    await new Promise((r) => setTimeout(r, 200));
    expect(types(events)).toEqual(["closed"]);
    expect(events[0]).toMatchObject({ reason: "terminated", snapshot: { connectionId: snap.connectionId, streamId: null, state: "admitting" } });
    expect(countAtClosed.get(snap.connectionId)).toBe(0);
    expect(engine.closedLogs()).toHaveLength(1);
    expect(engine.closedLogs()[0]).toMatchObject({ reason: "terminated" });
    expect(engine.server.terminate(snap.connectionId)).toBe(false);
    expect(engine.sinks).toHaveLength(0);
  }, 30000);

  it("(3b) terminate while ready: reason terminated, true then false", async () => {
    const { engine, events, countAtClosed } = await setup();
    const ff = spawnFfmpeg(engine.port, STREAM_KEY);
    await waitFor(() => events.find((e) => e.type === "ready"), 20000, "ready");
    const id = engine.server.list()[0]!.connectionId;
    expect(engine.server.terminate(id)).toBe(true);
    expect(engine.server.terminate(id)).toBe(false);
    expect(engine.server.terminate("no-such-id")).toBe(false);
    await waitFor(() => events.find((e) => e.type === "closed"), 10000, "closed");
    await new Promise((r) => setTimeout(r, 300));
    expect(types(events)).toEqual(["ready", "closed"]);
    expect(events[1]).toMatchObject({ reason: "terminated", snapshot: { connectionId: id, streamId: "stream-1", state: "ready" } });
    expect(countAtClosed.get(id)).toBe(0);
    expect(engine.sinks[0]!.closes).toEqual(["terminated"]);
    expect(engine.server.list()).toEqual([]);
    ff.proc.kill("SIGKILL");
  }, 40000);

  it("(4) V7: a short maxConnectionDurationMs closes a live stream with max_duration", async () => {
    const { engine, events } = await setup({ rtmp: { maxConnectionDurationMs: 1500 } });
    const t0 = Date.now();
    const ff = spawnFfmpeg(engine.port, STREAM_KEY);
    await waitFor(() => events.find((e) => e.type === "ready"), 20000, "ready");
    const closed = await waitFor(() => events.find((e) => e.type === "closed"), 20000, "closed");
    expect(closed.reason).toBe("max_duration");
    expect(Date.now() - closed.snapshot.startedAt).toBeGreaterThanOrEqual(1400);
    expect(Date.now() - t0).toBeLessThan(15000);
    expect(engine.closedLogs()[0]).toMatchObject({ reason: "max_duration" });
    expect(engine.sinks[0]!.closes).toEqual(["max_duration"]);
    expect(engine.server.connectionCount()).toBe(0);
    ff.proc.kill("SIGKILL");
  }, 40000);

  it("(5) snapshot: list/get fields and states; lastMediaAt advances; connectionCount matches", async () => {
    const { engine, events } = await setup();
    expect(engine.server.list()).toEqual([]);
    expect(engine.server.connectionCount()).toBe(0);
    const before = Date.now();
    const ff = spawnFfmpeg(engine.port, STREAM_KEY);
    await waitFor(() => events.find((e) => e.type === "ready"), 20000, "ready");
    const list = engine.server.list();
    expect(list).toHaveLength(1);
    expect(engine.server.connectionCount()).toBe(1);
    const a = list[0]!;
    expect(Object.keys(a).sort()).toEqual(["connectionId", "lastMediaAt", "stalled", "startedAt", "state", "streamId"]);
    expect(a).toMatchObject({ streamId: "stream-1", state: "ready", stalled: false });
    expect(a.startedAt).toBeGreaterThanOrEqual(before - 50);
    expect(a.startedAt).toBeLessThanOrEqual(Date.now());
    expect(a.lastMediaAt).not.toBeNull();
    expect(engine.server.get(a.connectionId)).toMatchObject({ connectionId: a.connectionId, state: "ready" });
    expect(engine.server.get("nope")).toBeUndefined();
    const t1 = engine.server.get(a.connectionId)!.lastMediaAt!;
    const b = await waitFor(() => {
      const s = engine.server.get(a.connectionId);
      return s !== undefined && s.lastMediaAt !== null && s.lastMediaAt > t1 ? s : undefined;
    }, 5000, "lastMediaAt to advance");
    expect(b.startedAt).toBe(a.startedAt);
    expect(events[0]!.snapshot.connectionId).toBe(a.connectionId);
    ff.proc.kill("SIGKILL");
    await waitFor(() => events.find((e) => e.type === "closed"), 10000, "closed");
    expect(engine.server.connectionCount()).toBe(0);
    expect(engine.server.get(a.connectionId)).toBeUndefined();
  }, 40000);

  it("(5b) state publishing: admitted but sink not ready", async () => {
    const { engine, events } = await setup({ sink: { readyOnFirstVideo: false } });
    const ff = spawnFfmpeg(engine.port, STREAM_KEY);
    const s = await waitFor(() => {
      const x = engine.server.list()[0];
      return x !== undefined && x.lastMediaAt !== null ? x : undefined;
    }, 20000, "publishing snapshot");
    expect(s).toMatchObject({ state: "publishing", streamId: "stream-1", stalled: false });
    expect(events).toEqual([]);
    ff.proc.kill("SIGKILL");
    await waitFor(() => events.find((e) => e.type === "closed"), 10000, "closed");
    expect(types(events)).toEqual(["closed"]);
  }, 40000);

  it("server shutdown closes live connections with reason shutdown", async () => {
    const { engine, events } = await setup();
    spawnFfmpeg(engine.port, STREAM_KEY);
    await waitFor(() => events.find((e) => e.type === "ready"), 20000, "ready");
    await engine.server.close();
    expect(events.at(-1)).toMatchObject({ type: "closed", reason: "shutdown" });
    expect(engine.sinks[0]!.closes).toEqual(["shutdown"]);
    expect(types(events).filter((t) => t === "closed")).toHaveLength(1);
  }, 40000);
});
