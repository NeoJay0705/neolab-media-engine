import { afterEach, describe, expect, it } from "vitest";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { HOOK_SECRET, killChildren, spawnFfmpeg, startEngine, STREAM_KEY, waitFor, type Engine } from "./helpers/harness.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await killChildren();
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(): Promise<Engine> {
  const hook = await startHookServer({ secret: HOOK_SECRET, keys: { [STREAM_KEY]: "stream-1" }, port: 0, host: "127.0.0.1" });
  cleanups.push(() => hook.close());
  const engine = await startEngine({ hookUrl: `http://127.0.0.1:${hook.port}/`, sink: { readyOnFirstVideo: true } });
  cleanups.push(() => engine.stop());
  return engine;
}

describe("V7 close classification", () => {
  it("graceful end of the publisher -> unpublished", async () => {
    const engine = await setup();
    const ff = spawnFfmpeg(engine.port, STREAM_KEY, ["-t", "3"]);
    const closed = await waitFor(() => engine.closedLogs()[0], 30000, "close log");
    expect(closed).toMatchObject({ reason: "unpublished", streamId: "stream-1" });
    expect((await ff.exit).code).toBe(0);
    const sink = engine.sinks[0]!;
    expect(sink.closes).toEqual(["unpublished"]);
    expect(sink.video.length).toBeGreaterThan(30);
    // Evidence: the commands ffmpeg sent after publish (debug log, names only).
    const cmds = engine.logs().filter((l) => l.msg === "rtmp command").map((l) => l.command);
    expect(cmds).toContain("FCUnpublish");
    expect(engine.closedLogs()).toHaveLength(1);
  }, 40000);

  it("kill -9 of the publisher -> disconnected", async () => {
    const engine = await setup();
    const ff = spawnFfmpeg(engine.port, STREAM_KEY);
    const sink = await waitFor(() => engine.sinks[0], 20000, "sink");
    await waitFor(() => sink.video.length >= 5, 20000, "video");
    ff.proc.kill("SIGKILL");
    const closed = await waitFor(() => engine.closedLogs()[0], 20000, "close log");
    expect(closed).toMatchObject({ reason: "disconnected" });
    expect(sink.closes).toEqual(["disconnected"]);
    expect(engine.closedLogs()).toHaveLength(1);
  }, 40000);
});
