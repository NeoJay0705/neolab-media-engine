import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { HOOK_SECRET, killChildren, spawnFfmpeg, startEngine, STREAM_KEY, waitFor, type Engine } from "./helpers/harness.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await killChildren();
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(rtmp: Record<string, number>, readyOnFirstVideo: boolean): Promise<Engine> {
  const hook = await startHookServer({ secret: HOOK_SECRET, keys: { [STREAM_KEY]: "stream-1" }, port: 0, host: "127.0.0.1" });
  cleanups.push(() => hook.close());
  const engine = await startEngine({ hookUrl: `http://127.0.0.1:${hook.port}/`, rtmp, sink: { readyOnFirstVideo } });
  cleanups.push(() => engine.stop());
  return engine;
}

describe("V6 timeouts", () => {
  it("(a) idle before publish: silent close, no connectionId", async () => {
    const engine = await setup({ idleTimeoutMs: 300 }, false);
    const sock = net.connect({ host: "127.0.0.1", port: engine.port });
    sock.on("error", () => undefined);
    const t0 = Date.now();
    await new Promise<void>((r) => sock.on("close", () => r()));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    await waitFor(() => engine.closedLogs().length > 0, 5000, "close log");
    for (const l of engine.closedLogs()) expect(l.connectionId).toBeUndefined();
    expect(engine.closedLogs()[0]).toMatchObject({ reason: "timeout", detail: "idle" });
    expect(engine.sinks).toHaveLength(0);
  });

  it("(b) startup timeout: sink never calls ready -> timeout", async () => {
    const engine = await setup({ startupTimeoutMs: 600 }, false);
    spawnFfmpeg(engine.port, STREAM_KEY);
    const closed = await waitFor(() => engine.closedLogs()[0], 20000, "close log");
    expect(closed).toMatchObject({ reason: "timeout", detail: "startup", streamId: "stream-1" });
    expect(typeof closed.connectionId).toBe("string");
    expect(engine.sinks).toHaveLength(1);
    expect(engine.sinks[0]!.closes).toEqual(["timeout"]);
    expect(engine.sinks[0]!.video.length).toBeGreaterThan(0);
  }, 30000);

  it("(c) no-media timeout: ready on first video, then SIGSTOP the publisher -> timeout", async () => {
    const engine = await setup({ noMediaTimeoutMs: 1500, stallTimeoutMs: 700, startupTimeoutMs: 500 }, true);
    const ff = spawnFfmpeg(engine.port, STREAM_KEY);
    const sink = await waitFor(() => engine.sinks[0], 20000, "sink");
    await waitFor(() => sink.video.length >= 1, 20000, "first video (ready)");
    const readyAt = Date.now();
    // Keep streaming well past startupTimeoutMs: only a cancelled startup timer lets the connection survive.
    await waitFor(() => Date.now() - readyAt > 700, 5000, "stream past the startup timeout");
    expect(engine.closedLogs()).toHaveLength(0);
    expect(sink.closes).toEqual([]);
    expect(sink.video.length).toBeGreaterThan(5);
    ff.proc.kill("SIGSTOP");
    const closed = await waitFor(() => engine.closedLogs()[0], 20000, "close log");
    expect(closed).toMatchObject({ reason: "timeout", detail: "no_media" });
    expect(sink.closes).toEqual(["timeout"]);
    ff.proc.kill("SIGKILL");
  }, 40000);
});
