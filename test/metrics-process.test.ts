import { rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { usingEngineBin } from "./helpers/engine-cmd.js";
import { HOOK_SECRET, waitFor } from "./helpers/harness.js";
import { Subscriber } from "./helpers/metadata.js";
import { parseProm, type Prom } from "./helpers/prom.js";
import { ADVERTISE, cleanupProcesses, closers, dir, METADATA_SECRET, publish, setup, sleep, spawnNode, writeConfig, type Env } from "./helpers/process.js";

/** V3: the metrics listener of a real dist/main.js process with an FFmpeg publish (P4 design §7). */

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(cleanupProcesses);

interface Scrape {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

/** Raw GET so that nothing (headers, keep-alive) is hidden by a client library. */
function request(port: number, method: string, path: string): Promise<Scrape> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function scrape(env: Env): Promise<Prom> {
  const r = await request(env.node.metrics, "GET", "/metrics");
  expect(r.status).toBe(200);
  return parseProm(r.text);
}

/** Polls the scrape until `pred` holds (a response is observed by the engine at `finish`, which may trail the client). */
async function scrapeUntil(env: Env, pred: (p: Prom) => boolean, label: string): Promise<Prom> {
  for (let i = 0; i < 100; i++) {
    const last = await scrape(env);
    if (pred(last)) return last;
    await sleep(20);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const D = "engine_http_request_duration_seconds_count";
const count = (p: Prom, listener: string, kind: string): number => p.get(D, { listener, kind }) ?? 0;
// With ENGINE_BIN set (non-Node engine) only `rss` is required (approved difference D1: no V8 heap / event-loop metrics).
const MEMORY = usingEngineBin() ? ["rss"] : ["rss", "heap_used", "heap_total", "external", "array_buffers"];
const INCREASING = ["engine_ingest_bytes_total", ...(usingEngineBin() ? [] : ["engine_event_loop_active_seconds_total", "engine_event_loop_idle_seconds_total"]), "engine_process_cpu_seconds_total"];

async function get(base: string, path: string, init?: RequestInit): Promise<{ status: number; body: Buffer }> {
  const r = await fetch(`${base}${path}`, init);
  return { status: r.status, body: Buffer.from(await r.arrayBuffer()) };
}

describe("V3 metrics listener", () => {
  it("V3: scrape, 404/405, connections, byte counters, per-kind histogram, memory, ELU/CPU, API draining", async () => {
    const env = await setup();
    const node = env.node;
    expect(node.metrics).toBeGreaterThan(0);
    expect(node.out().find((l) => l.msg === "metrics listening")).toMatchObject({ level: "info", host: "127.0.0.1", port: node.metrics });

    // 200 and headers; 404 for other paths; 405 for other methods on /metrics (no HEAD).
    const first = await request(node.metrics, "GET", "/metrics");
    expect(first.status).toBe(200);
    expect(first.headers["content-type"]).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(first.headers["cache-control"]).toBe("no-store");
    const p0 = parseProm(first.text);
    expect(p0.get("engine_rtmp_connections")).toBe(0);
    // With ENGINE_BIN set only `rss` is checked (other types may be present or absent); otherwise exactly the five Node types.
    const memory = p0.select("engine_memory_bytes").filter((s) => !usingEngineBin() || MEMORY.includes(s.labels.type!));
    expect(memory.map((s) => s.labels.type)).toEqual(MEMORY);
    for (const s of memory) expect(s.value, s.labels.type).toBeGreaterThan(0);
    expect(p0.select("engine_draining").map((s) => `${s.labels.mode}=${s.value}`)).toEqual(["none=1", "api=0", "signal=0"]);
    expect(p0.select("engine_metadata_subscription_coalescing")).toEqual([]);
    expect((await request(node.metrics, "GET", "/metrics?x=1")).status).toBe(200);
    for (const path of ["/", "/metric", "/metrics/", "/metrics/x", "/health/live", "/v1/connections"]) {
      const r = await request(node.metrics, "GET", path);
      expect(r.status, path).toBe(404);
      expect(r.headers["cache-control"]).toBe("no-store");
    }
    for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
      const r = await request(node.metrics, method, "/metrics");
      expect(r.status, method).toBe(405);
      expect(r.headers.allow, method).toBe("GET");
    }
    expect((await request(node.metrics, "POST", "/nope")).status).toBe(404);

    // publish: connections 1; ingest bytes, ELU and CPU counters increase between two scrapes.
    const pub = await publish(env);
    const id = pub.connectionId;
    const a = await scrapeUntil(env, (p) => p.get("engine_rtmp_connections") === 1, "connections 1");
    await sleep(700);
    const b = await scrape(env);
    for (const name of INCREASING) {
      expect(b.get(name)!, name).toBeGreaterThan(a.get(name)!);
    }
    expect(a.get("engine_ingest_bytes_total")!).toBeGreaterThan(0);
    expect(b.get("engine_rtmp_connections")).toBe(1);

    // Wait until a part exists, then find real URIs in the playlist.
    const base = node.mediaBase;
    const plPath = `/live/${id}/llhls.m3u8`;
    let text = "";
        for (let i = 0; i < 400 && !/URI="part-[0-9]+\.[0-9]+\.m4s"/.test(text); i++) {
      text = (await get(base, plPath)).body.toString();
      await sleep(50);
    }
    const partUri = /URI="(part-[0-9]+\.[0-9]+\.m4s)"/.exec(text)![1]!;
    const initUri = /#EXT-X-MAP:URI="([^"]+)"/.exec(text)![1]!;
    const msn = Number(/part-([0-9]+)\./.exec(partUri)![1]);

    // Output bytes: exactly the bodies of the successful responses (playlist, init, part); error bodies are not counted.
    const c = await scrape(env);
    const pl = await get(base, plPath);
    const part = await get(base, `/live/${id}/${partUri}`);
    const init = await get(base, `/live/${id}/${initUri}`);
    expect([pl.status, part.status, init.status]).toEqual([200, 200, 200]);
    expect((await get(base, `/live/${id}/part-999999.0.m4s`)).status).toBe(404);
    expect((await get(base, "/nope")).status).toBe(404);
    const okBytes = pl.body.length + part.body.length + init.body.length;
    expect(part.body.length).toBeGreaterThan(0);
    const d = await scrapeUntil(env, (p) => count(p, "media", "media") >= count(c, "media", "media") + 3 && count(p, "media", "other") >= count(c, "media", "other") + 1, "responses observed");
    expect(d.get("engine_output_bytes_total")! - c.get("engine_output_bytes_total")!).toBe(okBytes);

    // Histogram per kind (deltas): one more playlist, a blocking reload that is already satisfied, init + part (media), unknown path / unknown file / method error (other).
    const h0 = await scrape(env);
    expect((await get(base, plPath)).status).toBe(200);
    expect((await get(base, `${plPath}?_HLS_msn=${msn}`)).status).toBe(200);
    expect((await get(base, `${plPath}?_HLS_part=0`)).status).toBe(400); // invalid, kind stays playlist
    expect((await get(base, `/live/${id}/${initUri}`)).status).toBe(200);
    expect((await get(base, `/live/${id}/${partUri}`)).status).toBe(200);
    expect((await get(base, `/live/${id}/unknown.txt`)).status).toBe(404);
    expect((await get(base, "/other")).status).toBe(404);
    expect((await get(base, `/live/${id}/${partUri}`, { method: "POST" })).status).toBe(405);
    const h1 = await scrapeUntil(env, (p) => count(p, "media", "other") >= count(h0, "media", "other") + 3, "per-kind counts");
    const delta = (listener: string, kind: string): number => count(h1, listener, kind) - count(h0, listener, kind);
    expect([delta("media", "playlist"), delta("media", "blocking_playlist"), delta("media", "media"), delta("media", "other")]).toEqual([2, 1, 2, 3]);
    expect(delta("control", "api")).toBe(0);
    // every histogram family member is consistent (+Inf bucket = count, checked by the parser) and a request took > 0 s
    expect(h1.get("engine_http_request_duration_seconds_sum", { listener: "media", kind: "media" })!).toBeGreaterThan(0);
    expect(h1.select(D).map((s) => `${s.labels.listener}/${s.labels.kind}`).sort()).toEqual(["control/api", "media/blocking_playlist", "media/media", "media/other", "media/playlist"]);

    // Control kind=api counts health and API calls ...
    const api0 = count(await scrape(env), "control", "api");
    expect((await node.api("GET", "/health/live", { token: null })).status).toBe(200);
    expect((await node.api("GET", "/v1/connections")).status).toBe(200);
    expect((await node.api("GET", "/v1/connections", { token: "wrong" })).status).toBe(401);
    const api1 = count(await scrapeUntil(env, (p) => count(p, "control", "api") >= api0 + 3, "api requests observed"), "control", "api");
    expect(api1).toBe(api0 + 3);

    // ... but not the long-lived metadata subscribe route; its series carry the id of the subscribe log line and end with it.
    const sub = await Subscriber.open(node.control, { streamIds: ["stream-p2"] }, { token: METADATA_SECRET });
    expect(sub.status).toBe(200);
    await sub.waitFor(() => sub.snapshotEnded(), 5000, "snapshot_end");
    const opened = await waitFor(() => node.out().find((l) => l.msg === "metadata subscription opened"), 5000, "subscribe log line");
    expect(opened).toMatchObject({ filter: "streamIds", streamIds: 1, remoteAddress: expect.stringMatching(/127\.0\.0\.1/) });
    const sid = opened.subscription as string;
    expect(sid).toMatch(/^s[0-9]+$/);
    const withSub = await scrape(env);
    for (const m of ["backlog_bytes", "queued_messages", "coalescing", "pending_age_seconds"]) {
      const series = withSub.select(`engine_metadata_subscription_${m}`);
      expect(series.map((s) => s.labels), m).toEqual([{ subscription: sid }]);
      expect(Number.isFinite(series[0]!.value)).toBe(true);
    }
    expect(withSub.get("engine_metadata_subscription_coalescing", { subscription: sid })).toBe(0);
    expect(count(withSub, "control", "api")).toBe(api1);
    sub.destroy();
    await waitFor(() => node.out().find((l) => l.msg === "metadata subscription closed" && l.subscription === sid), 5000, "subscription closed log");
    const without = await scrape(env);
    expect(without.select("engine_metadata_subscription_coalescing")).toEqual([]);
    expect(without.select("engine_metadata_subscription_backlog_bytes")).toEqual([]);
    expect(count(without, "control", "api")).toBe(api1);
    expect(without.select(D).map((s) => `${s.labels.listener}/${s.labels.kind}`).sort()).toEqual(["control/api", "media/blocking_playlist", "media/media", "media/other", "media/playlist"]);

    // API draining: exactly one series is 1.
    const modes = (p: Prom): string => p.select("engine_draining").map((s) => `${s.labels.mode}=${s.value}`).join(",");
    expect((await node.api("PUT", "/v1/node/draining", { body: { draining: true } })).json.draining).toBe("api");
    expect(modes(await scrape(env))).toBe("none=0,api=1,signal=0");
    expect((await node.api("PUT", "/v1/node/draining", { body: { draining: false } })).json.draining).toBeNull();
    expect(modes(await scrape(env))).toBe("none=1,api=0,signal=0");

    // connections 1 -> 0 when the encoder stops.
    pub.ff.proc.kill("SIGINT");
    await scrapeUntil(env, (p) => p.get("engine_rtmp_connections") === 0, "connections 0");
  }, 120000);

  it("V3: signal draining is exposed and the metrics listener keeps answering until the process exits", async () => {
    const env = await setup();
    const node = env.node;
    const pub = await publish(env);
    node.proc.kill("SIGTERM");
    await waitFor(() => node.out().find((l) => l.msg === "engine draining"), 5000, "engine draining");
    const p = await scrape(env);
    expect(p.select("engine_draining").map((s) => `${s.labels.mode}=${s.value}`).join(",")).toBe("none=0,api=0,signal=1");
    expect(p.get("engine_rtmp_connections")).toBe(1);
    await sleep(300);
    expect((await scrape(env)).get("engine_rtmp_connections")).toBe(1);
    pub.ff.proc.kill("SIGINT");
    expect((await node.exit).code).toBe(0);
    await expect(request(node.metrics, "GET", "/metrics")).rejects.toMatchObject({ code: "ECONNREFUSED" });
  }, 60000);

  it("metrics.enabled=false: no `metrics listening` line and the configured port is not bound", async () => {
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as net.AddressInfo).port;
    await new Promise<void>((r) => srv.close(() => r()));
    const env = await setup(undefined, { metrics: { enabled: false, host: "127.0.0.1", port } });
    expect(env.node.metrics).toBe(0);
    expect(env.node.out().some((l) => String(l.msg).startsWith("metrics"))).toBe(false);
    await expect(request(port, "GET", "/metrics")).rejects.toMatchObject({ code: "ECONNREFUSED" });
    env.node.proc.kill("SIGTERM");
    expect((await env.node.exit).code).toBe(0);
    expect(env.node.out().some((l) => String(l.msg).startsWith("metrics"))).toBe(false);
  }, 30000);

  it("metrics port already in use -> exit 1", async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const port = (blocker.address() as net.AddressInfo).port;
    const cfg = writeConfig({
      hook: { url: "http://127.0.0.1:1/hook", secret: HOOK_SECRET },
      control: { host: "127.0.0.1", port: 0, secret: "c-secret" },
      metadata: { secret: METADATA_SECRET },
      events: { url: "http://127.0.0.1:1/events" },
      advertise: ADVERTISE,
      metrics: { host: "127.0.0.1", port },
    });
    const node = spawnNode(cfg);
    expect((await node.exit).code).toBe(1);
    expect(node.out().some((l) => l.msg === "metrics listening")).toBe(false);
    expect(node.all()).toContain("EADDRINUSE");
  }, 30000);
});

