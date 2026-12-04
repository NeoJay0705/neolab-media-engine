import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHookServer } from "../../examples/hook-server/server.mjs";
import { HOOK_SECRET, killChildren, spawnFfmpeg, STREAM_KEY, waitFor, type Ffmpeg } from "./harness.js";
import { engineCmd } from "./engine-cmd.js";

/** Process-level helpers: spawn dist/main.js with a hook server and an event receiver (extracted from p2-process.test.ts). */

export const CONTROL_SECRET = "CONTROLSECRET-p2-7c1e";
export const METADATA_SECRET = "METADATASECRET-p2";
export const dir = mkdtempSync(join(tmpdir(), "process-test-"));

export interface Ev {
  type: string;
  nodeId: string;
  bootId: string;
  seq: number;
  ts: number;
  [k: string]: unknown;
}

export interface Receiver {
  url: string;
  requests: Array<{ headers: http.IncomingHttpHeaders; body: string; at: number }>;
  events(): Ev[];
  close(): Promise<void>;
}

export async function startReceiver(): Promise<Receiver> {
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

export interface Node {
  proc: ChildProcess;
  out(): Record<string, unknown>[];
  all(): string;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  exited(): boolean;
  /** `performance.now()` at the process `exit` event. */
  exitAt(): number | undefined;
  rtmp: number;
  media: number;
  control: number;
  /** Port of the metrics listener; 0 when it is disabled. */
  metrics: number;
  mediaBase: string;
  api(method: string, path: string, o?: { token?: string | null; body?: unknown; raw?: string }): Promise<{ status: number; json: any; headers: Headers }>;
}

const children = new Set<ChildProcess>();
export const closers: Array<() => Promise<void>> = [];
/** Register with `afterEach`. */
export async function cleanupProcesses(): Promise<void> {
  await killChildren();
  for (const c of children) c.kill("SIGKILL");
  children.clear();
  for (const f of closers.splice(0)) await f();
}

export function writeConfig(extra: Record<string, unknown>): string {
  const p = join(dir, `cfg-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify({ nodeId: "node-p2", rtmp: { host: "127.0.0.1", port: 0 }, http: { host: "127.0.0.1", port: 0 }, metrics: { host: "127.0.0.1", port: 0 }, ...extra }));
  return p;
}

export const ADVERTISE = { mediaUrl: "http://media.test:8080", controlUrl: "http://control.test:8090" };

export interface NodeOptions {
  hookUrl: string;
  eventsUrl: string;
  controlPort?: number;
  shutdown?: Record<string, number>;
  /** Merged over the generated config (top-level keys). */
  config?: Record<string, unknown>;
}

export async function startNode(o: NodeOptions): Promise<Node> {
  const cfg = writeConfig({
    hook: { url: o.hookUrl, secret: HOOK_SECRET, timeoutMs: 3000 },
    control: { host: "127.0.0.1", port: o.controlPort ?? 0, secret: CONTROL_SECRET },
    metadata: { secret: METADATA_SECRET },
    events: { url: o.eventsUrl },
    advertise: ADVERTISE,
    shutdown: o.shutdown ?? { flushTimeoutMs: 1000 },
    ...o.config,
  });
  const node = spawnNode(cfg);
  const find = (msg: string): Promise<Record<string, unknown>> => waitFor(() => node.out().find((l) => l.msg === msg), 10000, msg);
  node.media = (await find("http listening")).port as number;
  node.control = (await find("control listening")).port as number;
  node.rtmp = (await find("rtmp listening")).port as number;
  // "metrics listening" is logged before "rtmp listening"; absent when the listener is disabled.
  node.metrics = (node.out().find((l) => l.msg === "metrics listening")?.port as number | undefined) ?? 0;
  node.mediaBase = `http://127.0.0.1:${node.media}`;
  return node;
}

export function spawnNode(cfg: string): Node {
  const proc = spawn(...engineCmd("--config", cfg), { stdio: ["ignore", "pipe", "pipe"] });
  children.add(proc);
  let out = "";
  let err = "";
  let exited = false;
  let exitAt: number | undefined;
  proc.on("exit", () => (exitAt = performance.now()));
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
    exitAt: () => exitAt,
    rtmp: 0,
    media: 0,
    control: 0,
    metrics: 0,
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

export interface Env {
  receiver: Receiver;
  hook: { port: number; close(): Promise<void> };
  hookCalls: number;
  node: Node;
}

export async function setup(shutdown?: Record<string, number>, config?: Record<string, unknown>, keys: Record<string, unknown> = { [STREAM_KEY]: "stream-p2" }): Promise<Env> {
  const receiver = await startReceiver();
  closers.push(() => receiver.close());
  const env = { receiver, hookCalls: 0 } as Env;
  env.hook = await startHookServer({ secret: HOOK_SECRET, keys: keys as Record<string, string>, port: 0, host: "127.0.0.1", onRequest: () => void env.hookCalls++ });
  closers.push(() => env.hook.close());
  env.node = await startNode({ hookUrl: `http://127.0.0.1:${env.hook.port}/`, eventsUrl: receiver.url, ...(shutdown === undefined ? {} : { shutdown }), ...(config === undefined ? {} : { config }) });
  return env;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const waitEvent = (env: Env, pred: (e: Ev) => boolean, label: string, ms = 20000): Promise<Ev> => waitFor(() => env.receiver.events().find(pred), ms, label);

/** Publishes and waits for the `ready` event. */
export async function publish(env: Env): Promise<{ ff: Ffmpeg; connectionId: string; ready: Ev }> {
  const before = new Set(env.receiver.events().filter((e) => e.type === "ready").map((e) => e.connectionId));
  const ff = spawnFfmpeg(env.node.rtmp, STREAM_KEY);
  const ready = await waitEvent(env, (e) => e.type === "ready" && !before.has(e.connectionId), "ready event");
  return { ff, connectionId: ready.connectionId as string, ready };
}


