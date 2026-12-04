import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { HOOK_SECRET, killChildren, spawnFfmpeg, waitFor } from "./helpers/harness.js";
import { engineCmd } from "./helpers/engine-cmd.js";
import { hasNvenc } from "./helpers/nvenc.js";
import { parseProm } from "./helpers/prom.js";

/** P9c T7, V12 (process level, dist/main.js): the start-time encoder check (D21), and capacity metrics / readiness with a real FFmpeg publish. */

// P11 D7: only the real-GPU case needs NVENC; the reason is logged because the default reporter does not list skipped tests.
if (!hasNvenc) console.log("skipping NVENC GPU test: no usable h264_nvenc encoder");

const dir = mkdtempSync(join(tmpdir(), "transcode-proc-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const children = new Set<ChildProcess>();
const hooks: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await killChildren();
  for (const c of children) c.kill("SIGKILL");
  children.clear();
  for (const h of hooks.splice(0)) await h.close();
});

const writeConfig = (transcode: Record<string, unknown> | undefined, hookUrl = "http://127.0.0.1:1/hook"): string => {
  const p = join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(
    p,
    JSON.stringify({
      nodeId: "node-tc",
      rtmp: { host: "127.0.0.1", port: 0 },
      hook: { url: hookUrl, secret: HOOK_SECRET, timeoutMs: 3000 },
      http: { host: "127.0.0.1", port: 0 },
      control: { host: "127.0.0.1", port: 0, secret: "CONTROLSECRET-tc" },
      metadata: { secret: "METADATASECRET-tc" },
      events: { url: "http://127.0.0.1:1/events" },
      advertise: { mediaUrl: "http://127.0.0.1:8080", controlUrl: "http://127.0.0.1:8090" },
      shutdown: { flushTimeoutMs: 500 },
      metrics: { host: "127.0.0.1", port: 0 },
      ...(transcode === undefined ? {} : { transcode }),
    }),
  );
  return p;
};

/** An executable that stands in for FFmpeg and fails like a broken NVENC. */
const failingFfmpeg = (): string => {
  const p = join(dir, `fake-ffmpeg-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(p, "#!/bin/sh\necho 'OpenEncodeSessionEx failed: no capable devices found' >&2\nexit 1\n");
  chmodSync(p, 0o755);
  return p;
};

const runToExit = (cfg: string): { status: number | null; out: string } => {
  const r = spawnSync(...engineCmd("--config", cfg), { encoding: "utf8", timeout: 30000 });
  return { status: r.status, out: r.stdout + r.stderr };
};

interface Node {
  proc: ChildProcess;
  out(): Record<string, unknown>[];
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}
function start(cfg: string): Node {
  const proc = spawn(...engineCmd("--config", cfg), { stdio: ["ignore", "pipe", "pipe"] });
  children.add(proc);
  let out = "";
  proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => proc.on("close", (code, signal) => resolve({ code, signal })));
  return { proc, out: () => out.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>), exit };
}
const port = async (n: Node, msg: string): Promise<number> => (await waitFor(() => n.out().find((l) => l.msg === msg), 15000, msg)).port as number;
const metricsOf = async (p: number) => parseProm(await (await fetch(`http://127.0.0.1:${p}/metrics`)).text());

describe("V12 start-time encoder check (D21, R5.14)", () => {
  it("gpu with a failing probe exits 1 with a clear log and opens no listener", () => {
    const r = runToExit(writeConfig({ encoder: "gpu", maxEncoders: 2, ffmpegPath: failingFfmpeg() }));
    expect(r.status).toBe(1);
    expect(r.out).toContain("transcode encoder check failed");
    expect(r.out).toContain("NVENC probe failed");
    expect(r.out).toContain("no capable devices found");
    expect(r.out).not.toContain("http listening");
  }, 40000);

  it("gpu with a missing FFmpeg exits 1", () => {
    const r = runToExit(writeConfig({ encoder: "gpu", ffmpegPath: join(dir, "no-such-ffmpeg") }));
    expect(r.status).toBe(1);
    expect(r.out).toContain("cannot run");
  }, 40000);

  it("cpu with a bad ffmpegPath exits 1", () => {
    const r = runToExit(writeConfig({ encoder: "cpu", maxEncoders: 1, ffmpegPath: join(dir, "no-such-ffmpeg") }));
    expect(r.status).toBe(1);
    expect(r.out).toContain("transcode encoder check failed");
    expect(r.out).toContain('"cpu"');
    expect(r.out).not.toContain("http listening");
  }, 40000);

  it("cpu whose FFmpeg exits non-zero also exits 1", () => {
    expect(runToExit(writeConfig({ encoder: "cpu", maxEncoders: 1, ffmpegPath: failingFfmpeg() })).status).toBe(1);
  }, 40000);

  it("none runs no check: a bad ffmpegPath is irrelevant and the node starts", async () => {
    const n = start(writeConfig({ encoder: "none", ffmpegPath: join(dir, "no-such-ffmpeg") }));
    await port(n, "rtmp listening");
    n.proc.kill("SIGTERM");
    expect(await n.exit).toEqual({ code: 0, signal: null });
  }, 30000);

  it.skipIf(!hasNvenc)("gpu with the real ffmpeg on this machine starts; the limit gauge shows maxEncoders (requires an NVENC GPU)", async () => {
    const n = start(writeConfig({ encoder: "gpu", maxEncoders: 3 }));
    await port(n, "rtmp listening");
    const m = await metricsOf(await port(n, "metrics listening"));
    expect(m.get("engine_transcode_encoders_limit")).toBe(3);
    expect(m.get("engine_transcode_encoders_in_use")).toBe(0);
    n.proc.kill("SIGTERM");
    expect(await n.exit).toEqual({ code: 0, signal: null });
  }, 30000);

  it("cpu with the real ffmpeg starts", async () => {
    const n = start(writeConfig({ encoder: "cpu", maxEncoders: 1 }));
    await port(n, "rtmp listening");
    n.proc.kill("SIGTERM");
    expect(await n.exit).toEqual({ code: 0, signal: null });
  }, 30000);
});

describe("V9 process level: capacity metrics and readiness with an FFmpeg publish", () => {
  it("a held reservation shows in the gauges; a full capacity rejects the next ladder (admission metric) and readiness stays 200", async () => {
    const ladder = [{ height: 360, bitrate: 700_000, maxFrameRate: 30 }];
    const hook = await startHookServer({ secret: HOOK_SECRET, keys: { "key-a": { streamId: "sa", transcode: ladder }, "key-b": { streamId: "sb", transcode: ladder } }, port: 0, host: "127.0.0.1" });
    hooks.push(hook);
    const n = start(writeConfig({ encoder: "cpu", maxEncoders: 1 }, `http://127.0.0.1:${hook.port}/`));
    const rtmp = await port(n, "rtmp listening");
    const metrics = await port(n, "metrics listening");
    const control = await port(n, "control listening");

    // 640x480 with a 360 entry: one rendition is needed at T2, so the unit stays held (the FFmpeg transcoder of T8a holds it while its session runs).
    spawnFfmpeg(rtmp, "key-a", [], { size: "640x480" });
    await waitFor(() => n.out().find((l) => l.msg === "transcoder session start"), 20000, "transcoder session started for the T2 plan");
    const held = await metricsOf(metrics);
    expect(held.get("engine_transcode_encoders_in_use")).toBe(1);
    expect(held.get("engine_transcode_encoders_limit")).toBe(1);
    expect(held.get("engine_transcoder_failures_total")).toBe(0);
    expect(held.get("engine_transcoder_restarts_total")).toBe(0);

    const second = spawnFfmpeg(rtmp, "key-b", [], { size: "640x480" });
    const closed = await waitFor(() => n.out().find((l) => l.msg === "connection closed" && l.streamId === "sb"), 20000, "second publish closed");
    expect(closed).toMatchObject({ reason: "rejected", detail: "transcode_capacity" });
    expect((await second.exit).code === 0).toBe(false);
    const after = await metricsOf(metrics);
    expect(after.get("engine_admissions_total", { result: "transcode_capacity" })).toBe(1);
    expect(after.get("engine_transcode_encoders_in_use")).toBe(1);

    // R9.3: readiness does not look at the transcoding capacity.
    expect((await fetch(`http://127.0.0.1:${control}/health/ready`)).status).toBe(200);
  }, 60000);
});
