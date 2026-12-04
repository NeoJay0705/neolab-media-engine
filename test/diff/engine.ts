import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

/** Engine process, event receiver and config for one side of a differential scenario. */

export const STREAM_KEY = "KEY-diff-3f9a-secret";
export const STREAM_ID = "stream-diff";
export const HOOK_SECRET = "HOOKSECRET-diff-7a21";
export const CONTROL_SECRET = "CONTROLSECRET-diff-5d0c";
export const METADATA_SECRET = "METADATASECRET-diff-91be";

/** `[command, args]` for an engine: an explicit executable, or (undefined) the Node engine `node dist/main.js` (cwd = repo root). */
export function engineCmdFor(bin: string | undefined, ...engineArgs: string[]): [string, string[]] {
  return bin ? [bin, engineArgs] : ["node", ["dist/main.js", ...engineArgs]];
}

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
  /** Every POST body as parsed `events`, in arrival order (one array per request), duplicates included. */
  batches: Ev[][];
  /**
   * The events in `seq` order as a backend sees them: delivery is at-least-once (a batch whose request timed out is sent again),
   * so an event with a `seq` not above the highest seen so far is a duplicate and ignored (as examples/hook-server does).
   */
  events(): Ev[];
  /** Number of events ignored as duplicates. */
  duplicates(): number;
  close(): Promise<void>;
}

function dedupe(all: Ev[]): Ev[] {
  let last = 0;
  return all.filter((e) => e.seq > last && ((last = e.seq), true));
}

export async function startReceiver(): Promise<Receiver> {
  const batches: Ev[][] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      try {
        batches.push((JSON.parse(body) as { events: Ev[] }).events);
      } catch {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/events`,
    batches,
    events: () => dedupe(batches.flat()),
    duplicates: () => batches.flat().length - dedupe(batches.flat()).length,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}

export function deepMerge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const cur = out[k];
    out[k] =
      typeof v === "object" && v !== null && !Array.isArray(v) && typeof cur === "object" && cur !== null && !Array.isArray(cur)
        ? deepMerge(cur as Record<string, unknown>, v as Record<string, unknown>)
        : v;
  }
  return out;
}

export interface EngineConfigOptions {
  hookUrl: string;
  eventsUrl: string;
  /** Scenario overrides (deep-merged over the base). */
  config?: Record<string, unknown>;
  /** Side-specific overrides (DIFF_CONFIG_B), merged last. */
  extra?: Record<string, unknown>;
}

/** The same config for both sides except the ports (receiver URL; the engine ports are ephemeral). */
export function buildConfig(o: EngineConfigOptions): Record<string, unknown> {
  const base: Record<string, unknown> = {
    nodeId: "node-diff",
    rtmp: { host: "127.0.0.1", port: 0, maxIngestBitrate: 0 },
    http: { host: "127.0.0.1", port: 0 },
    metrics: { enabled: true, host: "127.0.0.1", port: 0 },
    hook: { url: o.hookUrl, secret: HOOK_SECRET, timeoutMs: 3000 },
    control: { host: "127.0.0.1", port: 0, secret: CONTROL_SECRET },
    metadata: { secret: METADATA_SECRET },
    events: { url: o.eventsUrl },
    advertise: { mediaUrl: "http://media.test:8080", controlUrl: "http://control.test:8090" },
    shutdown: { flushTimeoutMs: 1000 },
  };
  return deepMerge(deepMerge(base, o.config ?? {}), o.extra ?? {});
}

export interface EngineProc {
  proc: ChildProcess;
  /** Parsed JSON log lines of stdout so far (non-JSON lines are skipped). */
  logs(): Array<Record<string, unknown>>;
  stderr(): string;
  rtmp: number;
  media: number;
  control: number;
  mediaBase: string;
  controlBase: string;
  exited(): boolean;
  kill(): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function startEngineProc(bin: string | undefined, configPath: string): Promise<EngineProc> {
  const proc = spawn(...engineCmdFor(bin, "--config", configPath), { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  let exited = false;
  proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
  proc.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  const exit = new Promise<void>((r) =>
    proc.on("close", () => {
      exited = true;
      r();
    }),
  );
  const logs = (): Array<Record<string, unknown>> =>
    out
      .split("\n")
      .filter((l) => l !== "")
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
  const find = async (msg: string): Promise<Record<string, unknown>> => {
    const end = Date.now() + 15000;
    for (;;) {
      const l = logs().find((x) => x.msg === msg);
      if (l) return l;
      if (exited) throw new Error(`engine exited before "${msg}": ${out}${err}`);
      if (Date.now() > end) throw new Error(`timeout waiting for "${msg}": ${out}${err}`);
      await sleep(20);
    }
  };
  const media = (await find("http listening")).port as number;
  const control = (await find("control listening")).port as number;
  const rtmp = (await find("rtmp listening")).port as number;
  return {
    proc,
    logs,
    stderr: () => err,
    rtmp,
    media,
    control,
    mediaBase: `http://127.0.0.1:${media}`,
    controlBase: `http://127.0.0.1:${control}`,
    exited: () => exited,
    kill: async () => {
      if (!exited) proc.kill("SIGKILL");
      await exit;
    },
  };
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}
