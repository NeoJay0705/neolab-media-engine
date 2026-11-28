import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { parseConfig, type Config } from "../../src/config/index.js";
import { createLogger } from "../../src/log/index.js";
import { createRtmpServer, type CloseReason, type LifecycleObserver, type Snapshot, type IngestInfo, type MediaSink, type RtmpServer, type SinkControl, type SinkFactory } from "../../src/rtmp/server.js";

export const STREAM_KEY = "KEY-very-secret-8f3a";
export const HOOK_SECRET = "HOOKSECRET-d41d8cd9";

/** The P2 sections that every valid config needs (fake values). */
export const P2_REQUIRED = {
  control: { host: "127.0.0.1", port: 0, secret: "CONTROLSECRET-test" },
  metadata: { secret: "METADATASECRET-test" },
  events: { url: "http://127.0.0.1:1/events" },
  advertise: { mediaUrl: "http://127.0.0.1:8080", controlUrl: "http://127.0.0.1:8090" },
};

export type LogLine = { level: string; msg: string; [k: string]: unknown };

export async function waitFor<T>(fn: () => T | undefined | false | null, timeoutMs = 20000, label = "condition"): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false && v !== null) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export interface RecordedSink {
  info: IngestInfo;
  ctl: SinkControl;
  audio: Array<{ ts: number; len: number }>;
  video: Array<{ ts: number; len: number }>;
  closes: CloseReason[];
}

export interface SinkBehavior {
  /** Call ctl.ready() on the first video message. */
  readyOnFirstVideo?: boolean;
}

export interface Engine {
  server: RtmpServer;
  port: number;
  config: Config;
  lines: string[];
  logs(): LogLine[];
  closedLogs(): LogLine[];
  sinks: RecordedSink[];
  stop(): Promise<void>;
}

export interface EngineOptions {
  hookUrl?: string;
  hookTimeoutMs?: number;
  rtmp?: Record<string, number>;
  sink?: SinkBehavior;
  sinkFactory?: SinkFactory;
  observer?: LifecycleObserver;
}

export interface ObservedEvent {
  type: "ready" | "stalled" | "recovered" | "closed";
  snapshot: Snapshot;
  reason?: CloseReason;
}

/** A lifecycle observer that records every call in order. */
export function recordingObserver(): { observer: LifecycleObserver; events: ObservedEvent[] } {
  const events: ObservedEvent[] = [];
  const observer: LifecycleObserver = {
    ready: (snapshot) => void events.push({ type: "ready", snapshot }),
    stalled: (snapshot) => void events.push({ type: "stalled", snapshot }),
    recovered: (snapshot) => void events.push({ type: "recovered", snapshot }),
    closed: (snapshot, reason) => void events.push({ type: "closed", snapshot, reason }),
  };
  return { observer, events };
}

export async function startEngine(opts: EngineOptions = {}): Promise<Engine> {
  const config = parseConfig({
    nodeId: "node-test",
    rtmp: { host: "127.0.0.1", port: 0, idleTimeoutMs: 20000, startupTimeoutMs: 20000, noMediaTimeoutMs: 20000, ...opts.rtmp },
    ...P2_REQUIRED,
    hook: { url: opts.hookUrl ?? "http://127.0.0.1:1/hook", secret: HOOK_SECRET, timeoutMs: opts.hookTimeoutMs ?? 3000 },
  });
  const lines: string[] = [];
  const logger = createLogger((l) => lines.push(l));
  const sinks: RecordedSink[] = [];
  const sinkFactory: SinkFactory =
    opts.sinkFactory ??
    ((info, ctl) => {
      const rec: RecordedSink = { info, ctl, audio: [], video: [], closes: [] };
      sinks.push(rec);
      const sink: MediaSink = {
        onAudio: (ts, p) => void rec.audio.push({ ts, len: p.length }),
        onVideo: (ts, p) => {
          rec.video.push({ ts, len: p.length });
          if (opts.sink?.readyOnFirstVideo && rec.video.length === 1) ctl.ready();
        },
        close: (r) => void rec.closes.push(r),
      };
      return sink;
    });
  const server = createRtmpServer({ config, nodeId: "node-test", bootId: "boot-test", logger, sinkFactory, ...(opts.observer === undefined ? {} : { observer: opts.observer }) });
  const { port } = await server.listen();
  const logs = (): LogLine[] => lines.map((l) => JSON.parse(l) as LogLine);
  return {
    server,
    port,
    config,
    lines,
    logs,
    closedLogs: () => logs().filter((l) => l.msg === "connection closed"),
    sinks,
    stop: () => server.close(),
  };
}

// ---------------------------------------------------------------- ffmpeg

const children = new Set<ChildProcess>();

export interface Ffmpeg {
  proc: ChildProcess;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stderr(): string;
}

export interface PublishOptions {
  /** Output options inserted before the codec options (e.g. "-an"). */
  extra?: string[];
  size?: string;
  gop?: number;
  videoCodec?: string[];
  audioCodec?: string[];
}

export function spawnFfmpeg(port: number, key: string, extra: string[] = [], o: PublishOptions = {}): Ffmpeg {
  const args = [
    "-hide_banner", "-loglevel", "error", "-re",
    "-f", "lavfi", "-i", `testsrc=size=${o.size ?? "320x240"}:rate=30`,
    "-f", "lavfi", "-i", "sine=frequency=440",
    ...extra,
    ...(o.videoCodec ?? ["-c:v", "libx264", "-preset", "ultrafast", "-g", String(o.gop ?? 60), "-sc_threshold", "0"]),
    ...(o.audioCodec ?? ["-c:a", "aac"]),
    "-f", "flv", `rtmp://127.0.0.1:${port}/live/${key}`,
  ];
  const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
  children.add(proc);
  let err = "";
  proc.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.on("close", (code, signal) => {
      children.delete(proc);
      resolve({ code, signal });
    });
  });
  return { proc, exit, stderr: () => err };
}

export async function killChildren(): Promise<void> {
  for (const p of children) p.kill("SIGKILL");
  children.clear();
}

// ---------------------------------------------------------------- stub hook server

export interface Stub {
  url: string;
  port: number;
  requests: Array<{ headers: http.IncomingHttpHeaders; body: string }>;
  close(): Promise<void>;
}

export async function startStubHook(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void): Promise<Stub> {
  const requests: Stub["requests"] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      requests.push({ headers: req.headers, body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    port,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

/** A URL on a port where nothing listens. */
export async function closedPortUrl(): Promise<string> {
  // Port 1 is privileged and never listened on here: a freed ephemeral port could be reused by a parallel test.
  return "http://127.0.0.1:1/hook";
}
