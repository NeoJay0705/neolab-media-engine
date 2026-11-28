import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { closedPortUrl, HOOK_SECRET, killChildren, spawnFfmpeg, STREAM_KEY, waitFor, type Ffmpeg } from "./helpers/harness.js";

/** Process-level tests of dist/main.js (design §10: V1, V3, V5, V6). */

const CONTROL_SECRET = "CONTROLSECRET-p2-7c1e";
const dir = mkdtempSync(join(tmpdir(), "p2-process-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Ev {
  type: string;
  nodeId: string;
  bootId: string;
  seq: number;
  ts: number;
  [k: string]: unknown;
}

interface Receiver {
  url: string;
  requests: Array<{ headers: http.IncomingHttpHeaders; body: string; at: number }>;
  events(): Ev[];
  close(): Promise<void>;
}

async function startReceiver(): Promise<Receiver> {
  const requests: Receiver["requests"] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      requests.push({ headers: req.headers, body, at: Date.now() });
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/events`,
    requests,
    events: () => requests.flatMap((r) => (JSON.parse(r.body) as { events: Ev[] }).events),
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

interface Node {
  proc: ChildProcess;
  out(): Record<string, unknown>[];
  all(): string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  exited(): boolean;
  rtmp: number;
  media: number;
  control: number;
  mediaBase: string;
  api(method: string, path: string, o?: { token?: string | null; body?: unknown; raw?: string }): Promise<{ status: number; json: any; headers: Headers }>;
}

const children = new Set<ChildProcess>();
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await killChildren();
  for (const c of children) c.kill("SIGKILL");
  children.clear();
  for (const f of closers.splice(0)) await f();
});

function writeConfig(extra: Record<string, unknown>): string {
  const p = join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify({ nodeId: "node-p2", rtmp: { host: "127.0.0.1", port: 0 }, http: { host: "127.0.0.1", port: 0 }, ...extra }));
  return p;
}

const ADVERTISE = { mediaUrl: "http://media.test:8080", controlUrl: "http://control.test:8090" };

interface NodeOptions {
  hookUrl: string;
  eventsUrl: string;
  controlPort?: number;
  shutdown?: Record<string, number>;
}

async function startNode(o: NodeOptions): Promise<Node> {
  const cfg = writeConfig({
    hook: { url: o.hookUrl, secret: HOOK_SECRET, timeoutMs: 3000 },
    control: { host: "127.0.0.1", port: o.controlPort ?? 0, secret: CONTROL_SECRET },
    events: { url: o.eventsUrl },
    advertise: ADVERTISE,
    shutdown: o.shutdown ?? { flushTimeoutMs: 1000 },
  });
  const node = spawnNode(cfg);
  const find = (msg: string): Promise<Record<string, unknown>> => waitFor(() => node.out().find((l) => l.msg === msg), 10000, msg);
  node.media = (await find("http listening")).port as number;
  node.control = (await find("control listening")).port as number;
  node.rtmp = (await find("rtmp listening")).port as number;
  node.mediaBase = `http://127.0.0.1:${node.media}`;
  return node;
}

function spawnNode(cfg: string): Node {
  const proc = spawn("node", ["dist/main.js", "--config", cfg], { stdio: ["ignore", "pipe", "pipe"] });
  children.add(proc);
  let out = "";
  let err = "";
  let exited = false;
  proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
  proc.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    proc.on("close", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    }),
  );
  const node: Node = {
    proc,
    out: () => out.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>),
    all: () => out + err,
    exit,
    exited: () => exited,
    rtmp: 0,
    media: 0,
    control: 0,
    mediaBase: "",
    async api(method, path, o = {}) {
      const headers: Record<string, string> = {};
      if (o.token !== null) headers.Authorization = `Bearer ${o.token ?? CONTROL_SECRET}`;
      const init: RequestInit = { method, headers };
      if (o.body !== undefined) init.body = JSON.stringify(o.body);
      if (o.raw !== undefined) init.body = o.raw;
      const r = await fetch(`http://127.0.0.1:${node.control}${path}`, init);
      const text = await r.text();
      return { status: r.status, json: text === "" ? undefined : JSON.parse(text), headers: r.headers };
    },
  };
  return node;
}

interface Env {
  receiver: Receiver;
  hook: { port: number; close(): Promise<void> };
  hookCalls: number;
  node: Node;
}

async function setup(shutdown?: Record<string, number>): Promise<Env> {
  const receiver = await startReceiver();
  closers.push(() => receiver.close());
  const env = { receiver, hookCalls: 0 } as Env;
  env.hook = await startHookServer({ secret: HOOK_SECRET, keys: { [STREAM_KEY]: "stream-p2" }, port: 0, host: "127.0.0.1", onRequest: () => void env.hookCalls++ });
  closers.push(() => env.hook.close());
  env.node = await startNode({ hookUrl: `http://127.0.0.1:${env.hook.port}/`, eventsUrl: receiver.url, ...(shutdown === undefined ? {} : { shutdown }) });
  return env;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const waitEvent = (env: Env, pred: (e: Ev) => boolean, label: string, ms = 20000): Promise<Ev> => waitFor(() => env.receiver.events().find(pred), ms, label);

/** Publishes and waits for the `ready` event. */
async function publish(env: Env): Promise<{ ff: Ffmpeg; connectionId: string; ready: Ev }> {
  const before = new Set(env.receiver.events().filter((e) => e.type === "ready").map((e) => e.connectionId));
  const ff = spawnFfmpeg(env.node.rtmp, STREAM_KEY);
  const ready = await waitEvent(env, (e) => e.type === "ready" && !before.has(e.connectionId), "ready event");
  return { ff, connectionId: ready.connectionId as string, ready };
}

const lastPart = (text: string): [number, number] => {
  const all = [...text.matchAll(/part-(\d+)\.(\d+)\.m4s/g)];
  const m = all[all.length - 1];
  return m ? [Number(m[1]), Number(m[2])] : [-1, -1];
};
const after = (a: [number, number], b: [number, number]): boolean => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

async function playlist(env: Env, id: string): Promise<{ status: number; text: string }> {
  const r = await fetch(`${env.node.mediaBase}/live/${id}/llhls.m3u8`);
  return { status: r.status, text: await r.text() };
}

describe("V1 events on the real process", () => {
  it("V1: node_up is seq 1 with the advertise endpoints; ready and closed carry the §4.1 fields; seq is contiguous", async () => {
    const env = await setup();
    const { ff, connectionId, ready } = await publish(env);
    ff.proc.kill("SIGINT");
    const closed = await waitEvent(env, (e) => e.type === "closed", "closed event");
    const evs = env.receiver.events();
    const bootId = env.node.out()[0]!.bootId as string;

    expect(evs[0]).toMatchObject({ type: "node_up", seq: 1, nodeId: "node-p2", bootId, endpoints: { media: ADVERTISE.mediaUrl, control: ADVERTISE.controlUrl } });
    expect(Object.keys(evs[0]!).sort()).toEqual(["bootId", "endpoints", "nodeId", "seq", "ts", "type"]);
    expect(Object.keys(ready).sort()).toEqual(["bootId", "connectionId", "nodeId", "seq", "streamId", "ts", "type"]);
    expect(ready).toMatchObject({ connectionId, streamId: "stream-p2" });
    expect(Object.keys(closed).sort()).toEqual(["bootId", "connectionId", "nodeId", "reason", "seq", "streamId", "ts", "type"]);
    expect(closed).toMatchObject({ connectionId, streamId: "stream-p2" });
    expect(typeof closed.reason).toBe("string");
    evs.forEach((e, i) => {
      expect(e.seq).toBe(i + 1);
      expect(e.nodeId).toBe("node-p2");
      expect(e.bootId).toBe(bootId);
    });
    expect(evs.map((e) => e.type)).toEqual(["node_up", "ready", "closed"]);
    for (const r of env.receiver.requests) expect(r.headers.authorization).toBe(`Bearer ${HOOK_SECRET}`);
    env.node.proc.kill("SIGTERM");
    expect(await env.node.exit).toEqual({ code: 0, signal: null });
  }, 60000);

  it("V1: control port already in use -> exit 1 and the receiver gets no request", async () => {
    const receiver = await startReceiver();
    closers.push(() => receiver.close());
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise<void>((r) => blocker.close(() => r())));
    const port = (blocker.address() as net.AddressInfo).port;
    const cfg = writeConfig({
      hook: { url: "http://127.0.0.1:1/hook", secret: HOOK_SECRET },
      control: { host: "127.0.0.1", port, secret: CONTROL_SECRET },
      events: { url: receiver.url },
      advertise: ADVERTISE,
    });
    const node = spawnNode(cfg);
    expect((await node.exit).code).toBe(1);
    await sleep(700);
    expect(receiver.requests).toHaveLength(0);
    expect(node.all()).not.toContain(CONTROL_SECRET);
  }, 30000);
});

describe("V3 control API", () => {
  it("V3: 401 without or with a wrong token, before routing and method checks", async () => {
    const env = await setup();
    const cases: Array<[string, string, unknown?]> = [
      ["GET", "/v1/connections"],
      ["GET", "/v1/connections/x"],
      ["POST", "/v1/connections/x/terminate"],
      ["PUT", "/v1/node/draining", { draining: true }],
      ["GET", "/nope"],
      ["DELETE", "/v1/connections"],
      ["GET", "/v1/node"],
    ];
    for (const [method, path, body] of cases) {
      for (const token of [null, "wrong-token", `${CONTROL_SECRET}x`, ""]) {
        const r = await env.node.api(method, path, { token, ...(body === undefined ? {} : { body }) });
        expect(r.status, `${method} ${path} token=${String(token)}`).toBe(401);
        expect(r.json).toEqual({ error: "unauthorized" });
        expect(r.headers.get("cache-control")).toBe("no-store");
      }
    }
    // The draining route must not have been reached.
    expect((await env.node.api("GET", "/health/ready", { token: null })).status).toBe(200);
    // Health needs no credential; non-GET -> 405.
    expect((await env.node.api("GET", "/health/live", { token: null })).status).toBe(200);
    expect((await env.node.api("POST", "/health/live", { token: null })).status).toBe(405);
    expect((await env.node.api("PUT", "/health/ready", { token: null })).status).toBe(405);
    // Authenticated: unknown path 404, wrong method 405, invalid body 400, oversized body 413.
    expect((await env.node.api("GET", "/nope")).status).toBe(404);
    expect((await env.node.api("GET", "/v1/node")).status).toBe(404);
    expect((await env.node.api("DELETE", "/v1/connections")).status).toBe(405);
    expect((await env.node.api("GET", "/v1/node/draining")).status).toBe(405);
    expect((await env.node.api("PUT", "/v1/node/draining", { raw: "{nope" })).status).toBe(400);
    expect((await env.node.api("PUT", "/v1/node/draining", { body: { draining: "yes" } })).status).toBe(400);
    expect((await env.node.api("PUT", "/v1/node/draining", { raw: JSON.stringify({ draining: true, pad: "x".repeat(5000) }) })).status).toBe(413);
    expect((await env.node.api("GET", "/health/ready", { token: null })).status).toBe(200);
    expect(env.node.all()).not.toContain(CONTROL_SECRET);
  }, 30000);

  it("V3: list/get snapshots with advancing lastMediaAt; terminate -> 204, closed/terminated, ENDLIST, then 404; secret not logged", async () => {
    const env = await setup();
    const { connectionId } = await publish(env);

    const l1 = await env.node.api("GET", "/v1/connections");
    expect(l1.status).toBe(200);
    expect(l1.headers.get("cache-control")).toBe("no-store");
    expect(l1.headers.get("content-type")).toContain("application/json");
    const bootId = env.node.out()[0]!.bootId;
    expect(l1.json).toMatchObject({ nodeId: "node-p2", bootId });
    expect(l1.json.connections).toHaveLength(1);
    const s1 = l1.json.connections[0];
    expect(Object.keys(s1).sort()).toEqual(["connectionId", "lastMediaAt", "stalled", "startedAt", "state", "streamId"]);
    expect(s1).toMatchObject({ connectionId, streamId: "stream-p2", state: "ready", stalled: false });
    expect(typeof s1.startedAt).toBe("number");

    await sleep(600);
    const g = await env.node.api("GET", `/v1/connections/${connectionId}`);
    expect(g.status).toBe(200);
    expect(g.json).toMatchObject({ nodeId: "node-p2", bootId });
    expect(Object.keys(g.json.connection).sort()).toEqual(Object.keys(s1).sort());
    expect(g.json.connection.connectionId).toBe(connectionId);
    expect(g.json.connection.lastMediaAt).toBeGreaterThan(s1.lastMediaAt);

    const t = await env.node.api("POST", `/v1/connections/${connectionId}/terminate`);
    expect(t.status).toBe(204);
    expect(t.json).toBeUndefined();
    const closed = await waitEvent(env, (e) => e.type === "closed" && e.connectionId === connectionId, "closed event");
    expect(closed.reason).toBe("terminated");

    const start = Date.now();
    let text = "";
    for (;;) {
      const r = await playlist(env, connectionId);
      text = r.text;
      if (r.status === 200 && text.includes("#EXT-X-ENDLIST")) break;
      if (Date.now() - start > 10000) throw new Error(`no ENDLIST:\n${text}`);
      await sleep(100);
    }

    expect((await env.node.api("GET", `/v1/connections/${connectionId}`)).status).toBe(404);
    expect((await env.node.api("POST", `/v1/connections/${connectionId}/terminate`)).status).toBe(404);
    expect((await env.node.api("POST", "/v1/connections/unknown/terminate")).json).toEqual({ error: "not_found" });
    expect((await env.node.api("GET", "/v1/connections")).json.connections).toEqual([]);
    expect(env.node.all()).not.toContain(CONTROL_SECRET);
  }, 60000);
});

describe("V5 API drain", () => {
  it("V5: readiness 503, publish rejected without hook call, live stream continues, process stays up at 0 connections, leaving drain restores admission", async () => {
    const env = await setup();
    const a = await publish(env);
    const hookBefore = env.hookCalls;
    expect(hookBefore).toBe(1);

    const d = await env.node.api("PUT", "/v1/node/draining", { body: { draining: true } });
    expect(d.status).toBe(200);
    expect(d.json).toEqual({ nodeId: "node-p2", bootId: env.node.out()[0]!.bootId, draining: "api" });
    expect((await env.node.api("PUT", "/v1/node/draining", { body: { draining: true } })).json.draining).toBe("api");
    expect((await env.node.api("GET", "/health/ready", { token: null })).status).toBe(503);
    expect((await env.node.api("GET", "/health/live", { token: null })).status).toBe(200);

    // New publish: rejected, no hook request.
    const b = spawnFfmpeg(env.node.rtmp, STREAM_KEY);
    const bExit = await Promise.race([b.exit, sleep(15000).then(() => "timeout" as const)]);
    expect(bExit).not.toBe("timeout");
    const rej = await waitEvent(env, (e) => e.type === "closed" && e.connectionId !== a.connectionId, "rejected closed event");
    expect(rej).toMatchObject({ reason: "rejected", streamId: null });
    expect(env.hookCalls).toBe(hookBefore);

    // Existing stream keeps producing parts.
    const p1 = lastPart((await playlist(env, a.connectionId)).text);
    const t0 = Date.now();
    for (;;) {
      const p2 = lastPart((await playlist(env, a.connectionId)).text);
      if (after(p2, p1)) break;
      if (Date.now() - t0 > 10000) throw new Error("no new parts while draining");
      await sleep(100);
    }
    expect((await env.node.api("GET", `/v1/connections/${a.connectionId}`)).json.connection.state).toBe("ready");

    // Stream ends: process stays up and queryable.
    a.ff.proc.kill("SIGINT");
    await waitEvent(env, (e) => e.type === "closed" && e.connectionId === a.connectionId, "closed event of A");
    await sleep(1500);
    expect(env.node.exited()).toBe(false);
    const list = await env.node.api("GET", "/v1/connections");
    expect(list.status).toBe(200);
    expect(list.json.connections).toEqual([]);
    expect((await env.node.api("GET", "/health/ready", { token: null })).status).toBe(503);

    // Leave drain: readiness and admission restored.
    const off = await env.node.api("PUT", "/v1/node/draining", { body: { draining: false } });
    expect(off.json.draining).toBeNull();
    expect((await env.node.api("GET", "/health/ready", { token: null })).status).toBe(200);
    const c = await publish(env);
    expect(c.connectionId).not.toBe(a.connectionId);
    expect(env.hookCalls).toBe(hookBefore + 1);
  }, 90000);
});

describe("V6 signal drain", () => {
  it("V6a: SIGTERM keeps the process up with a live stream (readiness 503, API answers, draining:false -> 409); exits 0 after the encoder quit, closed delivered first", async () => {
    const env = await setup();
    const a = await publish(env);
    env.node.proc.kill("SIGTERM");
    await sleep(2200);
    expect(env.node.exited()).toBe(false);
    expect((await env.node.api("GET", "/health/ready", { token: null })).status).toBe(503);
    expect((await env.node.api("GET", "/health/live", { token: null })).status).toBe(200);
    const list = await env.node.api("GET", "/v1/connections");
    expect(list.json.connections).toHaveLength(1);
    const off = await env.node.api("PUT", "/v1/node/draining", { body: { draining: false } });
    expect(off.status).toBe(409);
    expect(off.json).toEqual({ error: "signal_draining" });
    expect((await env.node.api("PUT", "/v1/node/draining", { body: { draining: true } })).json.draining).toBe("signal");
    // Repeated signals are ignored (SIGINT too).
    env.node.proc.kill("SIGTERM");
    env.node.proc.kill("SIGINT");
    await sleep(500);
    expect(env.node.exited()).toBe(false);
    // Live stream still served.
    expect((await playlist(env, a.connectionId)).status).toBe(200);

    a.ff.proc.kill("SIGINT");
    expect(await env.node.exit).toEqual({ code: 0, signal: null });
    const closed = env.receiver.events().filter((e) => e.type === "closed" && e.connectionId === a.connectionId);
    expect(closed).toHaveLength(1);
    expect(env.node.out().some((l) => l.msg === "engine stopping")).toBe(true);
    expect(env.node.all()).not.toContain(CONTROL_SECRET);
  }, 90000);

  it("V6a: SIGINT behaves like SIGTERM", async () => {
    const env = await setup();
    const a = await publish(env);
    env.node.proc.kill("SIGINT");
    await sleep(1500);
    expect(env.node.exited()).toBe(false);
    expect((await env.node.api("GET", "/health/ready", { token: null })).status).toBe(503);
    a.ff.proc.kill("SIGINT");
    expect(await env.node.exit).toEqual({ code: 0, signal: null });
  }, 60000);

  it("V6b: maxDrainWaitMs expiry closes the connection with `shutdown`, delivers it, exits 0", async () => {
    const env = await setup({ maxDrainWaitMs: 1500, flushTimeoutMs: 2000 });
    const a = await publish(env);
    const t0 = Date.now();
    env.node.proc.kill("SIGTERM");
    const exit = await env.node.exit;
    expect(exit).toEqual({ code: 0, signal: null });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
    const closed = env.receiver.events().filter((e) => e.type === "closed" && e.connectionId === a.connectionId);
    expect(closed).toHaveLength(1);
    expect(closed[0]!.reason).toBe("shutdown");
    const evs = env.receiver.events();
    evs.forEach((e, i) => expect(e.seq).toBe(i + 1));
  }, 60000);

  it("V6c: no stream, unreachable events URL: SIGTERM exits 0 within flushTimeoutMs + 2 s", async () => {
    const dead = await closedPortUrl();
    const hook = await startHookServer({ secret: HOOK_SECRET, keys: {}, port: 0, host: "127.0.0.1" });
    closers.push(() => hook.close());
    const node = await startNode({ hookUrl: `http://127.0.0.1:${hook.port}/`, eventsUrl: dead.replace("/hook", "/events"), shutdown: { flushTimeoutMs: 1000 } });
    await sleep(300);
    const t0 = Date.now();
    node.proc.kill("SIGTERM");
    expect(await node.exit).toEqual({ code: 0, signal: null });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900); // node_up was still undelivered: flush waited for its deadline
  }, 30000);
});
