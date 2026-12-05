import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { startHookServer } from "../../examples/hook-server/server.mjs";
import { startPlayerServer } from "../../examples/player/serve.mjs";
import { usingEngineBin } from "../helpers/engine-cmd.js";
import { HOOK_SECRET, killChildren } from "../helpers/harness.js";
import { playLevel, report, startHls } from "../helpers/hls-page.js";
import { hasNvenc } from "../helpers/nvenc.js";
import { ADVERTISE, cleanupProcesses, closers, CONTROL_SECRET, METADATA_SECRET, startReceiver, waitEvent, type Env } from "../helpers/process.js";
import { ent, HLS, LADDER_KEY, masterUrl, publish, waitAsync, waitVariants, type Publisher } from "../helpers/transcode-e2e.js";

/**
 * P11 D8: the container image (ENGINE_IMAGE, e.g. `docker build -t neolab-media-engine:p11 .`) as the artifact that runs: `docker run`
 * with the generated config directory mounted at /etc/neolab-media-engine (the image's default CMD path), the hook server, event receiver and publisher on the host
 * (`--network host`), hls.js in Chrome. Skipped without ENGINE_IMAGE.
 */

const IMAGE = process.env.ENGINE_IMAGE;
/** The config directory is mounted (as documented in the operations guide), holding only config.json; the image's default CMD reads CONFIG_DIR/config.json. */
const CONFIG_DIR = "/etc/neolab-media-engine";
/**
 * The listeners start after the encoder start check, which waits up to START_PROBE_TIMEOUT_MS (60 s) for the cold CUDA compile (P11 D13).
 */
const LISTEN_WAIT_MS = 70000;

const docker = (...args: string[]): { status: number | null; out: string; stdout: string } => {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: 120000 });
  return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? ""), stdout: r.stdout ?? "" };
};

const hasNvidiaRuntime = (): boolean => IMAGE !== undefined && Object.keys(JSON.parse(docker("info", "--format", "{{json .Runtimes}}").stdout || "{}") as object).includes("nvidia");
const gpuAvailable = hasNvenc && hasNvidiaRuntime();

let browser: Browser | undefined;
let tmp: string | undefined;
const names: string[] = [];
let counter = 0;

afterEach(async () => {
  await browser?.close().catch(() => {});
  browser = undefined;
  for (const n of names.splice(0)) docker("rm", "-f", n);
  await cleanupProcesses();
  await killChildren();
  if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

interface Container {
  name: string;
  env: Env;
  /** The container's JSON log lines. */
  logs(): Record<string, unknown>[];
}

/**
 * Starts the engine container. Listeners use ephemeral ports (the ports are read from the container's logs, like the process helpers
 * read them from stdout). The config file is 0644 in a 0755 directory so that uid 1000 of the image can read it whatever the host uid is.
 */
async function startContainer(transcode: Record<string, unknown>, ladder: unknown[] | undefined, dockerArgs: string[] = []): Promise<Container> {
  const receiver = await startReceiver();
  closers.push(() => receiver.close());
  const hook = await startHookServer({ secret: HOOK_SECRET, keys: { [LADDER_KEY]: ladder === undefined ? "stream-p11" : { streamId: "stream-p11", transcode: ladder } } as Record<string, string>, port: 0, host: "127.0.0.1" });
  closers.push(() => hook.close());

  tmp = mkdtempSync(join(tmpdir(), "p11-container-"));
  chmodSync(tmp, 0o755);
  const cfg = join(tmp, "config.json");
  writeFileSync(
    cfg,
    JSON.stringify({
      nodeId: "node-p11",
      rtmp: { host: "127.0.0.1", port: 0 },
      http: { host: "127.0.0.1", port: 0 },
      hls: HLS,
      hook: { url: `http://127.0.0.1:${hook.port}/`, secret: HOOK_SECRET, timeoutMs: 3000 },
      control: { host: "127.0.0.1", port: 0, secret: CONTROL_SECRET },
      metadata: { secret: METADATA_SECRET },
      events: { url: receiver.url },
      advertise: ADVERTISE,
      shutdown: { flushTimeoutMs: 1000 },
      metrics: { host: "127.0.0.1", port: 0 },
      transcode,
    }),
    { mode: 0o644 },
  );
  chmodSync(cfg, 0o644);

  const name = `neolab-engine-p11-${process.pid}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;
  names.push(name);
  const run = docker("run", "-d", "--name", name, "--network", "host", ...dockerArgs, "-v", `${tmp}:${CONFIG_DIR}:ro`, IMAGE!);
  if (run.status !== 0) throw new Error(`docker run failed: ${run.out}`);
  const logs = (): Record<string, unknown>[] =>
    docker("logs", name)
      .out.split("\n")
      .filter((l) => l.startsWith("{"))
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
  // waitAsync swallows errors thrown by its predicate, so an exited container is returned as a sentinel and thrown outside it.
  const EXITED = -1;
  const port = async (msg: string): Promise<number> => {
    const v = await waitAsync(async () => {
      const l = logs().find((x) => x.msg === msg);
      if (l === undefined && docker("inspect", "-f", "{{.State.Running}}", name).stdout.trim() !== "true") return EXITED;
      return l?.port as number | undefined;
    }, LISTEN_WAIT_MS, `${msg} in the container logs`).catch((e: unknown) => {
      throw new Error(`${String(e)}\n${docker("logs", name).out.slice(-2000)}`);
    });
    if (v === EXITED) throw new Error(`container exited: ${docker("logs", name).out}`);
    return v;
  };
  const media = await port("http listening");
  const rtmp = await port("rtmp listening");
  // Start-check duration: `http listening` minus `engine starting` (the engine's first log line), from the JSON `ts` fields.
  const tsOf = (msg: string): number => Date.parse(String(logs().find((x) => x.msg === msg)?.ts));
  console.log(`container ${transcode.encoder as string}: start check duration ${tsOf("http listening") - tsOf("engine starting")} ms (engine starting -> http listening)`);
  // The helpers of the process tests only need these fields of Env.
  const env = { receiver, hook, hookCalls: 0, node: { rtmp, media, mediaBase: `http://127.0.0.1:${media}` } } as unknown as Env;
  return { name, env, logs };
}

const ready = async (c: Container): Promise<string> =>
  (
    await waitEvent(c.env, (e) => e.type === "ready", "ready event", 40000).catch((e: unknown) => {
      console.log(docker("logs", "--tail", "40", c.name).out);
      throw e;
    })
  ).connectionId as string;

/** A page with hls.js loaded (served by the example player's static server) and `window.__t` helpers. */
async function hlsPage(): Promise<Page> {
  const player = await startPlayerServer({ port: 0, host: "127.0.0.1" });
  closers.push(() => player.close());
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${player.port}/`);
  return page;
}

/** The ladder case: master.m3u8 lists source + renditions (H.264), hls.js plays every level. */
async function ladderCase(label: string, encoder: "cpu" | "gpu", dockerArgs: string[]): Promise<void> {
  const ladder = [ent(480, 1_200_000), ent(360, 700_000)];
  const c = await startContainer({ encoder, maxEncoders: 4, restartMaxDelayMs: 30000 }, ladder, dockerArgs);
  const page = await hlsPage();
  const p: Publisher = publish(c.env, { size: "1280x720", fps: 30, gop: 30 });
  const cid = await ready(c);
  const variants = await waitVariants(c.env, cid, 3, 4, 60000).catch((e: unknown) => {
    console.log(docker("logs", "--tail", "60", c.name).out);
    throw e;
  });
  console.log(`${label} master variants: ${variants.map((v) => `${v.resolution} ${v.codecs} ${v.bandwidth}`).join(" | ")}`);
  expect(variants.map((v) => v.resolution)).toEqual(expect.arrayContaining(["1280x720", "854x480", "640x360"]));
  expect(variants.every((v) => v.codecs.startsWith("avc1."))).toBe(true);

  await startHls(page, masterUrl(c.env, cid));
  const lv = (await report(page)).levels;
  expect(lv).toHaveLength(3);
  for (const i of [0, 2, 1]) await playLevel(page, i);
  const r = await report(page);
  console.log(`${label} hls.js levels played: ${JSON.stringify(r.played)}; fatal ${JSON.stringify(r.fatal)}`);
  expect(r.fatal).toEqual([]);
  for (const i of [0, 1, 2]) expect(r.played[String(i)]).toBeGreaterThan(0);
  expect(p.stderr()).toBe("");
  expect(c.logs().filter((l) => l.msg === "transcoder session failed")).toEqual([]);
}

describe.skipIf(IMAGE === undefined)("container image (requires ENGINE_IMAGE)", () => {
  it(`the image runs as a non-root user, /app holds only ${usingEngineBin() ? "the engine binary" : "dist and package.json"}, FFmpeg is 6.1 or newer`, () => {
    const sh = (cmd: string): string => {
      const r = docker("run", "--rm", "--entrypoint", "sh", IMAGE!, "-c", cmd);
      expect(r.status, r.out).toBe(0);
      return r.stdout.trim();
    };
    const uid = sh("id -u");
    const app = sh("ls -A /app").split("\n").sort();
    const first = sh("ffmpeg -version").split("\n")[0]!;
    console.log(`image: id -u = ${uid}; /app = ${JSON.stringify(app)}; ${first}`);
    expect(Number(uid)).not.toBe(0);
    expect(app).toEqual(usingEngineBin() ? ["neolab-media-engine"] : ["dist", "package.json"]);
    const m = /^ffmpeg version n?(\d+)\.(\d+)/.exec(first);
    expect(m, first).not.toBeNull();
    const [major, minor] = [Number(m![1]), Number(m![2])];
    expect(major > 6 || (major === 6 && minor >= 1)).toBe(true);
  });

  it("encoder none: hls.js plays master.m3u8 from the container", async () => {
    const c = await startContainer({ encoder: "none" }, undefined);
    const page = await hlsPage();
    const p = publish(c.env, { size: "1280x720", fps: 30, gop: 30 });
    const cid = await ready(c);
    const variants = await waitVariants(c.env, cid, 1, 4, 40000);
    console.log(`none master variants: ${variants.map((v) => `${v.resolution} ${v.codecs}`).join(" | ")}`);
    await startHls(page, masterUrl(c.env, cid));
    expect((await report(page)).levels).toHaveLength(1);
    await playLevel(page, 0, 2, false);
    const r = await report(page);
    console.log(`none hls.js played: ${JSON.stringify(r.played)}; fatal ${JSON.stringify(r.fatal)}`);
    expect(r.fatal).toEqual([]);
    expect(r.played["0"]).toBeGreaterThan(0);
    expect(p.stderr()).toBe("");
  }, 90000);

  it("encoder cpu: master.m3u8 lists the renditions and hls.js plays each level", async () => {
    await ladderCase("cpu", "cpu", []);
  }, 120000);

  it.skipIf(!gpuAvailable)("encoder gpu: master.m3u8 lists the renditions and hls.js plays each level (requires an NVENC GPU and the nvidia Docker runtime)", async () => {
    await ladderCase("gpu", "gpu", ["--gpus", "all"]);
  }, 190000);

  it("SIGHUP logs 'config reloaded'; after the publisher ends, docker stop gives container exit code 0", async () => {
    const c = await startContainer({ encoder: "none" }, undefined);
    const p = publish(c.env, { size: "640x360", fps: 30, gop: 30 });
    await ready(c);

    const kill = docker("kill", "-s", "HUP", c.name);
    expect(kill.status, kill.out).toBe(0);
    const line = await waitAsync(async () => c.logs().find((l) => l.msg === "config reloaded"), 20000, "config reloaded in the container logs");
    console.log(`SIGHUP: ${JSON.stringify(line)}`);
    expect(line).toMatchObject({ level: "info", result: "success" });

    // The publisher ends: the connection closes; then SIGTERM must reach node as PID 1 and end it (not the stop timeout's SIGKILL, 137).
    p.proc.kill("SIGTERM");
    await waitEvent(c.env, (e) => e.type === "closed", "closed event", 20000);
    const t0 = Date.now();
    const stop = docker("stop", "-t", "30", c.name);
    const stopMs = Date.now() - t0;
    expect(stop.status, stop.out).toBe(0);
    const code = docker("inspect", "-f", "{{.State.ExitCode}}", c.name).stdout.trim();
    const wait = docker("wait", c.name).stdout.trim();
    console.log(`docker stop took ${stopMs} ms; container exit code ${code} (docker wait ${wait}); last logs: ${c.logs().slice(-3).map((l) => String(l.msg)).join(" / ")}`);
    expect(code).toBe("0");
    expect(wait).toBe("0");
    expect(stopMs).toBeLessThan(20000);
  }, 90000);
});
