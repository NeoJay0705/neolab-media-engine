import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { EventSender, type EventSenderOptions, type LifecycleEvent } from "../src/events/index.js";
import { createLogger } from "../src/log/index.js";
import type { Snapshot } from "../src/rtmp/lifecycle.js";

const SECRET = "s3cr3t-hook-value-xyz";

interface Received {
  headers: IncomingMessage["headers"];
  events: LifecycleEvent[];
}
type Handler = (req: IncomingMessage, res: ServerResponse, n: number) => void;

interface Receiver {
  server: Server;
  port: number;
  url: string;
  requests: Received[];
  maxConcurrent: number;
  closedSockets: number;
  listen(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** A receiver on a fixed port; call listen() (possibly later) to bring it up. */
async function receiver(handler: Handler | null = null, port?: number): Promise<Receiver> {
  const p = port ?? (await freePort());
  let inflight = 0;
  const r: Receiver = {
    server: createServer(),
    port: p,
    url: `http://127.0.0.1:${p}/events`,
    requests: [],
    maxConcurrent: 0,
    closedSockets: 0,
    listen: async () => {
      // The port was reserved by freePort() and released; bounded retry in case something grabbed it meanwhile.
      for (let attempt = 1; ; attempt++) {
        try {
          await new Promise<void>((res, rej) => {
            r.server.once("error", rej);
            r.server.listen(p, "127.0.0.1", () => {
              r.server.off("error", rej);
              res();
            });
          });
          return;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt >= 5) throw e;
          await new Promise((res) => setTimeout(res, 100));
        }
      }
    },
  };
  r.server.on("request", (req, res) => {
    inflight++;
    r.maxConcurrent = Math.max(r.maxConcurrent, inflight);
    let done = false;
    const end = (): void => {
      if (!done) {
        done = true;
        inflight--;
      }
    };
    res.on("close", end);
    req.on("close", () => {
      if (!res.writableEnded) r.closedSockets++;
    });
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { events: LifecycleEvent[] };
      r.requests.push({ headers: req.headers, events: body.events });
      const n = r.requests.length;
      if (handler === null) {
        res.writeHead(200).end();
      } else {
        handler(req, res, n);
      }
    });
  });
  cleanups.push(
    () =>
      new Promise<void>((res) => {
        if (!r.server.listening) return res();
        r.server.closeAllConnections();
        r.server.close(() => res());
      }),
  );
  return r;
}

const seqs = (r: Receiver): number[] => r.requests.flatMap((q) => q.events.map((e) => e.seq));

function makeSender(url: string, over: Partial<EventSenderOptions> = {}, cfg: { timeoutMs?: number; bufferSize?: number } = {}) {
  const lines: string[] = [];
  const logger = createLogger((l) => lines.push(l));
  const sender = new EventSender(
    { url, timeoutMs: cfg.timeoutMs ?? 2000, bufferSize: cfg.bufferSize ?? 10000 },
    { nodeId: "node-1", bootId: "boot-1", secret: () => SECRET, logger, initialBackoffMs: 20, maxBackoffMs: 80, ...over },
  );
  return { sender, lines };
}

const snap = (n: number, streamId: string | null = `stream-${n}`): Snapshot => ({
  connectionId: `conn-${n}`,
  streamId,
  state: "ready",
  stalled: false,
  startedAt: 1,
  lastMediaAt: null,
});

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const warnings = (lines: string[], msg: string): Array<Record<string, unknown>> =>
  lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((o) => o.level === "warn" && o.msg === msg);

describe("events: order, seq, wire format", () => {
  it("delivers N>100 events in order, batches <= 100, one in flight, bearer + content-type, exact fields", async () => {
    const r = await receiver((_q, res) => setTimeout(() => res.writeHead(204).end(), 5));
    await r.listen();
    const { sender } = makeSender(r.url);
    sender.nodeUp({ media: "https://m.example", control: "http://c.example", metadata: "http://c.example/v1/metadata/subscribe" });
    const total = 345;
    for (let i = 1; i < total; i++) {
      const k = i % 4;
      if (k === 0) sender.ready(snap(i));
      else if (k === 1) sender.stalled(snap(i));
      else if (k === 2) sender.recovered(snap(i));
      else sender.closed(snap(i, i % 8 === 3 ? null : `stream-${i}`), "unpublished");
    }
    sender.start();
    await until(() => seqs(r).length >= total);
    await sender.flush(1000);

    expect(seqs(r)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    expect(Math.max(...r.requests.map((q) => q.events.length))).toBe(100);
    expect(r.requests.every((q) => q.events.length <= 100)).toBe(true);
    expect(r.maxConcurrent).toBe(1);
    for (const q of r.requests) {
      expect(q.headers.authorization).toBe(`Bearer ${SECRET}`);
      expect(q.headers["content-type"]).toBe("application/json");
    }
    const all = r.requests.flatMap((q) => q.events);
    const common = ["bootId", "nodeId", "seq", "ts", "type"];
    for (const e of all) {
      expect(e.nodeId).toBe("node-1");
      expect(e.bootId).toBe("boot-1");
      expect(Number.isInteger(e.ts)).toBe(true);
      const keys = Object.keys(e).sort();
      if (e.type === "node_up") {
        expect(keys).toEqual([...common, "endpoints"].sort());
        expect(e.endpoints).toEqual({ media: "https://m.example", control: "http://c.example", metadata: "http://c.example/v1/metadata/subscribe" });
      } else if (e.type === "closed") {
        expect(keys).toEqual([...common, "connectionId", "reason", "streamId"].sort());
        expect(e.reason).toBe("unpublished");
        expect(e.streamId === null || typeof e.streamId === "string").toBe(true);
      } else {
        expect(keys).toEqual([...common, "connectionId", "streamId"].sort());
        expect(typeof e.streamId).toBe("string");
      }
    }
    expect(all.some((e) => e.type === "closed" && e.streamId === null)).toBe(true);
    expect(new Set(all.map((e) => e.type))).toEqual(new Set(["node_up", "ready", "stalled", "recovered", "closed"]));
  });

  it("sends nothing before start(); node_up is seq 1 afterwards", async () => {
    const r = await receiver();
    await r.listen();
    const { sender } = makeSender(r.url);
    sender.nodeUp({ media: "m", control: "c", metadata: "x" });
    sender.ready(snap(1));
    sender.closed(snap(1), "disconnected");
    await new Promise((res) => setTimeout(res, 300));
    expect(r.requests.length).toBe(0);
    sender.start();
    await until(() => seqs(r).length >= 3);
    expect(seqs(r)).toEqual([1, 2, 3]);
    expect(r.requests[0]?.events[0]?.type).toBe("node_up");
    await sender.flush(500);
  });
});

describe("events: retry", () => {
  it("retries the same batch after 500 responses", async () => {
    const r = await receiver((_q, res, n) => res.writeHead(n <= 2 ? 500 : 200).end());
    await r.listen();
    const { sender } = makeSender(r.url);
    sender.nodeUp({ media: "m", control: "c", metadata: "x" });
    sender.ready(snap(1));
    sender.start();
    await until(() => r.requests.length >= 3);
    expect(r.requests.map((q) => q.events.map((e) => e.seq))).toEqual([[1, 2], [1, 2], [1, 2]]);
    expect(r.requests[0]?.events).toEqual(r.requests[2]?.events);
    // an event emitted during the retry loop is a later batch, never merged into the failed one
    sender.stalled(snap(1));
    await until(() => seqs(r).length >= 7);
    expect(r.requests[3]?.events.map((e) => e.seq)).toEqual([3]);
    await sender.flush(500);
  });

  it("retries after connection refused and delivers once the receiver is up", async () => {
    const r = await receiver();
    const { sender, lines } = makeSender(r.url);
    sender.nodeUp({ media: "m", control: "c", metadata: "x" });
    sender.ready(snap(1));
    sender.start();
    await until(() => warnings(lines, "events_delivery_failed").length > 1);
    await r.listen();
    await until(() => seqs(r).length >= 2);
    expect(seqs(r)).toEqual([1, 2]);
    await sender.flush(500);
  });

  it("treats 3xx as failure, never follows the redirect, retries at the original URL", async () => {
    const target = await receiver();
    await target.listen();
    let ok = false;
    const r = await receiver((_q, res) => {
      if (ok) res.writeHead(200).end();
      else res.writeHead(302, { Location: target.url }).end();
    });
    await r.listen();
    const { sender } = makeSender(r.url);
    sender.nodeUp({ media: "m", control: "c", metadata: "x" });
    sender.start();
    await until(() => r.requests.length >= 3);
    ok = true;
    await until(() => r.requests.length >= 4);
    await sender.flush(500);
    expect(target.requests.length).toBe(0);
    expect(r.requests.every((q) => q.events.length === 1 && q.events[0]?.seq === 1)).toBe(true);
    expect(r.requests.length).toBe(4);
  });
});

describe("events: bounded buffer", () => {
  it("drops the oldest waiting events, leaves a seq gap, logs the count once per attempt (no per-event warn)", async () => {
    const r = await receiver();
    const { sender, lines } = makeSender(r.url, {}, { bufferSize: 5 });
    sender.start();
    sender.ready(snap(1)); // seq 1 becomes the in-flight batch (receiver down)
    await until(() => warnings(lines, "events_delivery_failed").length >= 1);
    for (let i = 2; i <= 20; i++) sender.ready(snap(i));
    const failedBefore = warnings(lines, "events_delivery_failed").length;
    await until(() => warnings(lines, "events_delivery_failed").length >= failedBefore + 2); // several failed attempts
    await r.listen();
    await until(() => seqs(r).length >= 6);
    await sender.flush(1000);
    expect(r.requests[0]?.events.map((e) => e.seq)).toEqual([1]);
    expect(seqs(r)).toEqual([1, 16, 17, 18, 19, 20]);
    const drops = warnings(lines, "events_dropped");
    // 14 events were dropped (seq 2..15) in one synchronous burst; the report is per attempt, so exactly one line
    expect(drops.length).toBe(1);
    expect(drops.reduce((a, o) => a + (o.dropped as number), 0)).toBe(14);
    expect(drops.every((o) => (o.dropped as number) > 0)).toBe(true);
  });

  it("events queued before start() are bounded too", async () => {
    const r = await receiver();
    await r.listen();
    const { sender, lines } = makeSender(r.url, {}, { bufferSize: 5 });
    for (let i = 1; i <= 20; i++) sender.ready(snap(i));
    sender.start();
    await until(() => seqs(r).length >= 5);
    await sender.flush(500);
    expect(seqs(r)).toEqual([16, 17, 18, 19, 20]);
    const drops = warnings(lines, "events_dropped");
    expect(drops.length).toBe(1);
    expect(drops[0]?.dropped).toBe(15);
  });
});

describe("events: flush", () => {
  it("is bounded with a receiver that never answers, aborts the request, and the sender stays stopped", async () => {
    const r = await receiver(() => undefined); // hang
    await r.listen();
    const { sender } = makeSender(r.url, {}, { timeoutMs: 30000 });
    sender.nodeUp({ media: "m", control: "c", metadata: "x" });
    sender.start();
    await until(() => r.requests.length >= 1);
    const t0 = Date.now();
    await sender.flush(1000);
    const dt = Date.now() - t0;
    expect(dt).toBeGreaterThanOrEqual(900);
    expect(dt).toBeLessThan(2000);
    await until(() => r.closedSockets >= 1, 1000);
    const n = r.requests.length;
    sender.ready(snap(1));
    await new Promise((res) => setTimeout(res, 300));
    expect(r.requests.length).toBe(n);
  });

  it("is bounded with the receiver down", async () => {
    const r = await receiver();
    // "Down" = the port is bound (so it cannot be taken by someone else meanwhile) but every connection is dropped before
    // any HTTP request is read; "up" later = the same server starts serving, without re-binding a released port.
    let down = true;
    r.server.on("connection", (socket) => {
      if (down) socket.destroy();
    });
    await r.listen();
    const { sender, lines } = makeSender(r.url, { initialBackoffMs: 500, maxBackoffMs: 10000 });
    sender.nodeUp({ media: "m", control: "c", metadata: "x" });
    sender.start();
    await until(() => warnings(lines, "events_delivery_failed").length >= 1);
    expect(r.requests.length).toBe(0);
    const t0 = Date.now();
    await sender.flush(1000);
    expect(Date.now() - t0).toBeLessThan(2000);
    down = false; // the receiver comes up after the flush
    sender.ready(snap(1));
    await new Promise((res) => setTimeout(res, 300));
    expect(r.requests.length).toBe(0);
  });

  it("wakes a sleeping backoff and delivers well before it would have elapsed", async () => {
    const r = await receiver((_q, res, n) => res.writeHead(n === 1 ? 500 : 200).end());
    await r.listen();
    const { sender } = makeSender(r.url, { initialBackoffMs: 5000, maxBackoffMs: 5000 });
    sender.nodeUp({ media: "m", control: "c", metadata: "x" });
    sender.ready(snap(1));
    sender.start();
    await until(() => r.requests.length >= 1);
    await new Promise((res) => setTimeout(res, 100)); // now sleeping a 5 s backoff
    sender.stalled(snap(1)); // new events do not cut the backoff short
    await new Promise((res) => setTimeout(res, 100));
    expect(r.requests.length).toBe(1);
    const t0 = Date.now();
    await sender.flush(3000);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(seqs(r).slice(-3)).toEqual([1, 2, 3]);
  });

  it("resolves at once when never started or nothing is pending", async () => {
    const r = await receiver();
    await r.listen();
    const a = makeSender(r.url).sender;
    a.nodeUp({ media: "m", control: "c", metadata: "x" });
    await a.flush(1000);
    const b = makeSender(r.url).sender;
    b.start();
    const t0 = Date.now();
    await b.flush(1000);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(r.requests.length).toBe(0);
  });
});

describe("events: metric callbacks (P5)", () => {
  it("onDropped gets the count of events dropped by an overflow; onDeliveryFailed fires once per failed attempt; a throwing callback does not break the sender", async () => {
    const r = await receiver();
    let dropped = 0;
    let failed = 0;
    const { sender, lines } = makeSender(
      r.url,
      {
        onDropped: (n) => {
          dropped += n;
          throw new Error("boom");
        },
        onDeliveryFailed: () => void failed++,
      },
      { bufferSize: 5 },
    );
    sender.start();
    sender.ready(snap(1)); // in flight, receiver down
    await until(() => failed >= 1);
    for (let i = 2; i <= 20; i++) sender.ready(snap(i));
    expect(dropped).toBe(14);
    const failedBefore = failed;
    expect(failedBefore).toBeGreaterThanOrEqual(1);
    expect(warnings(lines, "events_delivery_failed").length).toBeGreaterThanOrEqual(failedBefore);
    await r.listen();
    await until(() => seqs(r).length >= 6);
    const failedAfter = failed;
    await sender.flush(1000);
    expect(failed).toBe(failedAfter); // successful deliveries are not failures
    expect(seqs(r)).toEqual([1, 16, 17, 18, 19, 20]);
  });
});

describe("events: secrets", () => {
  it("never logs the secret, even through failures, drops and flush", async () => {
    const r = await receiver((_q, res, n) => res.writeHead(n < 3 ? 500 : 200).end());
    const { sender, lines } = makeSender(r.url, {}, { bufferSize: 2 });
    sender.start();
    for (let i = 1; i <= 8; i++) sender.ready(snap(i));
    await new Promise((res) => setTimeout(res, 100));
    await r.listen();
    await sender.flush(1000);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("")).not.toContain(SECRET);
  });
});
