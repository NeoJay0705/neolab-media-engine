import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { callHook } from "../src/admission/hook.js";
import { HOOK_SECRET, spawnFfmpeg, startStubHook, STREAM_KEY, waitFor } from "./helpers/harness.js";
import { Subscriber } from "./helpers/metadata.js";
import { parseProm, type Prom } from "./helpers/prom.js";
import { cleanupProcesses, closers, dir, METADATA_SECRET, publish, setup, sleep, waitEvent, type Env } from "./helpers/process.js";

/* P10 T3: V5 (process part), V6 and the §4 metrics, against a real dist/main.js. */

const tmps: string[] = [];
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const t of tmps) rmSync(t, { recursive: true, force: true });
});
afterEach(cleanupProcesses);

const BODY = { streamIds: ["stream-p2"] };
const key = (record: unknown) => ({ [STREAM_KEY]: { streamId: "stream-p2", ...(record === undefined ? {} : { record }) } });
const tmpDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "rec-test-"));
  tmps.push(d);
  return d;
};

/** An S3 endpoint that accepts connections and never answers a PUT. */
async function startHangingS3(): Promise<{ endpoint: string; puts: string[] }> {
  const puts: string[] = [];
  const server = http.createServer((req) => {
    if (req.method === "PUT") puts.push(req.url ?? "");
    req.resume(); // read the body, never respond
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(
    () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  );
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, puts };
}

const s3Storage = (endpoint: string) => ({ type: "s3", endpoint, region: "us-east-1", bucket: "b", accessKeyId: "AK", secretAccessKey: "SK", pathStyle: true, prefix: "rec/" });

async function scrape(env: Env): Promise<Prom> {
  const r = await fetch(`http://127.0.0.1:${env.node.metrics}/metrics`);
  expect(r.status).toBe(200);
  return parseProm(await r.text());
}
async function scrapeUntil(env: Env, pred: (p: Prom) => boolean, label: string, ms = 30000): Promise<Prom> {
  const end = Date.now() + ms;
  for (;;) {
    const p = await scrape(env);
    if (pred(p)) return p;
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}`);
    await sleep(100);
  }
}

const closedEvents = (env: Env) => env.receiver.events().filter((e) => e.type === "closed");

function filesUnder(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

describe("hook `record` field (D2)", () => {
  it("is passed through when boolean, absent means false, non-boolean is hook_invalid", async () => {
    const answer = (body: string) => startStubHook((_q, res) => res.writeHead(200, { "Content-Type": "application/json" }).end(body));
    const results: unknown[] = [];
    for (const extra of ['"record":true', '"record":false', "", '"record":"yes"', '"record":1', '"record":null']) {
      const stub = await answer(`{"allow":true,"streamId":"s1"${extra === "" ? "" : `,${extra}`}}`);
      results.push(await callHook({ url: stub.url, secret: HOOK_SECRET, timeoutMs: 2000, maxConcurrent: 100 }, { connectionId: "c", nodeId: "n", bootId: "b", app: "live", streamKey: "k", remoteAddress: "127.0.0.1" }));
      await stub.close();
    }
    expect(results).toEqual([
      { allowed: true, streamId: "s1", transcode: [], record: true },
      { allowed: true, streamId: "s1", transcode: [], record: false },
      { allowed: true, streamId: "s1", transcode: [], record: false },
      { allowed: false, detail: "hook_invalid" },
      { allowed: false, detail: "hook_invalid" },
      { allowed: false, detail: "hook_invalid" },
    ]);
  });
});

describe("V6 admission of `record`", () => {
  it("V6: record:true without storage -> rejected, closed reason rejected / detail record_unsupported, streamId present", async () => {
    const env = await setup(undefined, undefined, key(true));
    const ff = spawnFfmpeg(env.node.rtmp, STREAM_KEY);
    await waitFor(() => env.node.out().find((l) => l.msg === "connection closed" || (l.reason === "rejected" && l.detail !== undefined)), 20000, "closed log");
    const ev = await waitEvent(env, (e) => e.type === "closed", "closed event");
    expect(ev).toMatchObject({ reason: "rejected", streamId: "stream-p2" });
    expect(typeof ev.connectionId).toBe("string");
    expect(env.node.out().find((l) => l.reason === "rejected")).toMatchObject({ reason: "rejected", detail: "record_unsupported", connectionId: ev.connectionId });
    await ff.exit;
    expect(env.receiver.events().filter((e) => e.type === "ready")).toHaveLength(0);
    // the admission is counted as denied
    const p = await scrape(env);
    expect(p.get("engine_admissions_total", { result: "denied" })).toBe(1);
    expect(closedEvents(env)).toHaveLength(1);
  }, 60000);

  it("V6: record:\"yes\" -> hook_invalid", async () => {
    const env = await setup(undefined, undefined, key("yes"));
    const ff = spawnFfmpeg(env.node.rtmp, STREAM_KEY);
    const ev = await waitEvent(env, (e) => e.type === "closed", "closed event");
    expect(ev).toMatchObject({ reason: "rejected" });
    expect(env.node.out().find((l) => l.reason === "rejected")).toMatchObject({ detail: "hook_invalid" });
    await ff.exit;
  }, 60000);

  it("V6: record:false with dir storage -> nothing is written", async () => {
    const root = tmpDir();
    const env = await setup(undefined, { recording: { storage: { type: "dir", path: root, prefix: "rec/" } } }, key(false));
    const { ff, connectionId } = await publish(env);
    await sleep(4500); // at least one complete segment
    ff.proc.kill("SIGINT");
    await waitEvent(env, (e) => e.type === "closed" && e.connectionId === connectionId, "closed event");
    await sleep(1500); // a final index would be written by now
    expect(filesUnder(root)).toEqual([]);
    const p = await scrape(env);
    expect(p.get("engine_recording_buffer_bytes")).toBe(0);
  }, 60000);

  it("V6: record:true with dir storage -> objects under <dir>/<prefix>live/<connectionId>/ and a complete final index", async () => {
    const root = tmpDir();
    const env = await setup(undefined, { recording: { storage: { type: "dir", path: root, prefix: "rec/" }, indexIntervalMs: 1000 } }, key(true));
    const sub = await Subscriber.open(env.node.control, BODY, { token: METADATA_SECRET });
    const { ff, connectionId } = await publish(env);
    await sleep(4500);
    ff.proc.kill("SIGINT");
    await waitEvent(env, (e) => e.type === "closed" && e.connectionId === connectionId, "closed event");
    const base = join(root, "rec", "live", connectionId);
    const indexes = (): Array<{ file: string; json: any }> =>
      (existsSync(base) ? readdirSync(base) : [])
        .filter((f) => /^index-\d+\.json$/.test(f))
        .map((file) => ({ file, json: JSON.parse(readFileSync(join(base, file), "utf8")) }));
    await waitFor(() => (indexes().some((i) => i.json.complete === true) ? true : undefined), 20000, "complete index");

    const files = readdirSync(base);
    expect(files).toContain("init-0.mp4");
    const segFiles = files.filter((f) => /^seg-\d+\.m4s$/.test(f));
    expect(segFiles.length).toBeGreaterThanOrEqual(1);
    // nothing outside <prefix>live/<connectionId>/
    expect(filesUnder(root).every((f) => f.startsWith(`${base}/`))).toBe(true);

    const idx = indexes().sort((a, b) => a.json.seq - b.json.seq);
    expect(idx.map((i) => i.json.seq)).toEqual(idx.map((_, n) => n)); // consecutive from 0
    const last = idx[idx.length - 1]!.json;
    expect(last).toMatchObject({ version: 1, nodeId: "node-p2", connectionId, streamId: "stream-p2", complete: true });
    expect(idx.filter((i) => i.json.complete === true)).toHaveLength(1);
    const segs = idx.flatMap((i) => i.json.segments as Array<{ msn: number; status: string; key?: string }>);
    expect(last.total).toBe(segs.length);
    const uploaded = segs.filter((s) => s.status === "uploaded");
    expect(uploaded.map((s) => s.key).sort()).toEqual(segFiles.map((f) => `rec/live/${connectionId}/${f}`).sort());
    expect(idx.flatMap((i) => i.json.inits.map((x: { key: string }) => x.key))).toContain(`rec/live/${connectionId}/init-0.mp4`);

    // the metadata subscription saw the notifications with consecutive rseq
    await sub.waitFor(() => sub.ofType("recording_segment").length >= uploaded.length, 10000, "recording_segment messages");
    const rec = sub.messages.filter((m) => m.type === "recording_init" || m.type === "recording_segment");
    expect(rec.map((m) => m["rseq"])).toEqual(rec.map((_, n) => n + 1));
    expect(sub.ofType("recording_init")[0]).toMatchObject({ connectionId, streamId: "stream-p2", rendition: "0", version: 0, key: `rec/live/${connectionId}/init-0.mp4` });
    sub.destroy();
  }, 90000);
});

describe("V5 shutdown with a store that never answers", () => {
  it("V5: SIGTERM exits within recordingFlushTimeoutMs + margin; dropped notifications arrive before the subscription ends", async () => {
    const s3 = await startHangingS3();
    const FLUSH = 2000;
    const env = await setup({ flushTimeoutMs: 1000, recordingFlushTimeoutMs: FLUSH }, { recording: { storage: s3Storage(s3.endpoint), requestTimeoutMs: 1000, retryTimeoutMs: 60000 } }, key(true));
    const sub = await Subscriber.open(env.node.control, BODY, { token: METADATA_SECRET });
    const { ff, connectionId } = await publish(env);
    await sub.waitFor(() => sub.messages.some((m) => m.type === "segment_end" && m["connectionId"] === connectionId), 20000, "a complete segment");
    // the init PUT reached the store and the failure counter moves (request timeout 1 s)
    await waitFor(() => (s3.puts.some((u) => u === `/b/rec/live/${connectionId}/init-0.mp4`) ? true : undefined), 10000, "init PUT");
    const p = await scrapeUntil(env, (q) => (q.get("engine_recording_upload_failures_total") ?? 0) >= 1, "upload failure counter");
    expect(p.get("engine_recording_buffer_bytes")).toBeGreaterThan(0);
    expect(p.get("engine_recording_segments_dropped_total")).toBe(0);
    expect(sub.ofType("recording_segment")).toEqual([]); // nothing settled yet

    env.node.proc.kill("SIGTERM");
    await waitFor(() => (env.node.out().some((l) => l.msg === "engine draining") ? true : undefined), 5000, "engine draining");
    ff.proc.kill("SIGINT"); // the stream ends: the signal drain completes
    const closedAt = (await waitEvent(env, (e) => e.type === "closed" && e.connectionId === connectionId, "closed event", 20000)) && performance.now();
    const exit = await env.node.exit;
    expect(exit).toEqual({ code: 0, signal: null });
    const took = env.node.exitAt()! - closedAt;
    // flush deadline + metadata flush + margin
    expect(took).toBeLessThan(FLUSH + 1000 + 4000);
    expect(sub.ended).toBe(true);

    const segs = sub.ofType("recording_segment").filter((m) => m["connectionId"] === connectionId);
    expect(segs.length).toBeGreaterThanOrEqual(1);
    for (const m of segs) {
      expect(m).toMatchObject({ status: "dropped", streamId: "stream-p2", rendition: "0" });
      expect(m).not.toHaveProperty("key");
      expect(m).not.toHaveProperty("ver");
    }
    // the init never reached the store: no recording_init, no uploaded segment; rseq consecutive from 1
    expect(sub.ofType("recording_init")).toEqual([]);
    expect(segs.map((m) => m["rseq"])).toEqual(segs.map((_, n) => n + 1));
    // every complete segment the subscriber saw is reported (the stream may end with a partial one, which is not recorded)
    const completed = sub.messages.filter((m) => m.type === "segment_end" && m["connectionId"] === connectionId && m["gap"] !== true).length;
    expect(segs.length).toBe(completed);
    // delivered before the response ended
    expect(sub.endedAt!).toBeLessThanOrEqual(env.node.exitAt()!);
    expect(sub.messages.at(-1)).toMatchObject({ type: "recording_segment", status: "dropped" });
  }, 120000);
});

describe("metrics (§4)", () => {
  it("with recording disabled the four metrics exist and the gauges are 0", async () => {
    const env = await setup();
    const p = await scrape(env);
    for (const [n, t] of [["engine_recording_segments_dropped_total", "counter"], ["engine_recording_upload_failures_total", "counter"], ["engine_recording_buffer_bytes", "gauge"], ["engine_recording_buffer_limit_bytes", "gauge"]] as const) {
      expect(p.families.get(n)?.type, n).toBe(t);
      expect(p.select(n).every((s) => Object.keys(s.labels).length === 0), `${n} has no labels`).toBe(true);
    }
    expect(p.get("engine_recording_buffer_bytes")).toBe(0);
    expect(p.get("engine_recording_buffer_limit_bytes")).toBe(0);
    expect(p.get("engine_recording_upload_failures_total")).toBe(0);
    expect(p.get("engine_recording_segments_dropped_total")).toBe(0);
  }, 60000);

  it("with a never-answering store the failure and dropped counters increase; the limit gauge shows maxBufferBytes", async () => {
    const s3 = await startHangingS3();
    const env = await setup(undefined, { recording: { storage: s3Storage(s3.endpoint), requestTimeoutMs: 1000, retryTimeoutMs: 1000, maxBufferBytes: 16777216 } }, key(true));
    const p0 = await scrape(env);
    expect(p0.get("engine_recording_buffer_limit_bytes")).toBe(16777216);
    expect(p0.get("engine_recording_buffer_bytes")).toBe(0);
    const { ff } = await publish(env);
    // the init times out after 1 s and is dropped after the retry limit; the segments that use it are dropped
    const p = await scrapeUntil(env, (q) => (q.get("engine_recording_upload_failures_total") ?? 0) >= 1 && (q.get("engine_recording_segments_dropped_total") ?? 0) >= 1, "failure and dropped counters");
    expect(p.get("engine_recording_buffer_limit_bytes")).toBe(16777216);
    // the live stream is not affected
    expect(env.node.exited()).toBe(false);
    expect((await env.node.api("GET", "/health/live", { token: null })).status).toBe(200);
    expect(p.get("engine_rtmp_connections")).toBe(1);
    ff.proc.kill("SIGKILL");
  }, 90000);
});
