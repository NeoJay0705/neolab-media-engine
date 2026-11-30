import type http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createEngineMetrics } from "../src/metrics/engine.js";
import { render } from "../examples/playlist-builder/state.mjs";
import { renderPlaylist } from "../src/hls/playlist.js";
import type { PipelineOutput } from "../src/media/pipeline.js";
import { Producer } from "./helpers/hls.js";
import { parseProm } from "./helpers/prom.js";
import { sleep, startHubServer, Subscriber, until, type HubFixture } from "./helpers/metadata.js";

/*
 * V5: slow consumers over real TCP. Connection ids are long (1500 chars) so that every message is ~1.7 KB and the
 * kernel socket buffers (several MiB on loopback) fill after a few thousand messages.
 */

const THRESHOLD = 65536;
const NO_PROGRESS_MS = 1500;
/**
 * The slow reader trickles 3 KiB every ~10 ms (~300 KB/s) while the feeder produces more than that, so it keeps being backlogged.
 * The loopback kernel buffers autotune to MiBs and open up in large steps, so a trickle alone can stay without any visible
 * progress for seconds; whenever the reader itself observed no progress for KICK_MS (< noProgressTimeoutMs) it reads one
 * full burst, i.e. it makes progress at least about every KICK_MS.
 */
const SLOW_READ_BYTES = 3072;
const SLOW_FEED_STEPS = 300;
const KICK_MS = 700;
const LONG = "x".repeat(1484); // v2 adds `"rendition":"0",` (16 bytes) to every message: 1484 keeps them at the v1 size (the kernel-buffer timing of this test is sensitive to it)
const LIVE = `live-${LONG}`;

let fx: HubFixture | undefined;
const subs: Subscriber[] = [];
afterEach(async () => {
  for (const s of subs.splice(0)) s.destroy();
  await fx?.stop();
  fx = undefined;
});

/** Produces parts, hints and segments like the cutter: 4 parts of 0.5 s per 2 s segment. */
class Feeder {
  readonly p: Producer;
  private msn = 0;
  private idx = 0;
  ops = 0;
  constructor(out: PipelineOutput) {
    this.p = new Producer(out);
    this.p.init(0);
    this.p.segmentStart(0);
    this.p.hint(0, 0);
  }
  /** One part (+ hint, or segment end/start). */
  step(): void {
    this.p.part(this.msn, this.idx);
    this.ops++;
    if (this.idx < 3) {
      this.idx++;
      this.p.hint(this.msn, this.idx);
    } else {
      this.p.segmentEnd(this.msn, 2);
      this.msn++;
      this.idx = 0;
      this.p.segmentStart(this.msn);
      this.p.hint(this.msn, 0);
    }
  }
  steps(n: number): void {
    for (let i = 0; i < n; i++) this.step();
  }
}

const sum = (f: HubFixture, i = 0) => f.hub.stats()[i]!;

/** Feeds until the (single) subscription entered coalescing; returns the number of steps. */
async function feedUntilCoalescing(f: HubFixture, feeder: Feeder, maxSteps = 200000): Promise<void> {
  while (!sum(f).coalescing) {
    if (feeder.ops > maxSteps) throw new Error(`no backpressure after ${feeder.ops} steps`);
    feeder.steps(10);
    await new Promise((r) => setImmediate(r));
  }
}

/**
 * Keeps feeding until every subscription is coalescing and neither its buffered length nor the bytes handed to the socket
 * changed for `stableMs`: the kernel buffers (which autotune) have stopped absorbing data, so the client is truly stuck.
 */
async function plateau(f: HubFixture, feeder: Feeder, stableMs = 400): Promise<void> {
  const key = (): string => f.hub.stats().map((s) => `${s.coalescing}:${s.writableLength}`).join("|") + "/" + f.serverRes.map((r) => r.socket?.bytesWritten).join(",");
  const deadline = Date.now() + 20000;
  let last = "";
  let since = Date.now();
  while (Date.now() - since < stableMs) {
    if (Date.now() > deadline) throw new Error("no plateau");
    feeder.steps(20);
    await sleep(20);
    const k = key();
    if (k !== last || !f.hub.stats().every((s) => s.coalescing)) {
      last = k;
      since = Date.now();
    }
  }
}

/**
 * One tick of a slow reader (~300 ms). Without `perRead`: a few reads over ~50 ms (a few hundred KB), then nothing.
 * With `perRead`: a steady trickle of at most `perRead` bytes every ~10 ms. `probe` is called every ~10 ms.
 */
async function slowTick(sub: Subscriber, probe?: () => void, perRead?: number): Promise<number> {
  let n = 0;
  if (perRead !== undefined) {
    for (let i = 0; i < 30; i++) {
      n += sub.readSome(perRead);
      await sleep(10);
      probe?.();
    }
    return n;
  }
  for (let i = 0; i < 5; i++) {
    n += sub.readSome();
    await sleep(10);
    probe?.();
  }
  for (let i = 0; i < 25; i++) {
    await sleep(10);
    probe?.();
  }
  return n;
}

const engine = (f: HubFixture, cid: string): string => renderPlaylist(f.store.get(cid)!.primary.view());

describe("V5: slow consumers (real TCP)", () => {
  it("a non-reading client: queue stops growing; after reading resumes: stream for dirty, closed for ended/removed, equal playlist", async () => {
    fx = await startHubServer({ n: 20, t: 5, backlogThresholdBytes: THRESHOLD, hls: { maxSegmentDurationSec: 4, retentionMs: 200 } });
    const f = fx;
    const feeder = new Feeder(f.store.output(LIVE, "live-stream"));
    const outE = f.store.output("ended-1", "live-stream");
    const outR = f.store.output("removed-1", "live-stream");
    for (const out of [outE, outR]) {
      const q = new Producer(out);
      q.init(0);
      q.segmentStart(0);
      q.part(0, 0);
    }
    const sub = await Subscriber.open(f.port, { streamIds: ["live-stream"] }, { mode: "paused" });
    subs.push(sub);
    await until(() => f.serverRes.length === 1 && sum(f).known === 3, 3000, "subscription known");
    const sres: http.ServerResponse = f.serverRes[0]!;

    // 1. fill the kernel buffers; observe the moment writableNeedDrain became true
    let needDrainBefore = false; // writableNeedDrain seen true in an iteration that did not enter coalescing
    let maxLen = 0;
    while (!sum(f).coalescing) {
      if (feeder.ops > 200000) throw new Error("no backpressure");
      feeder.steps(10);
      maxLen = Math.max(maxLen, sres.writableLength);
      if (!sum(f).coalescing && sres.writableNeedDrain) needDrainBefore = true;
      await new Promise((r) => setImmediate(r));
    }
    const opsAtEntry = feeder.ops;
    await plateau(f, feeder);
    const atEntry = sum(f);
    const bytesAtEntry = sres.socket!.bytesWritten;
    // socket.bytesWritten counts the bytes handed to the socket including those still waiting in node's buffer
    const kernelAccepted = bytesAtEntry - atEntry.writableLength;
    expect(atEntry.writableNeedDrain).toBe(true);
    expect(atEntry.writableLength).toBeGreaterThan(THRESHOLD);
    // real backpressure: the kernel buffers (send + receive of the loopback connection) took MiBs before node's own buffer grew
    expect(kernelAccepted).toBeGreaterThan(512 * 1024);

    // 2. while coalescing: connections end / are removed, the stream continues, a new connection appears
    outE.end();
    const outR2 = outR;
    outR2.end();
    const fresh = new Feeder(f.store.output("fresh-1", "live-stream"));
    fresh.steps(6);
    const opsBefore = feeder.ops;
    const lenSamples: number[] = [];
    for (let i = 0; i < 300; i++) {
      feeder.steps(10);
      fresh.steps(1);
      lenSamples.push(sres.writableLength);
      if (i % 20 === 0) await new Promise((r) => setImmediate(r));
    }
    await sleep(350); // retention 200 ms: removed-1 and ended-1 are removed from the store
    const mid = sum(f);
    expect(f.store.get("removed-1")).toBeUndefined();
    expect(mid.coalescing).toBe(true);
    expect(mid.queued).toBe(0);
    expect(mid.dirty).toBe(2); // live and fresh; the entries of the removed connections were dropped
    expect(mid.pendingClosed).toBe(2); // ended-1, removed-1
    // the queue stopped growing: the user-space buffer did not move although 3000 more steps (~10 MB) were produced
    expect(Math.max(...lenSamples)).toBe(atEntry.writableLength);
    expect(new Set(lenSamples).size).toBe(1);
    expect(maxLen).toBeLessThan(THRESHOLD + 512 * 1024);
    expect(sres.socket!.bytesWritten).toBe(bytesAtEntry);
    expect(feeder.ops - opsBefore).toBe(3000);
    // eslint-disable-next-line no-console
    console.log(
      `V5 backpressure: coalescing entered after ${opsAtEntry} part steps, stable after ${opsBefore} with writableNeedDrain=${atEntry.writableNeedDrain}, writableLength=${atEntry.writableLength} ` +
        `(threshold ${THRESHOLD}), socket.bytesWritten=${bytesAtEntry} (kernel-accepted ~${kernelAccepted}), needDrain seen earlier=${needDrainBefore}; after ${feeder.ops - opsBefore} more steps writableLength stayed ${[...new Set(lenSamples)]}, queued=${mid.queued}, dirty=${mid.dirty}, pendingClosed=${mid.pendingClosed}`,
    );

    // 3. the client resumes reading
    sub.resume();
    await sub.waitFor(() => !sum(f).coalescing, 15000, "leave coalescing");
    const livePlaylist = (): string => render(sub.state.connections.get(LIVE).renditions.get("0"), "");
    await sub.waitFor(() => sub.state.connections.get(LIVE)?.lastVer === f.store.snapshot(LIVE)!.ver && sub.state.connections.get("fresh-1")?.lastVer === f.store.snapshot("fresh-1")!.ver, 15000, "converge");
    expect(sub.error).toBeUndefined();
    expect(livePlaylist()).toBe(engine(f, LIVE));
    expect(render(sub.state.connections.get("fresh-1").renditions.get("0"), "")).toBe(engine(f, "fresh-1"));
    // closed exactly once for each connection that closed during the pause, including the removed one
    expect(sub.of("ended-1").filter((m) => m.type === "closed")).toHaveLength(1);
    expect(sub.of("removed-1").filter((m) => m.type === "closed")).toHaveLength(1);
    expect(sub.state.connections.get("ended-1").ended).toBe(true);
    expect(sub.state.connections.get("removed-1").ended).toBe(true);
    // stream for the dirty connections after the pause (live: re-sent, fresh: first appearance)
    expect(sub.of(LIVE).filter((m) => m.type === "stream").length).toBeGreaterThanOrEqual(2);
    expect(sub.of("fresh-1")[0]!.type).toBe("stream");
    // the engine continues: incrementals apply again (ver contiguous, otherwise the reducer would have thrown)
    feeder.steps(12);
    await sub.waitFor(() => sub.state.connections.get(LIVE)?.lastVer === f.store.snapshot(LIVE)!.ver, 5000, "post-resume incrementals");
    expect(sub.error).toBeUndefined();
    expect(livePlaylist()).toBe(engine(f, LIVE));
    expect(sum(f).known).toBe(2); // removed-1 and ended-1 were deleted after their closed was sent
  }, 60000);

  it("a client that never reads is disconnected after noProgressTimeoutMs; a slow reader is not", async () => {
    fx = await startHubServer({ n: 20, t: 5, noProgressTimeoutMs: NO_PROGRESS_MS, backlogThresholdBytes: THRESHOLD, hls: { maxSegmentDurationSec: 4 } });
    const f = fx;
    const feeder = new Feeder(f.store.output(LIVE, "live-stream"));
    const stuck = await Subscriber.open(f.port, { streamIds: ["live-stream"] }, { mode: "paused" });
    const slow = await Subscriber.open(f.port, { streamIds: ["live-stream"] }, { mode: "manual" });
    subs.push(stuck, slow);
    await until(() => f.hub.stats().length === 2, 3000, "two subscriptions");
    const resOf = (i: number): http.ServerResponse => f.serverRes[i]!;

    // stats() lists the subscriptions in opening order: [stuck, slow]; once the stuck one is gone the slow one is the only entry
    const stuckStat = () => f.hub.stats()[0]!;
    const slowStat = () => {
      const all = f.hub.stats();
      if (all.length === 0) throw new Error("the slow subscription was disconnected");
      return all[all.length - 1]!;
    };

    // fill both until both coalesce; remember when the stuck subscription entered coalescing
    let stuckEnteredAt = 0;
    while (f.hub.stats().filter((s) => s.coalescing).length < 2) {
      if (feeder.ops > 300000) throw new Error("no backpressure");
      feeder.steps(10);
      if (!stuckEnteredAt && stuckStat().coalescing) stuckEnteredAt = Date.now();
      await new Promise((r) => setImmediate(r));
    }
    if (!stuckEnteredAt) stuckEnteredAt = Date.now();
    await plateau(f, feeder);

    // the slow subscription's own coalescing time, sampled every ~10 ms (an interval counts when it began and ended coalescing)
    let stuckDestroyedAt = 0;
    let last = Date.now();
    let lastCo = slowStat().coalescing;
    let run = 0; // current continuous coalescing stretch of the slow subscription
    let maxRun = 0;
    let coWithStuck = 0;
    let coAfterStuck = 0;
    let lastLen = slowStat().writableLength;
    let progressAt = Date.now(); // the last time the slow subscription's backlog shrank or ended (drain)
    let kicks = 0;
    const probe = (): void => {
      const now = Date.now();
      const dt = now - last;
      const st = slowStat();
      const co = st.coalescing;
      if (st.writableLength < lastLen || (lastCo && !co)) progressAt = now;
      lastLen = st.writableLength;
      if (lastCo && co) {
        run += dt;
        maxRun = Math.max(maxRun, run);
        if (stuckDestroyedAt) coAfterStuck += dt;
        else coWithStuck += dt;
      } else if (!co) run = 0;
      last = now;
      lastCo = co;
      if (!stuckDestroyedAt && resOf(0).destroyed) stuckDestroyedAt = now;
    };

    /** One ~300 ms tick of the slow reader (see SLOW_READ_BYTES / KICK_MS). */
    const tick = async (): Promise<number> => {
      let n = await slowTick(slow, probe, SLOW_READ_BYTES);
      if (Date.now() - progressAt > KICK_MS) {
        kicks++;
        n += await slowTick(slow, probe);
      }
      return n;
    };
    const t0 = Date.now();
    let slowBytes = 0;
    // the slow reader reads a bit every ~300 ms and the stream continues
    while (Date.now() - t0 < 6000) {
      feeder.steps(SLOW_FEED_STEPS);
      slowBytes += await tick();
      if (stuckDestroyedAt && Date.now() - stuckDestroyedAt > 700) break;
    }
    // the stuck one was cut off after about noProgressTimeoutMs of coalescing (checked every 1 s), the slow one is still connected
    const stuckAt = stuckDestroyedAt - stuckEnteredAt;
    expect(stuckDestroyedAt).toBeGreaterThan(0);
    expect(stuckAt).toBeGreaterThanOrEqual(1400); // 1500 ms without progress, minus the polling granularity of stuckEnteredAt
    expect(stuckDestroyedAt - t0).toBeLessThan(4000);
    expect(resOf(0).destroyed).toBe(true);
    expect(f.logs.some((l) => l.includes('"metadata subscription stalled"') && l.includes('"level":"warn"'))).toBe(true);
    expect(f.hub.subscriptionCount).toBe(1);
    expect(resOf(1).destroyed).toBe(false);
    expect(slow.closed).toBe(false);
    expect(slowBytes).toBeGreaterThan(0);
    expect(coWithStuck).toBeGreaterThan(0);
    // keep the slow reader going (at least 2.5 s, at most 10 s) until its own coalescing time clearly exceeds noProgressTimeoutMs
    const t1 = Date.now();
    while (Date.now() - t1 < 2500 || (coWithStuck + coAfterStuck <= 1.3 * NO_PROGRESS_MS && Date.now() - t1 < 10000)) {
      feeder.steps(SLOW_FEED_STEPS);
      slowBytes += await tick();
    }
    // the slow subscription itself was coalescing for longer than noProgressTimeoutMs in total (the stretches are separated
    // by its drain events, each of which is progress), including after the stuck one was gone, and was not disconnected
    const total = coWithStuck + coAfterStuck;
    expect(total).toBeGreaterThan(NO_PROGRESS_MS);
    expect(coAfterStuck).toBeGreaterThan(0);
    expect(f.hub.stats()).toHaveLength(1);
    expect(resOf(1).destroyed).toBe(false);
    expect(slow.closed).toBe(false);
    expect(f.hub.subscriptionCount).toBe(1);
    expect(slow.error).toBeUndefined();
    // eslint-disable-next-line no-console
    console.log(
      `V5 no-progress: stuck client cut off ${stuckAt} ms after it entered coalescing (timeout ${NO_PROGRESS_MS} ms); slow subscriber coalescing total ${total} ms ` +
        `(${coWithStuck} ms while the stuck one existed + ${coAfterStuck} ms after), longest continuous stretch ${maxRun} ms; timeout noProgressTimeoutMs ${NO_PROGRESS_MS}; read ${slowBytes} bytes (${kicks} full-burst reads); still connected (destroyed=${resOf(1).destroyed}, closed=${slow.closed})`,
    );
  }, 60000);

  it("close(timeoutMs) with a non-reading client resolves within timeoutMs + 1 s and destroys it", async () => {
    fx = await startHubServer({ n: 20, t: 5, backlogThresholdBytes: THRESHOLD, hls: { maxSegmentDurationSec: 4 } });
    const f = fx;
    const feeder = new Feeder(f.store.output(LIVE, "live-stream"));
    const stuck = await Subscriber.open(f.port, { streamIds: ["live-stream"] }, { mode: "paused" });
    subs.push(stuck);
    await until(() => f.hub.stats().length === 1);
    await feedUntilCoalescing(f, feeder);
    await plateau(f, feeder);
    const t0 = Date.now();
    await f.hub.close(1200);
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(1100);
    expect(took).toBeLessThan(1200 + 1000);
    expect(f.serverRes[0]!.destroyed).toBe(true);
    expect(f.serverRes[0]!.socket?.destroyed ?? true).toBe(true);
    stuck.resume(); // the cut-off response never ends cleanly: no chunked terminator
    await until(() => stuck.closed, 5000, "client sees the cut-off");
    expect(stuck.ended).toBe(false);
    expect(f.hub.subscriptionCount).toBe(0);
    expect(f.logs.some((l) => l.includes("metadata flush deadline reached"))).toBe(true);
  }, 30000);

  it("close() with a healthy client delivers the queued batch and ends the response cleanly", async () => {
    fx = await startHubServer({ n: 100, t: 60000 }); // T so long that only close() can write the batch
    const f = fx;
    const feeder = new Feeder(f.store.output("c1", "live-stream"));
    const sub = await Subscriber.open(f.port, { streamIds: ["live-stream"] });
    subs.push(sub);
    await sub.waitFor(() => sub.snapshotEnded());
    feeder.steps(3);
    const ver = f.store.snapshot("c1")!.ver;
    await sleep(30);
    expect(sub.state.connections.get("c1")?.lastVer).not.toBe(ver); // still queued
    await f.hub.close(2000);
    await sub.waitFor(() => sub.ended, 3000, "response end");
    expect(sub.closed || sub.ended).toBe(true);
    expect(sub.state.connections.get("c1")!.lastVer).toBe(ver);
    expect(sub.error).toBeUndefined();
    expect(render(sub.state.connections.get("c1").renditions.get("0"), "")).toBe(engine(f, "c1"));
    expect(f.hub.subscriptionCount).toBe(0);
  });

  it("close() while coalescing finishes dirty/pendingClosed on drain, then ends", async () => {
    fx = await startHubServer({ n: 20, t: 5, backlogThresholdBytes: THRESHOLD, hls: { maxSegmentDurationSec: 4 } });
    const f = fx;
    const feeder = new Feeder(f.store.output(LIVE, "live-stream"));
    const outE = f.store.output("ended-1", "live-stream");
    const q = new Producer(outE);
    q.init(0);
    q.segmentStart(0);
    q.part(0, 0);
    const sub = await Subscriber.open(f.port, { streamIds: ["live-stream"] }, { mode: "paused" });
    subs.push(sub);
    await until(() => sum(f).known === 2, 3000);
    await feedUntilCoalescing(f, feeder);
    await plateau(f, feeder);
    outE.end();
    feeder.steps(30);
    expect(sum(f).pendingClosed).toBe(1);
    const closing = f.hub.close(10000);
    let resolved = false;
    void closing.then(() => (resolved = true));
    await sleep(200);
    expect(resolved).toBe(false); // waiting for the client
    sub.resume();
    await closing;
    await sub.waitFor(() => sub.ended, 5000, "clean end");
    expect(sub.error).toBeUndefined();
    expect(sub.of("ended-1").filter((m) => m.type === "closed")).toHaveLength(1);
    expect(sub.state.connections.get("ended-1").ended).toBe(true);
    expect(sub.state.connections.get(LIVE)!.lastVer).toBe(f.store.snapshot(LIVE)!.ver);
    expect(render(sub.state.connections.get(LIVE).renditions.get("0"), "")).toBe(engine(f, LIVE));
  }, 30000);
});

describe("P5 V8: heartbeat around coalescing (real TCP)", () => {
  it("no heartbeat is written while coalescing; once the reader catches up and the subscription is idle again, a heartbeat arrives within the interval", async () => {
    const INTERVAL = 300;
    fx = await startHubServer({ n: 20, t: 5, backlogThresholdBytes: THRESHOLD, heartbeatIntervalMs: INTERVAL, hls: { maxSegmentDurationSec: 4 } });
    const f = fx;
    const feeder = new Feeder(f.store.output(LIVE, "live-stream"));
    const sub = await Subscriber.open(f.port, { streamIds: ["live-stream"] }, { mode: "paused" });
    subs.push(sub);
    await until(() => f.serverRes.length === 1 && sum(f).known === 1, 3000, "subscription known");
    const sres: http.ServerResponse = f.serverRes[0]!;
    await feedUntilCoalescing(f, feeder);
    await plateau(f, feeder);

    // idle for 3 intervals while coalescing (no feeding): nothing is written to the socket
    const written = sres.socket!.bytesWritten;
    await sleep(3 * INTERVAL + 100);
    expect(sum(f).coalescing).toBe(true);
    expect(sres.socket!.bytesWritten).toBe(written);

    // the reader catches up; the subscription leaves coalescing and becomes idle
    sub.resume();
    await sub.waitFor(() => !sum(f).coalescing, 15000, "leave coalescing");
    await sub.waitFor(() => sub.state.connections.get(LIVE)?.lastVer === f.store.snapshot(LIVE)!.ver, 15000, "converge");
    expect(sub.error).toBeUndefined();
    const before = sub.ofType("heartbeat").length;
    const t0 = Date.now();
    await sub.waitFor(() => sub.ofType("heartbeat").length > before, INTERVAL + 700, "heartbeat after coalescing");
    const gap = Date.now() - t0;
    expect(sub.batches.filter((b) => b.some((m) => m.type === "heartbeat")).every((b) => b.length === 1)).toBe(true);
    expect(sub.error).toBeUndefined();
    // eslint-disable-next-line no-console
    console.log(`V8 heartbeat after coalescing: first heartbeat ${gap} ms after the reader converged (interval ${INTERVAL} ms)`);
  }, 60000);
});

describe("V4: lag metrics of a slow reader (in-process)", () => {
  it("backlog above the threshold, coalescing 1, queued > 0, pending age > 0 and increasing; after the reader resumes everything returns to 0", async () => {
    fx = await startHubServer({ n: 20, t: 5, backlogThresholdBytes: THRESHOLD, hls: { maxSegmentDurationSec: 4 } });
    const f = fx;
    const metrics = createEngineMetrics({ connections: () => 0, drainMode: () => null, subscriptions: () => f.hub.subscriptionMetrics() });
    const scrape = (): Record<"backlog" | "queued" | "coalescing" | "age", number | undefined> => {
      const p = parseProm(metrics.registry.render());
      const L = { subscription: "s1" };
      return {
        backlog: p.get("engine_metadata_subscription_backlog_bytes", L),
        queued: p.get("engine_metadata_subscription_queued_messages", L),
        coalescing: p.get("engine_metadata_subscription_coalescing", L),
        age: p.get("engine_metadata_subscription_pending_age_seconds", L),
      };
    };
    expect(scrape()).toEqual({ backlog: undefined, queued: undefined, coalescing: undefined, age: undefined });

    const feeder = new Feeder(f.store.output(LIVE, "live-stream"));
    const sub = await Subscriber.open(f.port, { streamIds: ["live-stream"] }, { mode: "paused" });
    subs.push(sub);
    await until(() => f.hub.stats().length === 1, 3000, "subscription");
    expect(f.logs.some((l) => l.includes('"msg":"metadata subscription opened"') && l.includes('"subscription":"s1"') && l.includes('"remoteAddress":"127.0.0.1"') && l.includes('"filter":"streamIds"'))).toBe(true);
    expect(scrape()).toMatchObject({ coalescing: 0, queued: 0, age: 0 });

    await feedUntilCoalescing(f, feeder);
    await plateau(f, feeder);
    const a = scrape();
    expect(a.backlog).toBeGreaterThan(THRESHOLD);
    expect(a.coalescing).toBe(1);
    expect(a.queued).toBeGreaterThan(0);
    expect(a.age).toBeGreaterThan(0);
    await sleep(120);
    feeder.steps(10);
    const b = scrape();
    expect(b.coalescing).toBe(1);
    expect(b.age!).toBeGreaterThan(a.age!);
    expect(b.age!).toBeGreaterThanOrEqual(a.age! + 0.1);

    sub.resume();
    await sub.waitFor(() => !sum(f).coalescing, 15000, "leave coalescing");
    await sub.waitFor(() => sub.state.connections.get(LIVE)?.lastVer === f.store.snapshot(LIVE)!.ver, 15000, "converge");
    await sleep(50);
    expect(scrape()).toMatchObject({ coalescing: 0, queued: 0, age: 0 });

    // the series end with the subscription
    sub.destroy();
    await until(() => f.hub.subscriptionCount === 0, 3000, "subscription gone");
    expect(scrape()).toEqual({ backlog: undefined, queued: undefined, coalescing: undefined, age: undefined });
  }, 60000);
});
