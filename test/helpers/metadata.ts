import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { apply, createState } from "../../examples/playlist-builder/state.mjs";
import { HlsStore } from "../../src/hls/store.js";
import { createLogger } from "../../src/log/index.js";
import { MetadataHub, type Message } from "../../src/metadata/index.js";
import type { Config } from "../../src/config/index.js";
import { HLS } from "./media.js";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function until(pred: () => boolean, ms = 5000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(5);
  }
}

export interface HubFixture {
  store: HlsStore;
  hub: MetadataHub;
  port: number;
  logs: string[];
  /** Server-side responses of every request that got a 200. */
  serverRes: http.ServerResponse[];
  stop(): Promise<void>;
}

export interface HubFixtureOptions {
  hls?: Partial<Config["hls"]>;
  n?: number;
  t?: number;
  noProgressTimeoutMs?: number;
  /** Default 60000: no heartbeat unless a test asks for it. */
  heartbeatIntervalMs?: number;
  backlogThresholdBytes?: number;
}

/** A store, a hub (set as the store's observer) and a local HTTP server that hands every request to the hub. */
export async function startHubServer(o: HubFixtureOptions = {}): Promise<HubFixture> {
  const logs: string[] = [];
  const logger = createLogger((l) => logs.push(l));
  const store = new HlsStore({ hls: { ...HLS, maxSegmentDurationSec: 1, ...o.hls }, logger });
  const hub = new MetadataHub({
    nodeId: "node-test",
    bootId: "boot-test",
    metadata: { batchMaxMessages: o.n ?? 100, batchMaxWaitMs: o.t ?? 5, noProgressTimeoutMs: o.noProgressTimeoutMs ?? 30000, heartbeatIntervalMs: o.heartbeatIntervalMs ?? 60000 },
    store,
    logger,
    ...(o.backlogThresholdBytes !== undefined ? { backlogThresholdBytes: o.backlogThresholdBytes } : {}),
  });
  store.setObserver(hub);
  const serverRes: http.ServerResponse[] = [];
  const server = http.createServer((req, res) => {
    serverRes.push(res);
    hub.handleSubscribe(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    store,
    hub,
    port: (server.address() as AddressInfo).port,
    logs,
    serverRes,
    stop: async () => {
      store.close();
      await hub.close(100);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** A real HTTP client of the subscribe route that parses the NDJSON lines and feeds them to the reducer. */
export class Subscriber {
  status = 0;
  headers: http.IncomingHttpHeaders = {};
  bodyText = "";
  /** Every line (batch) in arrival order. */
  batches: Message[][] = [];
  messages: Message[] = [];
  state = createState();
  /** The first reducer error (e.g. a ver gap). */
  error: Error | undefined;
  ended = false;
  /** `performance.now()` at the response `end` event. */
  endedAt: number | undefined;
  /** The response `error` (e.g. an aborted/reset response), if any. */
  resError: Error | undefined;
  closed = false;
  private partial = "";
  private readonly decoder = new StringDecoder("utf8");
  private res!: http.IncomingMessage;
  private req!: http.ClientRequest;

  static open(port: number, body: unknown, opts: { mode?: "flow" | "paused" | "manual"; token?: string; method?: string } = {}): Promise<Subscriber> {
    const s = new Subscriber();
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: opts.method ?? "POST", path: "/v1/metadata/subscribe", agent: false, headers: { "Content-Length": Buffer.byteLength(text), ...(opts.token === undefined ? {} : { Authorization: `Bearer ${opts.token}` }) } }, (res) => {
        s.res = res;
        s.status = res.statusCode ?? 0;
        s.headers = res.headers;
        res.on("end", () => {
          s.ended = true;
          s.endedAt = performance.now();
        });
        res.on("close", () => (s.closed = true));
        res.on("error", (e) => {
          s.resError = e;
          s.closed = true;
        });
        if (s.status !== 200) {
          res.setEncoding("utf8");
          res.on("data", (c: string) => (s.bodyText += c));
        } else if (opts.mode === "manual") {
          res.pause();
        } else {
          res.on("data", (c: Buffer) => s.feed(c));
          if (opts.mode === "paused") res.pause();
        }
        resolve(s);
      });
      s.req = req;
      req.on("error", (e) => {
        s.closed = true;
        if (!s.status) reject(e);
      });
      req.end(text);
    });
  }

  private feed(chunk: Buffer): void {
    this.partial += this.decoder.write(chunk);
    let i: number;
    while ((i = this.partial.indexOf("\n")) >= 0) {
      const line = this.partial.slice(0, i);
      this.partial = this.partial.slice(i + 1);
      const batch = JSON.parse(line) as Message[];
      this.batches.push(batch);
      for (const m of batch) {
        this.messages.push(m);
        if (!this.error) {
          try {
            this.state = apply(this.state, m);
          } catch (e) {
            this.error = e as Error;
          }
        }
      }
    }
  }

  pause(): void {
    this.res.pause();
  }
  resume(): void {
    this.res.resume();
  }
  /** Manual mode: takes whatever the readable buffer holds, or at most `maxBytes` of it. Returns the byte count. */
  readSome(maxBytes?: number): number {
    let c = (maxBytes === undefined ? this.res.read() : this.res.read(maxBytes)) as Buffer | null;
    if (!c && maxBytes !== undefined && this.res.readableLength > 0) c = this.res.read() as Buffer | null; // fewer than maxBytes buffered
    if (c) this.feed(c);
    return c?.length ?? 0;
  }
  destroy(): void {
    this.req.destroy();
  }

  waitFor(pred: () => boolean, ms = 5000, what = "subscriber condition"): Promise<void> {
    return until(pred, ms, what);
  }
  snapshotEnded = (): boolean => this.messages.some((m) => m.type === "snapshot_end");
  ofType = (type: string): Message[] => this.messages.filter((m) => m.type === type);
  of = (cid: string): Message[] => this.messages.filter((m) => m["connectionId"] === cid);
}

/** A minimal ServerResponse stand-in for tests with fake timers. */
export class FakeRes extends EventEmitter {
  status = 0;
  headers: Record<string, unknown> = {};
  writes: string[] = [];
  destroyed = false;
  writableEnded = false;
  writableNeedDrain = false;
  writableLength = 0;
  writeHead(status: number, headers: Record<string, unknown> = {}): this {
    this.status = status;
    this.headers = headers;
    return this;
  }
  write(chunk: string | Buffer): boolean {
    this.writes.push(String(chunk));
    return true;
  }
  end(chunk?: string | Buffer): this {
    if (chunk !== undefined) this.writes.push(String(chunk));
    this.writableEnded = true;
    queueMicrotask(() => {
      this.emit("finish");
      this.emit("close");
    });
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    queueMicrotask(() => this.emit("close"));
    return this;
  }
  /** The lines written so far, parsed (status line excluded). */
  lines(): Message[][] {
    return this.writes.flatMap((w) => w.split("\n").filter((l) => l !== "")).map((l) => JSON.parse(l) as Message[]);
  }
}

export const fakeReq = (body: string): http.IncomingMessage => Readable.from([Buffer.from(body)]) as unknown as http.IncomingMessage;
export const asRes = (r: FakeRes): http.ServerResponse => r as unknown as http.ServerResponse;
