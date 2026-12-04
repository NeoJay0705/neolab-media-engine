import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { startHookServer } from "../examples/hook-server/server.mjs";
import { attr, ffprobe, writeBuf } from "./helpers/e2e.js";
import { HOOK_SECRET, killChildren, spawnFfmpeg, waitFor } from "./helpers/harness.js";
import { engineCmd } from "./helpers/engine-cmd.js";

/**
 * Process-level tests of the example backend against real `dist/main.js` processes
 * (design §10: V2 process part, V4).
 */

const CONTROL_SECRET = "CONTROLSECRET-p2-backend-5b2d";
const dir = mkdtempSync(join(tmpdir(), "p2-backend-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Ev {
  type: string;
  nodeId: string;
  bootId: string;
  seq: number;
  connectionId?: string;
  streamId?: string | null;
  reason?: string;
  [k: string]: unknown;
}

interface Node {
  nodeId: string;
  proc: ChildProcess;
  rtmp: number;
  media: number;
  control: number;
  mediaBase: string;
  out(): Array<Record<string, unknown>>;
  all(): string;
  list(): Promise<{ bootId: string; connections: Array<{ connectionId: string; streamId: string | null; state: string }> }>;
}

const nodes = new Set<ChildProcess>();
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await killChildren();
  for (const p of nodes) p.kill("SIGKILL");
  nodes.clear();
  for (const f of closers.splice(0)) await f();
});

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

interface NodeOptions {
  nodeId: string;
  hookUrl: string;
  eventsUrl: string;
  events?: Record<string, number>;
  rtmp?: Record<string, number>;
}

/**
 * Starts dist/main.js with the advertised control URL pointing at its real control listener. The control port is
 * reserved with freePort() and bound later by the child, so a start that fails with EADDRINUSE is retried (bounded).
 */
async function startNode(o: NodeOptions): Promise<Node> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await startNodeOnce(o);
    } catch (e) {
      if (!(e as Error).message.includes("EADDRINUSE") || attempt >= 3) throw e;
    }
  }
}

async function startNodeOnce(o: NodeOptions): Promise<Node> {
  const controlPort = await freePort();
  const cfgPath = join(dir, `cfg-${o.nodeId}-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(
    cfgPath,
    JSON.stringify({
      nodeId: o.nodeId,
      rtmp: { host: "127.0.0.1", port: 0, ...o.rtmp },
      http: { host: "127.0.0.1", port: 0 },
      hook: { url: o.hookUrl, secret: HOOK_SECRET, timeoutMs: 3000 },
      control: { host: "127.0.0.1", port: controlPort, secret: CONTROL_SECRET },
      metadata: { secret: "METADATASECRET-backend" },
      events: { url: o.eventsUrl, ...o.events },
      advertise: { mediaUrl: "http://media.test:8080", controlUrl: `http://127.0.0.1:${controlPort}` },
      shutdown: { flushTimeoutMs: 1000 },
      metrics: { host: "127.0.0.1", port: 0 },
    }),
  );
  const proc = spawn(...engineCmd("--config", cfgPath), { stdio: ["ignore", "pipe", "pipe"] });
  nodes.add(proc);
  let out = "";
  let err = "";
  proc.stdout!.on("data", (d: Buffer) => (out += d.toString()));
  proc.stderr!.on("data", (d: Buffer) => (err += d.toString()));
  const node: Node = {
    nodeId: o.nodeId,
    proc,
    rtmp: 0,
    media: 0,
    control: controlPort,
    mediaBase: "",
    out: () => out.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Record<string, unknown>),
    all: () => out + err,
    async list() {
      const r = await fetch(`http://127.0.0.1:${controlPort}/v1/connections`, { headers: { Authorization: `Bearer ${CONTROL_SECRET}` } });
      expect(r.status).toBe(200);
      return (await r.json()) as Awaited<ReturnType<Node["list"]>>;
    },
  };
  const find = (msg: string): Promise<Record<string, unknown>> =>
    waitFor(
      () => {
        const l = node.out().find((x) => x.msg === msg);
        if (l === undefined && proc.exitCode !== null) throw new Error(`node ${o.nodeId} exited ${proc.exitCode} before "${msg}": ${node.all()}`);
        return l;
      },
      10000,
      msg,
    );
  node.media = (await find("http listening")).port as number;
  node.rtmp = (await find("rtmp listening")).port as number;
  node.mediaBase = `http://127.0.0.1:${node.media}`;
  return node;
}

/** Events the backend received (from onRequest), de-duplicated by (nodeId, bootId, seq). */
function eventLog(): { onRequest: (i: { body: unknown }) => void; events(): Ev[] } {
  const seen = new Map<string, Ev>();
  return {
    onRequest: ({ body }) => {
      const evs = (body as { events?: Ev[] }).events;
      if (!Array.isArray(evs)) return;
      for (const e of evs) seen.set(`${e.nodeId}/${e.bootId}/${e.seq}`, e);
    },
    events: () => [...seen.values()],
  };
}

describe("V2 process part: gap detection and reconciliation", () => {
  it("V2: events dropped by the engine's buffer overflow cause a seq gap; the backend reconciles and its table equals GET /v1/connections", async () => {
    const keys = { "KEY-A": "stream-A", "KEY-B": "stream-B", "KEY-C": "stream-C", "KEY-D": "stream-D" };
    const log = eventLog();
    const backend = await startHookServer({ secret: HOOK_SECRET, keys, controlSecret: CONTROL_SECRET, port: 0, host: "127.0.0.1", onRequest: log.onRequest });
    closers.push(() => backend.close());

    // Pass-through proxy between the engine and the backend's /events; it answers 500 while `mode` is "fail".
    let mode: "ok" | "fail" = "ok";
    const failed: Ev[] = [];
    const forwarded: Ev[] = [];
    const proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (d: Buffer) => chunks.push(d));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const events = (JSON.parse(body.toString("utf8")) as { events: Ev[] }).events;
        if (mode === "fail") {
          failed.push(...events);
          res.writeHead(500).end();
          return;
        }
        fetch(`http://127.0.0.1:${backend.port}/events`, { method: "POST", headers: { Authorization: String(req.headers.authorization), "Content-Type": "application/json" }, body })
          .then(async (r) => {
            await r.arrayBuffer();
            if (r.status >= 200 && r.status < 300) forwarded.push(...events);
            res.writeHead(r.status).end();
          })
          .catch(() => res.writeHead(502).end());
      });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    closers.push(
      () =>
        new Promise<void>((r) => {
          proxy.close(() => r());
          proxy.closeAllConnections();
        }),
    );
    const proxyPort = (proxy.address() as net.AddressInfo).port;

    const node = await startNode({ nodeId: "node-v2", hookUrl: `http://127.0.0.1:${backend.port}/hook`, eventsUrl: `http://127.0.0.1:${proxyPort}/events`, events: { bufferSize: 2 }, rtmp: { stallTimeoutMs: 30000, noMediaTimeoutMs: 60000 } });
    const streamsReady = async (ids: string[]): Promise<Awaited<ReturnType<Node["list"]>>> => {
      const start = Date.now();
      for (;;) {
        const l = await node.list();
        if (ids.every((id) => l.connections.some((c) => c.streamId === id && c.state === "ready"))) return l;
        if (Date.now() - start > 20000) throw new Error(`streams not ready: ${ids.join(",")}`);
        await sleep(100);
      }
    };

    // 1. Delivery works: A is published, ready, and known to the backend.
    const ffA = spawnFfmpeg(node.rtmp, "KEY-A");
    const listA = await streamsReady(["stream-A"]);
    const connA = listA.connections.find((c) => c.streamId === "stream-A")!.connectionId;
    await waitFor(() => backend.table().some((e) => e.connectionId === connA), 10000, "A in backend table");
    expect(backend.reconciliations()).toBe(0);

    // 2. Delivery fails. B's `ready` becomes the in-flight batch (it is retried unchanged, never dropped).
    mode = "fail";
    const ffB = spawnFfmpeg(node.rtmp, "KEY-B");
    const readyB = await waitFor(() => failed.find((e) => e.type === "ready" && e.streamId === "stream-B"), 15000, "failed delivery of B ready");

    // 3. A stops: its `closed` waits in the buffer (size 2) behind the in-flight batch.
    ffA.proc.kill("SIGINT");
    for (const start = Date.now(); ; ) {
      if (!(await node.list()).connections.some((c) => c.connectionId === connA)) break;
      if (Date.now() - start > 15000) throw new Error("A not closed in the engine");
      await sleep(100);
    }

    // 4. C and D become ready: their two `ready` events overflow the buffer and evict A's `closed` (the oldest).
    const ffC = spawnFfmpeg(node.rtmp, "KEY-C");
    const ffD = spawnFfmpeg(node.rtmp, "KEY-D");
    const listing = await streamsReady(["stream-B", "stream-C", "stream-D"]);
    expect(listing.connections.map((c) => c.streamId).sort()).toEqual(["stream-B", "stream-C", "stream-D"]);
    const dropWarn = await waitFor(() => node.out().find((l) => l.msg === "events_dropped"), 20000, "engine events_dropped warning");
    expect((dropWarn.dropped as number) >= 1).toBe(true);
    // Still nothing delivered after A's `ready`; the backend still believes A is active.
    expect(backend.table().some((e) => e.connectionId === connA)).toBe(true);
    expect(backend.reconciliations()).toBe(0);

    // 5. Delivery recovers.
    mode = "ok";
    await waitFor(() => (backend.reconciliations() >= 1 ? true : undefined), 30000, "backend reconciliation");
    await waitFor(() => (backend.table().length === 3 ? true : undefined), 10000, "reconciled table");

    // The proxy records a batch only after the backend answered: wait for the last emitted seq (B ready=3, A closed=4, C=5, D=6).
    await waitFor(() => (forwarded.some((e) => e.seq === 6) ? true : undefined), 10000, "batch with seq 6 acknowledged");
    // A's `closed` never reached the backend; the delivered seqs have a gap exactly where it was.
    const seqs = forwarded.map((e) => e.seq);
    expect(forwarded.some((e) => e.type === "closed" && e.connectionId === connA)).toBe(false);
    expect(log.events().some((e) => e.type === "closed" && e.connectionId === connA)).toBe(false);
    const closedSeqA = readyB.seq + 1; // A's closed was emitted right after B's ready
    expect(seqs).not.toContain(closedSeqA);
    expect(seqs.some((s, i) => i > 0 && s > seqs[i - 1]! + 1)).toBe(true);

    // Table (for this node) == engine's GET /v1/connections, by connectionId and streamId; A is absent.
    const finalList = await node.list();
    const engineSet = finalList.connections.map((c) => `${c.connectionId}:${c.streamId}`).sort();
    const tableSet = backend.table().filter((e) => e.nodeId === "node-v2").map((e) => `${e.connectionId}:${e.streamId}`).sort();
    expect(tableSet).toEqual(engineSet);
    expect(engineSet).toHaveLength(3);
    expect(backend.table().some((e) => e.connectionId === connA)).toBe(false);
    expect(finalList.connections.some((c) => c.connectionId === connA)).toBe(false);
    for (const ff of [ffB, ffC, ffD]) ff.proc.kill("SIGKILL");
    expect(node.all()).not.toContain(CONTROL_SECRET);
    expect(node.all()).not.toContain(HOOK_SECRET);
  }, 120000);
});

const lastPart = (text: string): [number, number] => {
  const all = [...text.matchAll(/part-(\d+)\.(\d+)\.m4s/g)];
  const m = all[all.length - 1];
  return m ? [Number(m[1]), Number(m[2])] : [-1, -1];
};
const after = (a: [number, number], b: [number, number]): boolean => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

describe("V4 cross-node takeover", () => {
  it("V4: duplicate publish on node B is denied while A is live; after A's encoder is SIGSTOPped past staleMs the publish on B takes over", async () => {
    const STALE_MS = 1500;
    const KEY = "KEY-takeover";
    const log = eventLog();
    const backend = await startHookServer({
      secret: HOOK_SECRET,
      keys: { [KEY]: "stream-K" },
      controlSecret: CONTROL_SECRET,
      takeover: { staleMs: STALE_MS },
      port: 0,
      host: "127.0.0.1",
      onRequest: log.onRequest,
    });
    closers.push(() => backend.close());
    const common = { hookUrl: `http://127.0.0.1:${backend.port}/hook`, eventsUrl: `http://127.0.0.1:${backend.port}/events`, rtmp: { idleTimeoutMs: 30000, startupTimeoutMs: 20000, noMediaTimeoutMs: 20000 } };
    const a = await startNode({ nodeId: "node-a", ...common });
    const b = await startNode({ nodeId: "node-b", ...common });
    const evs = (nodeId: string, type: string): Ev[] => log.events().filter((e) => e.nodeId === nodeId && e.type === type);

    // (a) FFmpeg 1 publishes K to node A -> ready.
    const ff1 = spawnFfmpeg(a.rtmp, KEY);
    const readyA = await waitFor(() => evs("node-a", "ready")[0], 20000, "node A ready");
    const connA = readyA.connectionId!;
    expect(readyA.streamId).toBe("stream-K");
    expect(backend.table().map((e) => [e.nodeId, e.connectionId])).toEqual([["node-a", connA]]);

    // (b) FFmpeg 2 publishes K to node B -> denied; node B sends exactly one closed/rejected/streamId null.
    const ff2 = spawnFfmpeg(b.rtmp, KEY);
    const rej = await waitFor(() => evs("node-b", "closed")[0], 20000, "node B closed (rejected)");
    expect(rej).toMatchObject({ reason: "rejected", streamId: null });
    await ff2.exit;
    await sleep(1000);
    expect(evs("node-b", "closed")).toHaveLength(1);
    expect(evs("node-b", "ready")).toHaveLength(0);
    expect(evs("node-a", "closed")).toHaveLength(0);
    expect(backend.table().map((e) => e.connectionId)).toEqual([connA]);

    // (c) FFmpeg 1 is stopped for longer than staleMs; FFmpeg 3 publishes K to node B -> A is terminated, B accepts.
    ff1.proc.kill("SIGSTOP");
    await sleep(STALE_MS + 1000);
    const ff3 = spawnFfmpeg(b.rtmp, KEY);
    const closedA = await waitFor(() => evs("node-a", "closed").find((e) => e.connectionId === connA), 20000, "node A closed (terminated)");
    expect(closedA.reason).toBe("terminated");
    const readyB = await waitFor(() => evs("node-b", "ready")[0], 20000, "node B ready");
    expect(readyB.streamId).toBe("stream-K");
    const connB = readyB.connectionId!;
    expect(connB).not.toBe(connA);
    expect(evs("node-b", "closed")).toHaveLength(1); // still only the rejected one
    ff1.proc.kill("SIGKILL");
    await waitFor(() => (backend.table().length === 1 ? true : undefined), 5000, "table has one entry");
    expect(backend.table()).toMatchObject([{ nodeId: "node-b", connectionId: connB, streamId: "stream-K" }]);

    // (d) Node A's old playlist ends with ENDLIST and no longer changes; node B's output plays.
    const fetchA = async (): Promise<{ status: number; body: Buffer }> => {
      const r = await fetch(`${a.mediaBase}/live/${connA}/llhls.m3u8`);
      return { status: r.status, body: Buffer.from(await r.arrayBuffer()) };
    };
    const p1 = await fetchA();
    expect(p1.status).toBe(200);
    expect(p1.body.toString("utf8")).toContain("#EXT-X-ENDLIST");
    await sleep(2200);
    const p2 = await fetchA();
    expect(p2.status).toBe(200);
    expect(p2.body.equals(p1.body)).toBe(true);

    const getB = async (path: string): Promise<{ status: number; body: Buffer }> => {
      const r = await fetch(`${b.mediaBase}/live/${connB}/${path}`);
      return { status: r.status, body: Buffer.from(await r.arrayBuffer()) };
    };
    const first = await (async (): Promise<string> => {
      for (const start = Date.now(); ; ) {
        const r = await getB("llhls.m3u8");
        const t = r.body.toString("utf8");
        if (r.status === 200 && t.includes("#EXT-X-PART:")) return t;
        if (Date.now() - start > 20000) throw new Error("node B playlist has no parts");
        await sleep(100);
      }
    })();
    let latest = first;
    for (const start = Date.now(); !after(lastPart(latest), lastPart(first)); ) {
      if (Date.now() - start > 15000) throw new Error("node B playlist does not advance");
      await sleep(200);
      latest = (await getB("llhls.m3u8")).body.toString("utf8");
    }
    expect(latest).not.toContain("#EXT-X-ENDLIST");
    const init = await getB(attr(latest, /#EXT-X-MAP:URI="([^"]+)"/));
    const part = await getB(attr(latest, /#EXT-X-PART:[^\n]*URI="([^"]+)"/));
    expect(init.status).toBe(200);
    expect(part.status).toBe(200);
    const file = join(dir, "node-b-part.mp4");
    writeBuf(file, init.body, part.body);
    const probe = ffprobe(file);
    expect(probe.streams.find((s) => s.codec_type === "video")!.codec_tag_string).toBe("avc1");
    expect(probe.streams.find((s) => s.codec_type === "audio")!.codec_tag_string).toBe("mp4a");

    ff3.proc.kill("SIGKILL");
    for (const n of [a, b]) expect(n.all()).not.toContain(CONTROL_SECRET);
  }, 120000);
});
