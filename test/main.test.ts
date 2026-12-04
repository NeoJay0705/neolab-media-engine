import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { HOOK_SECRET, killChildren, spawnFfmpeg, STREAM_KEY, waitFor } from "./helpers/harness.js";
import { engineCmd } from "./helpers/engine-cmd.js";

const run = (...args: string[]) => spawnSync(...engineCmd(...args), { encoding: "utf8" });
const dir = mkdtempSync(join(tmpdir(), "main-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("main", () => {
  it("exits 1 with the problem on stderr for an invalid config", () => {
    const p = join(dir, "bad.json");
    writeFileSync(p, JSON.stringify({ nodeId: "n", hook: { url: "http://x", secret: "s" }, rtmp: { port: 70000 } }));
    const r = run("--config", p);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("rtmp.port");
    expect(r.stdout).toBe("");
  });

  it("exits 1 when --config is missing", () => {
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--config");
  });
});

async function pollPlaylist(url: string): Promise<string> {
  const start = Date.now();
  for (;;) {
    const r = await fetch(url);
    const t = await r.text();
    if (r.status === 200 && t.includes("#EXT-X-PART")) return t;
    if (Date.now() - start > 20000) throw new Error(`no playlist (status ${r.status})`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

describe("main wiring", () => {
  const children = new Set<ChildProcess>();
  const hooks: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => {
    await killChildren();
    for (const c of children) c.kill("SIGKILL");
    children.clear();
    for (const h of hooks.splice(0)) await h.close();
  });

  interface Main {
    proc: ChildProcess;
    out(): Record<string, unknown>[];
    stdout(): string;
    exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  }

  function startMain(configPath: string): Main {
    const proc = spawn(...engineCmd("--config", configPath), { stdio: ["ignore", "pipe", "pipe"] });
    children.add(proc);
    let out = "";
    proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => proc.on("close", (code, signal) => resolve({ code, signal })));
    return {
      proc,
      out: () => out.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>),
      stdout: () => out,
      exit,
    };
  }

  const writeConfig = (hookUrl: string): string => {
    const p = join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(
      p,
      JSON.stringify({
        nodeId: "node-main",
        rtmp: { host: "127.0.0.1", port: 0 },
        hook: { url: hookUrl, secret: HOOK_SECRET, timeoutMs: 3000 },
        http: { host: "127.0.0.1", port: 0 },
        control: { host: "127.0.0.1", port: 0, secret: "CONTROLSECRET-main" },
        metadata: { secret: "METADATASECRET-main" },
        events: { url: "http://127.0.0.1:1/events" },
        advertise: { mediaUrl: "http://127.0.0.1:8080", controlUrl: "http://127.0.0.1:8090" },
        shutdown: { flushTimeoutMs: 500 },
        metrics: { host: "127.0.0.1", port: 0 },
      }),
    );
    return p;
  };

  const ports = async (m: Main): Promise<{ http: number; rtmp: number }> => {
    const http = await waitFor(() => m.out().find((l) => l.msg === "http listening"), 10000, "http listening");
    const rtmp = await waitFor(() => m.out().find((l) => l.msg === "rtmp listening"), 10000, "rtmp listening");
    return { http: http.port as number, rtmp: rtmp.port as number };
  };

  it("two starts log different bootIds, listen, and exit 0 on SIGTERM", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const m = startMain(writeConfig("http://127.0.0.1:1/hook"));
      const p = await ports(m);
      expect(p.http).toBeGreaterThan(0);
      expect(p.rtmp).toBeGreaterThan(0);
      const o = m.out();
      expect(o[0]).toMatchObject({ level: "info", msg: "engine starting", nodeId: "node-main" });
      ids.push(o[0]!.bootId as string);
      expect(o.find((l) => l.msg === "http listening")).toMatchObject({ host: "127.0.0.1" });
      m.proc.kill("SIGTERM");
      expect(await m.exit).toEqual({ code: 0, signal: null });
    }
    expect(ids[0]).not.toBe(ids[1]);
  }, 30000);

  it("accepts an ffmpeg publish via the example hook, serves the playlist; SIGTERM drains (stays up while publishing), exits 0 once the stream ended", async () => {
    const hook = await startHookServer({ secret: HOOK_SECRET, keys: { [STREAM_KEY]: "stream-main" }, port: 0, host: "127.0.0.1" });
    hooks.push(hook);
    const m = startMain(writeConfig(`http://127.0.0.1:${hook.port}/`));
    const p = await ports(m);
    const ff = spawnFfmpeg(p.rtmp, STREAM_KEY);
    const acc = await waitFor(() => m.out().find((l) => l.msg === "publish accepted"), 20000, "publish accepted");
    expect(acc).toMatchObject({ streamId: "stream-main" });
    const id = acc.connectionId as string;
    const base = `http://127.0.0.1:${p.http}`;
    const text = await pollPlaylist(`${base}/live/${id}/llhls.m3u8`);
    expect(text).toContain("#EXT-X-PRELOAD-HINT");
    const init = await fetch(`${base}/live/${id}/init-0.mp4`);
    expect(init.status).toBe(200);
    expect(m.stdout()).not.toContain(STREAM_KEY);
    expect(m.stdout()).not.toContain(HOOK_SECRET);
    // Drain semantics (design §6.2): SIGTERM does not cut a live stream; the process exits 0 after the encoder quit.
    let exited = false;
    void m.exit.then(() => (exited = true));
    m.proc.kill("SIGTERM");
    await waitFor(() => m.out().find((l) => l.msg === "engine draining"), 5000, "engine draining");
    await new Promise((r) => setTimeout(r, 1500));
    expect(exited).toBe(false);
    expect((await fetch(`${base}/live/${id}/init-0.mp4`)).status).toBe(200);
    ff.proc.kill("SIGINT");
    expect(await m.exit).toEqual({ code: 0, signal: null });
    expect(m.out().some((l) => l.msg === "engine stopping")).toBe(true);
  }, 60000);
});
