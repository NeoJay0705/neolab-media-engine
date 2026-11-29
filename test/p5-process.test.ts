import { rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { HOOK_SECRET, spawnFfmpeg, startStubHook, STREAM_KEY, waitFor, type Stub } from "./helpers/harness.js";
import { Subscriber } from "./helpers/metadata.js";
import { parseProm, type Prom } from "./helpers/prom.js";
import { cleanupProcesses, closers, dir, METADATA_SECRET, publish, setup, sleep, startNode, startReceiver, waitEvent, type Node, type Receiver } from "./helpers/process.js";
import { RawRtmpClient } from "./helpers/rtmp-client.js";

/** P5 T4: new metrics (V9), readiness (V4) and log fields (V2) on a real dist/main.js process. */

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(cleanupProcesses);

// ---------------------------------------------------------------- helpers

type Behavior = "allow" | "deny" | "status500" | "hang";

interface Rig {
  node: Node;
  receiver: Receiver;
  hook: Stub;
  behavior: Behavior;
}

/** A node with a stub hook whose answer the test switches. `config` is merged over the generated config. */
async function boot(config: Record<string, unknown> = {}, o: { eventsUrl?: string; hookTimeoutMs?: number; hookMaxConcurrent?: number } = {}): Promise<Rig> {
  const rig = { behavior: "allow" } as Rig;
  rig.receiver = await startReceiver();
  closers.push(() => rig.receiver.close());
  rig.hook = await startStubHook((_q, res) => {
    if (rig.behavior === "hang") return;
    res.writeHead(rig.behavior === "status500" ? 500 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(rig.behavior === "deny" ? { allow: false } : { allow: true, streamId: "s1" }));
  });
  closers.push(() => rig.hook.close());
  rig.node = await startNode({
    hookUrl: rig.hook.url,
    eventsUrl: o.eventsUrl ?? rig.receiver.url,
    config: { hook: { url: rig.hook.url, secret: HOOK_SECRET, timeoutMs: o.hookTimeoutMs ?? 3000, ...(o.hookMaxConcurrent === undefined ? {} : { maxConcurrent: o.hookMaxConcurrent }) }, ...config },
  });
  return rig;
}

function metricsGet(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: "/metrics", agent: false }, (res) => {
        let t = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (t += c));
        res.on("end", () => resolve(t));
      })
      .on("error", reject);
  });
}

const scrapeText = (n: Node): Promise<string> => metricsGet(n.metrics);
const scrape = async (n: Node): Promise<Prom> => parseProm(await scrapeText(n));

async function scrapeUntil(n: Node, pred: (p: Prom) => boolean, label: string): Promise<Prom> {
  for (let i = 0; i < 150; i++) {
    const p = await scrape(n);
    if (pred(p)) return p;
    await sleep(20);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const adm = (p: Prom, result: string): number => p.get("engine_admissions_total", { result }) ?? 0;
const hookCount = (p: Prom): number => p.get("engine_hook_duration_seconds_count") ?? 0;
const resp = (p: Prom, listener: string, code: number): number => p.get("engine_http_responses_total", { listener, code: String(code) }) ?? 0;
const respTotal = (p: Prom, listener: string): number => p.select("engine_http_responses_total", { listener }).reduce((n, s) => n + s.value, 0);

/** Raw RTMP client that has done the handshake and sent connect/createStream/publish. */
async function rawPublish(n: Node): Promise<RawRtmpClient> {
  const c = await RawRtmpClient.connect(n.rtmp);
  closers.push(async () => c.destroy());
  c.sendC0C1();
  await c.waitHandshake(5000);
  c.startPublish(STREAM_KEY);
  return c;
}

async function ready(n: Node): Promise<{ status: number; json: any }> {
  const r = await fetch(`http://127.0.0.1:${n.control}/health/ready`);
  return { status: r.status, json: await r.json() };
}

// ---------------------------------------------------------------- V9

describe("V9 new metrics (dist/main.js)", () => {
  it("V9 admissions{result} and engine_hook_duration_seconds: allowed, denied, hook_error, hook_timeout, capacity, draining; pre-hook rejections do not observe a hook duration", async () => {
    const rig = await boot({ rtmp: { host: "127.0.0.1", port: 0, maxStreams: 1 } }, { hookTimeoutMs: 300 });
    const { node } = rig;
    const p0 = await scrape(node);
    expect(p0.families.get("engine_admissions_total")!.type).toBe("counter");
    expect(p0.families.get("engine_hook_duration_seconds")!.type).toBe("histogram");
    expect(hookCount(p0)).toBe(0);
    expect(p0.select("engine_admissions_total")).toEqual([]);

    let prev = p0;
    const step = async (result: string, behavior: Behavior, hookCalls: number): Promise<Prom> => {
      rig.behavior = behavior;
      const calls0 = rig.hook.requests.length;
      await rawPublish(node);
      const p = await scrapeUntil(node, (s) => adm(s, result) === adm(prev, result) + 1, `admission ${result}`);
      expect(rig.hook.requests.length - calls0, `hook requests for ${result}`).toBe(hookCalls);
      expect(hookCount(p) - hookCount(prev), `hook duration count for ${result}`).toBe(hookCalls);
      prev = p;
      return p;
    };

    await step("denied", "deny", 1);
    await step("hook_error", "status500", 1);
    const t = await step("hook_timeout", "hang", 1);
    expect(t.get("engine_hook_duration_seconds_sum")!).toBeGreaterThan(0.25); // the 300 ms timeout is observed
    await step("allowed", "allow", 1); // this connection stays: the registry is now full (maxStreams 1)
    expect((await scrape(node)).get("engine_rtmp_connections")).toBe(1);
    await step("capacity", "allow", 0); // rejected before the hook: no hook request, no duration
    const before = prev;
    expect((await node.api("PUT", "/v1/node/draining", { body: { draining: true } })).status).toBe(200);
    await step("draining", "allow", 0); // draining is checked before the stream limit
    expect(adm(prev, "capacity")).toBe(adm(before, "capacity"));
    expect(Object.fromEntries(prev.select("engine_admissions_total").map((s) => [s.labels.result, s.value]))).toEqual({ denied: 1, hook_error: 1, hook_timeout: 1, allowed: 1, capacity: 1, draining: 1 });
    expect(hookCount(prev)).toBe(4);
  });

  it("V9 capacity also counts hook_busy (hook.maxConcurrent)", async () => {
    const rig2 = await boot({}, { hookMaxConcurrent: 1 });
    rig2.behavior = "hang";
    await rawPublish(rig2.node);
    await waitFor(() => rig2.hook.requests.length === 1, 5000, "first hook request");
    await rawPublish(rig2.node);
    const p = await scrapeUntil(rig2.node, (s) => adm(s, "capacity") === 1, "capacity (hook_busy)");
    expect(rig2.hook.requests.length).toBe(1);
    expect(hookCount(p)).toBe(0);
  });

  it("V9 engine_rtmp_max_streams: no sample when unlimited, the value when set", async () => {
    const unlimited = await boot();
    const a = await scrape(unlimited.node);
    expect(a.families.get("engine_rtmp_max_streams")!.type).toBe("gauge");
    expect(a.select("engine_rtmp_max_streams")).toEqual([]);
    const limited = await boot({ rtmp: { host: "127.0.0.1", port: 0, maxStreams: 7 } });
    expect((await scrape(limited.node)).get("engine_rtmp_max_streams")).toBe(7);
  });

  it("V9 engine_rtmp_tcp_rejected_total increments when rtmp.maxConnections is reached", async () => {
    const rig = await boot({ rtmp: { host: "127.0.0.1", port: 0, maxConnections: 1 } });
    const before = await scrape(rig.node);
    expect(before.get("engine_rtmp_tcp_rejected_total")).toBe(0);
    const a = net.connect(rig.node.rtmp, "127.0.0.1");
    closers.push(async () => void a.destroy());
    await new Promise<void>((r) => a.once("connect", r));
    const b = net.connect(rig.node.rtmp, "127.0.0.1");
    b.on("error", () => undefined);
    closers.push(async () => void b.destroy());
    await new Promise<void>((r) => b.once("close", () => r())); // closed at accept
    const after = await scrapeUntil(rig.node, (p) => p.get("engine_rtmp_tcp_rejected_total") === 1, "tcp rejected");
    expect(after.get("engine_rtmp_tcp_rejected_total")).toBe(1);
  });

  it("V9 engine_events_dropped_total and engine_event_delivery_failures_total (events URL on a closed port, bufferSize 1)", async () => {
    const rig = await boot({ events: { url: "http://127.0.0.1:1/events", bufferSize: 1, timeoutMs: 500 } }, { eventsUrl: "http://127.0.0.1:1/events" });
    const a = await scrape(rig.node);
    expect(a.get("engine_events_dropped_total")).toBe(0);
    const failures0 = a.get("engine_event_delivery_failures_total")!;
    // node_up is in flight (failing); every closed event is queued behind it and the buffer holds one.
    for (let i = 0; i < 3; i++) {
      const c = await rawPublish(rig.node);
      await waitFor(() => rig.hook.requests.length > i, 5000, "hook request");
      await scrapeUntil(rig.node, (p) => adm(p, "allowed") === i + 1, "admitted");
      c.destroy();
    }
    const b = await scrapeUntil(rig.node, (p) => (p.get("engine_events_dropped_total") ?? 0) >= 1 && (p.get("engine_event_delivery_failures_total") ?? 0) > failures0, "drops and failures");
    expect(b.get("engine_events_dropped_total")!).toBeGreaterThanOrEqual(1);
    expect(b.get("engine_event_delivery_failures_total")!).toBeGreaterThan(failures0);
  });

  it("V9 engine_connections_closed_total{reason}: counts a published connection (label = event reason), not a pre-publish close", async () => {
    const rig = await boot();
    // Pre-publish: a TCP socket that only connects and closes, and one that completes the handshake and closes.
    const s = net.connect(rig.node.rtmp, "127.0.0.1");
    await new Promise<void>((r) => s.once("connect", r));
    s.destroy();
    const h = await RawRtmpClient.connect(rig.node.rtmp);
    h.sendC0C1();
    await h.waitHandshake(5000);
    h.destroy();
    await sleep(300);
    const a = await scrape(rig.node);
    expect(a.families.get("engine_connections_closed_total")!.type).toBe("counter");
    expect(a.select("engine_connections_closed_total")).toEqual([]);

    // A published connection (admitted: it has a connectionId).
    const c = await rawPublish(rig.node);
    await scrapeUntil(rig.node, (p) => adm(p, "allowed") === 1, "admitted");
    c.destroy();
    const closedEv = await waitFor(() => rig.receiver.events().find((e) => e.type === "closed"), 10000, "closed event");
    const b = await scrapeUntil(rig.node, (p) => p.select("engine_connections_closed_total").length > 0, "closed counter");
    expect(b.select("engine_connections_closed_total").map((x) => [x.labels.reason, x.value])).toEqual([[closedEv.reason as string, 1]]);
    // Still the only one after a short wait: the pre-publish closes were never counted.
    await sleep(200);
    expect((await scrape(rig.node)).select("engine_connections_closed_total").reduce((n, x) => n + x.value, 0)).toBe(1);
  });

  it("V9 engine_http_responses_total: excludes /health/live and /health/ready; counts a control 401, the subscribe route when it ends, and a media hold-timeout 503", async () => {
    const env = await setup(undefined, { hls: { holdTimeoutMs: 300 } });
    const node = env.node;
    const { ff, connectionId } = await publish(env);
    void ff;
    const base = node.mediaBase;
    const plPath = `/live/${connectionId}/llhls.m3u8`;
    let text = "";
    for (let i = 0; i < 400 && !/part-[0-9]+\.[0-9]+\.m4s/.test(text); i++) {
      text = await (await fetch(base + plPath)).text();
      await sleep(50);
    }
    const msn = Number(/part-([0-9]+)\./.exec(text)![1]);

    // Settle: let the engine observe the responses above, then take the baseline.
    await sleep(300);
    const a = await scrape(node);
    const tally = (codes: number[]): Record<number, number> => codes.reduce<Record<number, number>>((m, c) => ((m[c] = (m[c] ?? 0) + 1), m), {});

    // Control: health (excluded, any number), 401, 200.
    for (let i = 0; i < 3; i++) {
      expect((await node.api("GET", "/health/live", { token: null })).status).toBe(200);
      expect((await node.api("GET", "/health/ready", { token: null })).status).toBe(200);
    }
    expect((await node.api("GET", "/v1/connections", { token: "wrong" })).status).toBe(401);
    expect((await node.api("GET", "/v1/connections")).status).toBe(200);
    const b = await scrapeUntil(node, (p) => resp(p, "control", 401) === resp(a, "control", 401) + 1 && resp(p, "control", 200) === resp(a, "control", 200) + 1, "control responses");
    expect(respTotal(b, "control") - respTotal(a, "control")).toBe(2); // health responses were not counted

    // Subscribe: a 200 subscription is counted when it ends, not while it runs.
    const sub = await Subscriber.open(node.control, { streamIds: ["stream-p2"] }, { token: METADATA_SECRET });
    expect(sub.status).toBe(200);
    await sleep(300);
    expect(resp(await scrape(node), "control", 200)).toBe(resp(b, "control", 200));
    sub.destroy();
    const c = await scrapeUntil(node, (p) => resp(p, "control", 200) === resp(b, "control", 200) + 1, "subscription counted at its end");
    expect(respTotal(c, "control") - respTotal(b, "control")).toBe(1);

    // Media: a 404 and a blocking reload that hold-times out (503 after 300 ms).
    const codes: number[] = [(await fetch(`${base}/nope`)).status];
    for (const ahead of [2, 1]) {
      const r = await fetch(`${base}${plPath}?_HLS_msn=${msn + ahead}`);
      codes.push(r.status);
      if (r.status === 503) break;
    }
    expect(codes).toContain(503);
    const expected = tally(codes);
    const d = await scrapeUntil(node, (p) => respTotal(p, "media") - respTotal(c, "media") >= codes.length, "media responses");
    for (const [code, n] of Object.entries(expected)) expect(resp(d, "media", Number(code)) - resp(c, "media", Number(code)), `media ${code}`).toBe(n);
    expect(respTotal(d, "media") - respTotal(c, "media")).toBe(codes.length);
    expect(respTotal(d, "control")).toBe(respTotal(c, "control"));
  });

  it("V9 exposition of every new metric (real scrape)", async () => {
    const rig = await boot({ rtmp: { host: "127.0.0.1", port: 0, maxStreams: 2, maxConnections: 5 } });
    const c = await rawPublish(rig.node);
    await scrapeUntil(rig.node, (p) => adm(p, "allowed") === 1, "admitted");
    c.destroy();
    await fetch(`${rig.node.mediaBase}/nope`);
    const p = await scrapeUntil(rig.node, (s) => s.select("engine_connections_closed_total").length > 0 && resp(s, "media", 404) === 1, "all samples");
    const text = await scrapeText(rig.node);
    const lines = text.split("\n").filter((l) => /^(#.*|)engine_(admissions_total|hook_duration_seconds|rtmp_max_streams|rtmp_tcp_rejected_total|events_dropped_total|event_delivery_failures_total|connections_closed_total|http_responses_total)/.test(l) || /^# (HELP|TYPE) engine_(admissions|hook_duration|rtmp_max|rtmp_tcp|events_dropped|event_delivery|connections_closed|http_responses)/.test(l));
    if (process.env.P5_PRINT_SCRAPE) process.stdout.write(lines.join("\n") + "\n");
    expect(p.get("engine_rtmp_max_streams")).toBe(2);
    expect(p.get("engine_rtmp_tcp_rejected_total")).toBe(0);
    expect(p.get("engine_events_dropped_total")).toBe(0);
    expect(p.get("engine_event_delivery_failures_total")).toBe(0);
    expect(p.get("engine_hook_duration_seconds_count")).toBe(1);
    expect(p.get("engine_admissions_total", { result: "allowed" })).toBe(1);
    expect(p.select("engine_http_responses_total")).toEqual([{ name: "engine_http_responses_total", labels: { listener: "media", code: "404" }, value: 1 }]);
  });
});

// ---------------------------------------------------------------- V4

describe("V4 readiness (dist/main.js)", () => {
  it("V4 maxStreams 1: /health/ready is 503 full while one stream is up and 200 after it closes; draining + full → draining", async () => {
    const env = await setup(undefined, { rtmp: { host: "127.0.0.1", port: 0, maxStreams: 1 } });
    const node = env.node;
    expect(await ready(node)).toEqual({ status: 200, json: { status: "ready" } });
    const first = await publish(env);
    expect(await ready(node)).toEqual({ status: 503, json: { error: "full" } });

    // draining + full → draining; leaving draining → full again.
    expect((await node.api("PUT", "/v1/node/draining", { body: { draining: true } })).status).toBe(200);
    expect(await ready(node)).toEqual({ status: 503, json: { error: "draining" } });
    expect((await node.api("PUT", "/v1/node/draining", { body: { draining: false } })).status).toBe(200);
    expect(await ready(node)).toEqual({ status: 503, json: { error: "full" } });

    first.ff.proc.kill("SIGKILL");
    await waitEvent(env, (e) => e.type === "closed" && e.connectionId === first.connectionId, "closed event");
    expect(await ready(node)).toEqual({ status: 200, json: { status: "ready" } });
    // draining alone → draining
    expect((await node.api("PUT", "/v1/node/draining", { body: { draining: true } })).status).toBe(200);
    expect(await ready(node)).toEqual({ status: 503, json: { error: "draining" } });
  });
});

// ---------------------------------------------------------------- V2

describe("V2 log lines (dist/main.js, default level info)", () => {
  it("V2 a published connection's close line carries connectionId, streamId, reason, remoteAddress, durationMs; a pre-publish close is not logged at info; no 'rtmp command' lines at info", async () => {
    const env = await setup();
    const node = env.node;
    // Pre-publish closes: bare TCP, and a completed handshake.
    const s = net.connect(node.rtmp, "127.0.0.1");
    await new Promise<void>((r) => s.once("connect", r));
    s.destroy();
    const h = await RawRtmpClient.connect(node.rtmp);
    h.sendC0C1();
    await h.waitHandshake(5000);
    h.destroy();
    await sleep(500);
    expect(node.out().filter((l) => l.msg === "connection closed")).toEqual([]);

    const p = await publish(env);
    p.ff.proc.kill("SIGKILL");
    const line = await waitFor(() => node.out().find((l) => l.msg === "connection closed"), 10000, "close line");
    expect(line).toMatchObject({ level: "info", connectionId: p.connectionId, streamId: "stream-p2", remoteAddress: "127.0.0.1" });
    expect(typeof line.reason).toBe("string");
    expect(typeof line.durationMs).toBe("number");
    expect(line.durationMs as number).toBeGreaterThan(0);
    expect(node.out().filter((l) => l.msg === "connection closed")).toHaveLength(1);
    expect(node.out().filter((l) => l.msg === "rtmp command")).toEqual([]);
    expect(node.out().filter((l) => l.level === "debug")).toEqual([]);
  });

  it("V2 a pipeline warning carries connectionId and streamId (trigger: FLV/Sorenson video after admission → media_pipeline_fail unsupported_video_codec)", async () => {
    const env = await setup();
    const ff = spawnFfmpeg(env.node.rtmp, STREAM_KEY, [], { videoCodec: ["-c:v", "flv"] });
    void ff;
    const warn = await waitFor(() => env.node.out().find((l) => l.msg === "media_pipeline_fail"), 15000, "media_pipeline_fail");
    const closed = await waitFor(() => env.node.out().find((l) => l.msg === "connection closed"), 10000, "close line");
    expect(warn).toMatchObject({ level: "warn", detail: "unsupported_video_codec", connectionId: closed.connectionId, streamId: "stream-p2" });
  });
});
