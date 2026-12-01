import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config/index.js";

const dir = mkdtempSync(join(tmpdir(), "cfg-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
function write(obj: unknown): string {
  const p = join(dir, `c${n++}.json`);
  writeFileSync(p, JSON.stringify(obj));
  return p;
}
const p2 = () => ({
  control: { secret: "c" },
  metadata: { secret: "m" },
  events: { url: "http://127.0.0.1:1/events" },
  advertise: { mediaUrl: "http://127.0.0.1:8080", controlUrl: "http://127.0.0.1:8090" },
});
const base = () => ({ nodeId: "n1", hook: { url: "http://h/x", secret: "s" }, ...p2() });

function problems(obj: unknown): string {
  try {
    loadConfig(write(obj));
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as ConfigError).message;
  }
  throw new Error("expected ConfigError");
}

const TRANSCODE_DEFAULTS = {
  encoder: "none",
  ffmpegPath: "ffmpeg",
  maxEncoders: 0,
  compatBitrateKbps: 6000,
  audioBitrateKbps: 128,
  stallTimeoutMs: 3000,
  maxInputBufferMs: 2000,
  restartMaxDelayMs: 30000,
  gpuProbeIntervalMs: 30000,
};

const RECORDING_DEFAULTS = { maxBufferBytes: 1073741824, maxConcurrentUploads: 64, retryTimeoutMs: 60000, requestTimeoutMs: 15000, indexIntervalMs: 60000 };
const S3 = { type: "s3", endpoint: "https://s3.example.com", region: "us-east-1", bucket: "b", accessKeyId: "k", secretAccessKey: "s" };

describe("P10 recording config (design §2)", () => {
  const recO = (recording: unknown) => ({ ...base(), recording });
  const rec = (recording: unknown) => write(recO(recording));

  it("defaults when the section is absent: storage absent, frozen", () => {
    const c = loadConfig(write(base()));
    expect(c.recording).toEqual(RECORDING_DEFAULTS);
    expect("storage" in c.recording).toBe(false);
    expect(Object.isFrozen(c.recording)).toBe(true);
    expect(c.shutdown.recordingFlushTimeoutMs).toBe(10000);
    expect(loadConfig("config.example.json").recording).toEqual(RECORDING_DEFAULTS);
  });

  it("s3 storage with defaults (pathStyle false, prefix empty), frozen", () => {
    const c = loadConfig(rec({ storage: S3 }));
    expect(c.recording.storage).toEqual({ ...S3, pathStyle: false, prefix: "" });
    expect(Object.isFrozen(c.recording.storage)).toBe(true);
  });

  it("s3 storage explicit pathStyle; dir storage", () => {
    expect(loadConfig(rec({ storage: { ...S3, pathStyle: true, prefix: "rec" } })).recording.storage).toMatchObject({ pathStyle: true, prefix: "rec/" });
    expect(loadConfig(rec({ storage: { type: "dir", path: "/tmp/x" } })).recording.storage).toEqual({ type: "dir", path: "/tmp/x", prefix: "" });
    expect(loadConfig(rec({ storage: { type: "dir", path: "/tmp/x", prefix: "a/b/" } })).recording.storage).toMatchObject({ prefix: "a/b/" });
  });

  it("numeric keys accept their bounds", () => {
    const lo = { maxBufferBytes: 16777216, maxConcurrentUploads: 1, retryTimeoutMs: 1000, requestTimeoutMs: 1000, indexIntervalMs: 1000 };
    const hi = { maxBufferBytes: 2 ** 40, maxConcurrentUploads: 1024, retryTimeoutMs: 2147483647, requestTimeoutMs: 2147483647, indexIntervalMs: 2147483647 };
    expect(loadConfig(rec(lo)).recording).toEqual(lo);
    expect(loadConfig(rec(hi)).recording).toEqual(hi);
    expect(loadConfig(write({ ...base(), shutdown: { recordingFlushTimeoutMs: 0 } })).shutdown.recordingFlushTimeoutMs).toBe(0);
    expect(loadConfig(write({ ...base(), shutdown: { recordingFlushTimeoutMs: 2147483647 } })).shutdown.recordingFlushTimeoutMs).toBe(2147483647);
  });

  it("numeric keys reject values outside their bounds and non-integers", () => {
    const bad: [string, unknown[]][] = [
      ["maxBufferBytes", [16777215, 0, 1.5, "1"]],
      ["maxConcurrentUploads", [0, 1025, 1.5]],
      ["retryTimeoutMs", [999, 2147483648, 1.5]],
      ["requestTimeoutMs", [999, 2147483648, 1.5]],
      ["indexIntervalMs", [999, 2147483648, 1.5]],
    ];
    for (const [k, vs] of bad) for (const v of vs) expect(problems(recO({ [k]: v }))).toContain(`recording.${k}: must be an integer`);
    for (const v of [-1, 2147483648, 1.5]) expect(problems({ ...base(), shutdown: { recordingFlushTimeoutMs: v } })).toContain("shutdown.recordingFlushTimeoutMs: must be an integer 0..2147483647");
  });

  it("normalizes a prefix: a trailing / is appended when missing", () => {
    for (const [given, want] of [["rec", "rec/"], ["rec/", "rec/"], ["a/b.c_d-e", "a/b.c_d-e/"], ["A1", "A1/"]]) {
      expect(loadConfig(rec({ storage: { ...S3, prefix: given } })).recording.storage?.prefix).toBe(want);
    }
    expect(loadConfig(rec({ storage: { ...S3, prefix: "" } })).recording.storage?.prefix).toBe("");
  });

  it("rejects invalid prefixes", () => {
    for (const prefix of ["/rec", "/", "a/../b", "..", ".", "a/./b", "a/.", "a//b", "a b", "a?", "é", "a\\b", 5, null]) {
      expect(problems(recO({ storage: { ...S3, prefix } })), String(prefix)).toContain("recording.storage.prefix");
      expect(problems(recO({ storage: { type: "dir", path: "/x", prefix } })), String(prefix)).toContain("recording.storage.prefix");
    }
  });

  it("rejects an invalid endpoint", () => {
    for (const endpoint of ["ftp://x", "not a url", "s3.example.com", 5]) expect(problems(recO({ storage: { ...S3, endpoint } }))).toContain("recording.storage.endpoint");
    expect(loadConfig(rec({ storage: { ...S3, endpoint: "http://127.0.0.1:9000" } })).recording.storage).toMatchObject({ endpoint: "http://127.0.0.1:9000" });
  });

  it("rejects an invalid bucket", () => {
    for (const bucket of ["", "a/b", "a b", "a\tb", "/"]) expect(problems(recO({ storage: { ...S3, bucket } }))).toContain("recording.storage.bucket");
  });

  it("rejects missing and wrong-typed storage fields, unknown types and unknown keys", () => {
    const missing = problems(recO({ storage: { type: "s3" } }));
    for (const k of ["endpoint", "region", "bucket", "accessKeyId", "secretAccessKey"]) expect(missing).toContain(`recording.storage.${k}: required`);
    expect(problems(recO({ storage: { type: "dir" } }))).toContain("recording.storage.path: required");
    expect(problems(recO({ storage: { ...S3, pathStyle: "yes" } }))).toContain("recording.storage.pathStyle: must be a boolean");
    expect(problems(recO({ storage: { type: "gcs" } }))).toContain("recording.storage.type");
    expect(problems(recO({ storage: {} }))).toContain("recording.storage.type");
    expect(problems(recO({ storage: "s3" }))).toContain("recording.storage: must be an object");
    expect(problems(recO({ storage: { ...S3, path: "/x" } }))).toContain("recording.storage.path: unknown key");
    expect(problems(recO({ storage: { type: "dir", path: "/x", bucket: "b" } }))).toContain("recording.storage.bucket: unknown key");
    expect(problems(recO({ bogus: 1 }))).toContain("recording.bogus: unknown key");
    expect(problems(recO(5))).toContain("recording: must be an object");
    expect(problems({ ...base(), shutdown: { bogus: 1 } })).toContain("shutdown.bogus: unknown key");
  });

  it("problem messages never contain the secret key", () => {
    expect(problems(recO({ storage: { ...S3, secretAccessKey: "TOPSECRETVALUE", bucket: "a/b" } }))).not.toContain("TOPSECRETVALUE");
  });
});

describe("V12 transcode config (P9 design §3)", () => {
  it("defaults when the section is absent, frozen", () => {
    const c = loadConfig(write(base()));
    expect(c.transcode).toEqual(TRANSCODE_DEFAULTS);
    expect(Object.isFrozen(c.transcode)).toBe(true);
  });

  it("accepts every key at its bounds and every encoder", () => {
    for (const encoder of ["none", "cpu", "gpu"]) expect(loadConfig(write({ ...base(), transcode: { encoder } })).transcode.encoder).toBe(encoder);
    const lo = { maxEncoders: 0, compatBitrateKbps: 100, audioBitrateKbps: 32, stallTimeoutMs: 500, maxInputBufferMs: 200, restartMaxDelayMs: 1000, gpuProbeIntervalMs: 1000 };
    const hi = { maxEncoders: 1000, compatBitrateKbps: 50000, audioBitrateKbps: 512, stallTimeoutMs: 60000, maxInputBufferMs: 10000, restartMaxDelayMs: 600000, gpuProbeIntervalMs: 600000 };
    expect(loadConfig(write({ ...base(), transcode: { ffmpegPath: "/opt/ffmpeg", ...lo } })).transcode).toMatchObject({ ffmpegPath: "/opt/ffmpeg", ...lo });
    expect(loadConfig(write({ ...base(), transcode: hi })).transcode).toMatchObject(hi);
  });

  it("rejects out-of-bounds, non-integer and invalid values, naming the key", () => {
    const bad: [string, unknown][] = [
      ["encoder", "tpu"], ["encoder", 1], ["ffmpegPath", ""], ["ffmpegPath", 5],
      ["maxEncoders", -1], ["maxEncoders", 1.5],
      ["compatBitrateKbps", 99], ["compatBitrateKbps", 50001],
      ["audioBitrateKbps", 31], ["audioBitrateKbps", 513],
      ["stallTimeoutMs", 499], ["stallTimeoutMs", 60001],
      ["maxInputBufferMs", 199], ["maxInputBufferMs", 10001],
      ["restartMaxDelayMs", 999], ["restartMaxDelayMs", 600001],
      ["gpuProbeIntervalMs", 999], ["gpuProbeIntervalMs", 600001],
    ];
    for (const [k, v] of bad) expect(problems({ ...base(), transcode: { [k]: v } }), `${k}=${String(v)}`).toContain(`transcode.${k}`);
    expect(problems({ ...base(), transcode: { bogus: 1 } })).toContain("transcode.bogus");
    expect(problems({ ...base(), transcode: 5 })).toContain("transcode");
  });

  it("config.example.json carries the section with the defaults", () => {
    expect(loadConfig("config.example.json").transcode).toEqual(TRANSCODE_DEFAULTS);
  });
});

describe("loadConfig", () => {
  it("loads config.example.json with defaults, frozen", () => {
    const c = loadConfig("config.example.json");
    expect(c).toEqual({
      nodeId: "node-1",
      rtmp: {
        host: "0.0.0.0",
        port: 1935,
        idleTimeoutMs: 10000,
        startupTimeoutMs: 15000,
        noMediaTimeoutMs: 10000,
        stallTimeoutMs: 5000,
        maxConnectionDurationMs: 172800000,
        maxMessageBytes: 8388608,
        maxConnections: 1000,
        maxIngestBitrate: 20000000,
        ingestBitrateWindowSec: 10,
        proxyProtocol: false,
        timestampToleranceMs: 100,
        timestampJumpMs: 5000,
      },
      hook: { url: "http://127.0.0.1:3000/hook", secret: "change-me", timeoutMs: 3000, maxConcurrent: 100 },
      http: { host: "0.0.0.0", port: 8080 },
      hls: { partTargetMs: 500, segmentTargetMs: 2000, maxSegmentDurationSec: 12, extraWindowSegments: 0, retentionMs: 60000 },
      control: { host: "0.0.0.0", port: 8090, secret: ["change-me"] },
      metadata: { secret: ["change-me"], batchMaxMessages: 100, batchMaxWaitMs: 1, noProgressTimeoutMs: 30000, heartbeatIntervalMs: 5000 },
      events: { url: "http://127.0.0.1:3000/events", timeoutMs: 3000, bufferSize: 10000 },
      advertise: { mediaUrl: "http://127.0.0.1:8080", controlUrl: "http://127.0.0.1:8090" },
      shutdown: { flushTimeoutMs: 5000, recordingFlushTimeoutMs: 10000 },
      metrics: { enabled: true, host: "0.0.0.0", port: 9464 },
      log: { level: "info" },
      transcode: TRANSCODE_DEFAULTS,
      recording: RECORDING_DEFAULTS,
    });
    expect("storage" in c.recording).toBe(false);
    expect("maxStreams" in c.rtmp).toBe(false);
    expect("rtmps" in c).toBe(false);
    expect("tls" in c.http).toBe(false);
    expect("maxDrainWaitMs" in c.shutdown).toBe(false);
    expect("holdTimeoutMs" in c.hls).toBe(false);
    expect(Object.isFrozen(c) && Object.isFrozen(c.rtmp) && Object.isFrozen(c.hls)).toBe(true);
  });

  it("applies defaults for a minimal config and allows port 0", () => {
    const c = loadConfig(write({ ...base(), rtmp: { port: 0 }, http: { port: 0 }, hls: { holdTimeoutMs: 1500 } }));
    expect(c.rtmp.port).toBe(0);
    expect(c.http.port).toBe(0);
    expect(c.hls.holdTimeoutMs).toBe(1500);
    expect(c.rtmp.idleTimeoutMs).toBe(10000);
  });

  it("rejects missing/invalid nodeId", () => {
    expect(problems({ hook: base().hook, ...p2() })).toContain("nodeId");
    expect(problems({ ...base(), nodeId: "bad id" })).toContain("nodeId");
    expect(problems({ ...base(), nodeId: "a".repeat(65) })).toContain("nodeId");
  });

  it("rejects missing/invalid hook fields", () => {
    expect(problems({ nodeId: "n", ...p2() })).toMatch(/hook\.url[^]*hook\.secret|hook\.secret[^]*hook\.url/);
    expect(problems({ nodeId: "n", ...p2(), hook: { url: "ftp://x", secret: "s" } })).toContain("hook.url");
    expect(problems({ nodeId: "n", ...p2(), hook: { url: "not a url", secret: "s" } })).toContain("hook.url");
    expect(problems({ nodeId: "n", ...p2(), hook: { url: "http://x", secret: "" } })).toContain("hook.secret");
    expect(problems({ ...base(), hook: { ...base().hook, timeoutMs: 0 } })).toContain("hook.timeoutMs");
  });

  it("rejects out-of-range or non-integer ports", () => {
    expect(problems({ ...base(), rtmp: { port: 65536 } })).toContain("rtmp.port");
    expect(problems({ ...base(), rtmp: { port: -1 } })).toContain("rtmp.port");
    expect(problems({ ...base(), http: { port: 80.5 } })).toContain("http.port");
    expect(problems({ ...base(), http: { port: "80" } })).toContain("http.port");
  });

  it("rejects non-positive / non-integer *Ms and maxMessageBytes", () => {
    expect(problems({ ...base(), rtmp: { idleTimeoutMs: 0 } })).toContain("rtmp.idleTimeoutMs");
    expect(problems({ ...base(), rtmp: { startupTimeoutMs: -5 } })).toContain("rtmp.startupTimeoutMs");
    expect(problems({ ...base(), rtmp: { noMediaTimeoutMs: 1.5 } })).toContain("rtmp.noMediaTimeoutMs");
    expect(problems({ ...base(), rtmp: { maxMessageBytes: 0 } })).toContain("rtmp.maxMessageBytes");
    expect(problems({ ...base(), hls: { partTargetMs: 0 } })).toContain("hls.partTargetMs");
    expect(problems({ ...base(), hls: { retentionMs: 0 } })).toContain("hls.retentionMs");
    expect(problems({ ...base(), hls: { holdTimeoutMs: 0 } })).toContain("hls.holdTimeoutMs");
  });

  it("rejects invalid extraWindowSegments", () => {
    expect(problems({ ...base(), hls: { extraWindowSegments: -1 } })).toContain("hls.extraWindowSegments");
    expect(problems({ ...base(), hls: { extraWindowSegments: 0.5 } })).toContain("hls.extraWindowSegments");
  });

  it("rejects partTargetMs > segmentTargetMs", () => {
    expect(problems({ ...base(), hls: { partTargetMs: 3000, segmentTargetMs: 2000 } })).toContain("hls.partTargetMs");
  });

  it("rejects maxSegmentDurationSec invalid or below the segment target", () => {
    expect(problems({ ...base(), hls: { maxSegmentDurationSec: 0 } })).toContain("hls.maxSegmentDurationSec");
    expect(problems({ ...base(), hls: { maxSegmentDurationSec: 1.5 } })).toContain("hls.maxSegmentDurationSec");
    expect(problems({ ...base(), hls: { segmentTargetMs: 5000, maxSegmentDurationSec: 4 } })).toContain("hls.maxSegmentDurationSec");
    expect(() => loadConfig(write({ ...base(), hls: { segmentTargetMs: 4000, maxSegmentDurationSec: 4 } }))).not.toThrow();
  });

  it("rejects unknown keys (top-level and nested)", () => {
    expect(problems({ ...base(), extra: 1 })).toContain("extra");
    expect(problems({ ...base(), rtmp: { bogus: 1 } })).toContain("rtmp.bogus");
  });

  it("lists every problem at once", () => {
    const m = problems({ nodeId: "!", rtmp: { port: -1 }, hook: {}, extra: 1 });
    for (const f of ["nodeId", "rtmp.port", "hook.url", "hook.secret", "extra", "control: required", "metadata: required", "events: required", "advertise: required"]) expect(m).toContain(f);
  });

  it("applies P2 defaults for a minimal config", () => {
    const c = loadConfig(write(base()));
    expect(c.rtmp.maxConnectionDurationMs).toBe(172800000);
    expect(c.rtmp.stallTimeoutMs).toBe(5000);
    expect(c.shutdown).toEqual({ flushTimeoutMs: 5000, recordingFlushTimeoutMs: 10000 });
    expect("maxDrainWaitMs" in c.shutdown).toBe(false);
    expect("rtmps" in c).toBe(false);
    expect("shieldSecret" in c.http).toBe(false);
    expect("tls" in c.http).toBe(false);
    expect(c.control).toEqual({ host: "0.0.0.0", port: 8090, secret: ["c"] });
    expect(c.events).toEqual({ url: "http://127.0.0.1:1/events", timeoutMs: 3000, bufferSize: 10000 });
  });

  it("accepts the optional P2 keys", () => {
    const c = loadConfig(
      write({
        ...base(),
        rtmps: { port: 0, certPath: "/c.pem", keyPath: "/k.pem" },
        http: { shieldSecret: "x", tls: { certPath: "/c.pem", keyPath: "/k.pem" } },
        shutdown: { maxDrainWaitMs: 60000, flushTimeoutMs: 100 },
      }),
    );
    expect(c.rtmps).toEqual({ host: "0.0.0.0", port: 0, proxyProtocol: false, certPath: "/c.pem", keyPath: "/k.pem" });
    expect(c.http.tls).toEqual({ certPath: "/c.pem", keyPath: "/k.pem" });
    expect(c.http.shieldSecret).toEqual(["x"]);
    expect(c.shutdown).toEqual({ maxDrainWaitMs: 60000, flushTimeoutMs: 100, recordingFlushTimeoutMs: 10000 });
  });

  it("rejects stallTimeoutMs >= noMediaTimeoutMs (explicit and via the default)", () => {
    expect(problems({ ...base(), rtmp: { stallTimeoutMs: 10000 } })).toContain("rtmp.stallTimeoutMs");
    expect(problems({ ...base(), rtmp: { stallTimeoutMs: 3000, noMediaTimeoutMs: 3000 } })).toContain("rtmp.stallTimeoutMs");
    expect(problems({ ...base(), rtmp: { noMediaTimeoutMs: 5000 } })).toContain("rtmp.stallTimeoutMs");
    expect(() => loadConfig(write({ ...base(), rtmp: { stallTimeoutMs: 1000, noMediaTimeoutMs: 1001 } }))).not.toThrow();
  });

  it("rejects timer values above 2147483647 and invalid P2 numbers", () => {
    const big = 2147483648;
    expect(problems({ ...base(), rtmp: { stallTimeoutMs: big, noMediaTimeoutMs: big + 1 } })).toContain("rtmp.stallTimeoutMs");
    expect(problems({ ...base(), rtmp: { maxConnectionDurationMs: big } })).toContain("rtmp.maxConnectionDurationMs");
    expect(problems({ ...base(), rtmp: { maxConnectionDurationMs: 0 } })).toContain("rtmp.maxConnectionDurationMs");
    expect(problems({ ...base(), events: { ...p2().events, timeoutMs: big } })).toContain("events.timeoutMs");
    expect(problems({ ...base(), shutdown: { maxDrainWaitMs: big } })).toContain("shutdown.maxDrainWaitMs");
    expect(problems({ ...base(), shutdown: { maxDrainWaitMs: 0 } })).toContain("shutdown.maxDrainWaitMs");
    expect(problems({ ...base(), shutdown: { flushTimeoutMs: big } })).toContain("shutdown.flushTimeoutMs");
    expect(problems({ ...base(), control: { secret: "c", port: 65536 } })).toContain("control.port");
    expect(() => loadConfig(write({ ...base(), rtmp: { maxConnectionDurationMs: 2147483647 } }))).not.toThrow();
  });

  it("V8: metadata section is required, secret mandatory, defaults applied", () => {
    const { metadata: _m, ...noMetadata } = base();
    expect(problems(noMetadata)).toContain("metadata: required");
    expect(problems({ ...base(), metadata: {} })).toContain("metadata.secret");
    expect(problems({ ...base(), metadata: { secret: "" } })).toContain("metadata.secret");
    expect(problems({ ...base(), metadata: { secret: "m", extra: 1 } })).toContain("metadata.extra");
    expect(loadConfig(write(base())).metadata).toEqual({ secret: ["m"], batchMaxMessages: 100, batchMaxWaitMs: 1, noProgressTimeoutMs: 30000, heartbeatIntervalMs: 5000 });
  });

  it("V8: metadata numeric bounds", () => {
    const m = (o: Record<string, unknown>) => ({ ...base(), metadata: { secret: "m", ...o } });
    const accepted = (o: Record<string, unknown>) => loadConfig(write(m(o))).metadata;
    expect(accepted({ batchMaxMessages: 1, batchMaxWaitMs: 1, noProgressTimeoutMs: 1000 })).toMatchObject({ batchMaxMessages: 1, batchMaxWaitMs: 1, noProgressTimeoutMs: 1000 });
    expect(accepted({ batchMaxMessages: 10000, batchMaxWaitMs: 60000, noProgressTimeoutMs: 2147483647 })).toMatchObject({ batchMaxMessages: 10000, batchMaxWaitMs: 60000, noProgressTimeoutMs: 2147483647 });
    for (const [k, bad] of [
      ["batchMaxMessages", 0],
      ["batchMaxMessages", 10001],
      ["batchMaxMessages", 1.5],
      ["batchMaxWaitMs", 0],
      ["batchMaxWaitMs", 60001],
      ["noProgressTimeoutMs", 999],
      ["noProgressTimeoutMs", 2147483648],
    ] as const) {
      expect(problems(m({ [k]: bad }))).toContain(`metadata.${k}`);
    }
  });

  it("V1: metrics section is optional with defaults; enabled, host and port are validated; unknown keys are rejected", () => {
    const m = (o: unknown) => ({ ...base(), metrics: o });
    const defaults = { enabled: true, host: "0.0.0.0", port: 9464 };
    expect(loadConfig(write(base())).metrics).toEqual(defaults);
    expect(loadConfig(write(m({}))).metrics).toEqual(defaults);
    expect(Object.isFrozen(loadConfig(write(base())).metrics)).toBe(true);
    expect(loadConfig(write(m({ enabled: false, host: "127.0.0.1", port: 0 }))).metrics).toEqual({ enabled: false, host: "127.0.0.1", port: 0 });
    expect(loadConfig(write(m({ port: 65535 }))).metrics.port).toBe(65535);
    for (const bad of [-1, 65536, 1.5, "9464", null]) expect(problems(m({ port: bad })), `port ${String(bad)}`).toContain("metrics.port");
    for (const bad of ["", 1, null]) expect(problems(m({ host: bad })), `host ${String(bad)}`).toContain("metrics.host");
    for (const bad of ["true", 0, null]) expect(problems(m({ enabled: bad })), `enabled ${String(bad)}`).toContain("metrics.enabled");
    expect(problems(m({ extra: 1 }))).toContain("metrics.extra");
    expect(problems(m([]))).toContain("metrics: must be an object");
  });

  it("rejects events.bufferSize 0", () => {
    expect(problems({ ...base(), events: { ...p2().events, bufferSize: 0 } })).toContain("events.bufferSize");
  });

  it("requires control, events and advertise and their mandatory fields", () => {
    const { control: _c, ...noControl } = base();
    const { events: _e, ...noEvents } = base();
    const { advertise: _a, ...noAdvertise } = base();
    expect(problems(noControl)).toContain("control: required");
    expect(problems(noEvents)).toContain("events: required");
    expect(problems(noAdvertise)).toContain("advertise: required");
    expect(problems({ ...base(), control: { port: 1 } })).toContain("control.secret");
    expect(problems({ ...base(), control: { secret: "" } })).toContain("control.secret");
    expect(problems({ ...base(), events: { bufferSize: 5 } })).toContain("events.url");
    expect(problems({ ...base(), advertise: { mediaUrl: "http://m" } })).toContain("advertise.controlUrl");
    expect(problems({ ...base(), advertise: { controlUrl: "http://m" } })).toContain("advertise.mediaUrl");
  });

  it("rejects non-http(s) events.url and advertise URLs", () => {
    expect(problems({ ...base(), events: { url: "ftp://x" } })).toContain("events.url");
    expect(problems({ ...base(), events: { url: "nope" } })).toContain("events.url");
    expect(problems({ ...base(), advertise: { mediaUrl: "rtmp://x", controlUrl: "http://c" } })).toContain("advertise.mediaUrl");
    expect(problems({ ...base(), advertise: { mediaUrl: "http://m", controlUrl: "ws://c" } })).toContain("advertise.controlUrl");
  });

  it("requires certPath and keyPath in every TLS block", () => {
    expect(problems({ ...base(), rtmps: { keyPath: "/k" } })).toContain("rtmps.certPath");
    expect(problems({ ...base(), rtmps: { certPath: "/c" } })).toContain("rtmps.keyPath");
    expect(problems({ ...base(), rtmps: { certPath: "", keyPath: "/k" } })).toContain("rtmps.certPath");
    expect(problems({ ...base(), http: { tls: { keyPath: "/k" } } })).toContain("http.tls.certPath");
    expect(problems({ ...base(), http: { tls: { certPath: "/c" } } })).toContain("http.tls.keyPath");
    expect(problems({ ...base(), http: { shieldSecret: "" } })).toContain("http.shieldSecret");
    expect(problems({ ...base(), rtmps: { certPath: "/c", keyPath: "/k", port: 70000 } })).toContain("rtmps.port");
  });

  it("reports unreadable and malformed files as ConfigError", () => {
    expect(() => loadConfig(join(dir, "nope.json"))).toThrow(ConfigError);
    const p = join(dir, "bad.json");
    writeFileSync(p, "{not json");
    expect(() => loadConfig(p)).toThrow(ConfigError);
  });

  describe("P7 credential lists (V1)", () => {
    it("V1: string and array forms of control.secret, metadata.secret and http.shieldSecret parse to lists", () => {
      const one = loadConfig(write({ ...base(), http: { shieldSecret: "s1" } }));
      expect(one.control.secret).toEqual(["c"]);
      expect(one.metadata.secret).toEqual(["m"]);
      expect(one.http.shieldSecret).toEqual(["s1"]);
      const many = loadConfig(write({ ...base(), control: { secret: ["c1", "c2"] }, metadata: { secret: ["m1", "m2", "m3"] }, http: { shieldSecret: ["a", "b"] } }));
      expect(many.control.secret).toEqual(["c1", "c2"]);
      expect(many.metadata.secret).toEqual(["m1", "m2", "m3"]);
      expect(many.http.shieldSecret).toEqual(["a", "b"]);
      expect(loadConfig(write({ ...base(), http: { shieldSecret: ["only"] } })).http.shieldSecret).toEqual(["only"]);
    });

    it("V1: [], \"\", an empty-string element and a non-string element are rejected for the three inbound secrets", () => {
      const cases: Array<[string, (v: unknown) => unknown]> = [
        ["control.secret", (v) => ({ ...base(), control: { secret: v } })],
        ["metadata.secret", (v) => ({ ...base(), metadata: { secret: v } })],
        ["http.shieldSecret", (v) => ({ ...base(), http: { shieldSecret: v } })],
      ];
      for (const [name, make] of cases) {
        for (const bad of [[], "", ["ok", ""], ["ok", 1], [null], [["nested"]], 5, {}]) {
          expect(problems(make(bad)), `${name} ${JSON.stringify(bad)}`).toContain(name);
        }
      }
    });

    it("V1: hook.secret stays a single string; an array is rejected", () => {
      expect(loadConfig(write(base())).hook.secret).toBe("s");
      expect(problems({ ...base(), hook: { url: "http://h/x", secret: ["s"] } })).toContain("hook.secret");
    });

    it("V1: invalid JSON gives a ConfigError with the path and without the parser message or any secret next to the syntax error", () => {
      const p = join(dir, "bad-secret.json");
      writeFileSync(p, '{"control":{"secret":["OLD_SECRET","NEW_SECRET",]}}');
      let message = "";
      try {
        loadConfig(p);
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        message = (e as ConfigError).message;
      }
      expect(message).toContain("invalid JSON");
      expect(message).toContain(p);
      expect(message).not.toContain("OLD_SECRET");
      expect(message).not.toContain("NEW_SECRET");
      expect(message).not.toContain("Unexpected token");
    });

    it("an unreadable file keeps the path and the error code", () => {
      const p = join(dir, "nope2.json");
      expect(() => loadConfig(p)).toThrow(/cannot read config file .*nope2\.json: ENOENT/);
    });
  });

  describe("P5 keys", () => {
    it("applies defaults for every new key", () => {
      const c = loadConfig(write(base()));
      expect(c.rtmp.maxConnections).toBe(1000);
      expect("maxStreams" in c.rtmp).toBe(false);
      expect(c.rtmp.maxIngestBitrate).toBe(20000000);
      expect(c.rtmp.ingestBitrateWindowSec).toBe(10);
      expect(c.rtmp.proxyProtocol).toBe(false);
      expect(c.hook.maxConcurrent).toBe(100);
      expect(c.metadata.heartbeatIntervalMs).toBe(5000);
      expect(c.log).toEqual({ level: "info" });
      expect(Object.isFrozen(c.log)).toBe(true);
      expect("rtmps" in c).toBe(false);
    });

    it("accepts explicit valid values", () => {
      const c = loadConfig(
        write({
          ...base(),
          rtmp: { maxConnections: 5, maxStreams: 2, maxIngestBitrate: 0, ingestBitrateWindowSec: 60, proxyProtocol: true },
          rtmps: { certPath: "/c", keyPath: "/k", proxyProtocol: true },
          hook: { ...base().hook, maxConcurrent: 1 },
          metadata: { secret: "m", heartbeatIntervalMs: 100 },
          log: { level: "debug" },
        }),
      );
      expect(c.rtmp).toMatchObject({ maxConnections: 5, maxStreams: 2, maxIngestBitrate: 0, ingestBitrateWindowSec: 60, proxyProtocol: true });
      expect(c.rtmps?.proxyProtocol).toBe(true);
      expect(c.hook.maxConcurrent).toBe(1);
      expect(c.metadata.heartbeatIntervalMs).toBe(100);
      expect(c.log.level).toBe("debug");
      expect(loadConfig(write({ ...base(), metadata: { secret: "m", heartbeatIntervalMs: 60000 } })).metadata.heartbeatIntervalMs).toBe(60000);
      for (const l of ["info", "warn", "error"]) expect(loadConfig(write({ ...base(), log: { level: l } })).log.level).toBe(l);
    });

    it("rejects out-of-range and wrong-type values", () => {
      const rt = (o: object) => problems({ ...base(), rtmp: o });
      for (const v of [0, -1, 1.5, "1", null]) {
        expect(rt({ maxConnections: v })).toContain("rtmp.maxConnections");
        expect(rt({ maxStreams: v })).toContain("rtmp.maxStreams");
        expect(problems({ ...base(), hook: { ...base().hook, maxConcurrent: v } })).toContain("hook.maxConcurrent");
      }
      for (const v of [-1, 1.5, "1", null]) expect(rt({ maxIngestBitrate: v })).toContain("rtmp.maxIngestBitrate");
      for (const v of [0, 61, 1.5, "10"]) expect(rt({ ingestBitrateWindowSec: v })).toContain("rtmp.ingestBitrateWindowSec");
      for (const v of ["true", 1, null]) {
        expect(rt({ proxyProtocol: v })).toContain("rtmp.proxyProtocol");
        expect(problems({ ...base(), rtmps: { certPath: "/c", keyPath: "/k", proxyProtocol: v } })).toContain("rtmps.proxyProtocol");
      }
      for (const v of [99, 60001, 1.5, "5000"]) {
        expect(problems({ ...base(), metadata: { secret: "m", heartbeatIntervalMs: v } })).toContain("metadata.heartbeatIntervalMs");
      }
      for (const v of ["trace", "INFO", "", 1, null]) expect(problems({ ...base(), log: { level: v } })).toContain("log.level");
      expect(problems({ ...base(), log: { foo: 1 } })).toContain("log.foo: unknown key");
      expect(problems({ ...base(), log: "info" })).toContain("log: must be an object");
    });

    it("rejects http.tls.proxyProtocol as an unknown key", () => {
      expect(problems({ ...base(), http: { tls: { certPath: "/c", keyPath: "/k", proxyProtocol: true } } })).toContain("http.tls.proxyProtocol: unknown key");
    });
  });
});

describe("rtmp timestamp thresholds (P6 V1)", () => {
  const cfg = (rtmp: object, hls: object = {}) => loadConfig(write({ ...base(), rtmp, hls }));
  const bad = (rtmp: object, hls: object = {}) => problems({ ...base(), rtmp, hls });

  it("V1 defaults: tolerance 100; jump = min(5000, maxSegmentDurationSec * 500)", () => {
    expect(cfg({}).rtmp).toMatchObject({ timestampToleranceMs: 100, timestampJumpMs: 5000 });
    expect(cfg({}, { maxSegmentDurationSec: 4 }).rtmp.timestampJumpMs).toBe(2000);
    expect(cfg({}, { maxSegmentDurationSec: 12 }).rtmp.timestampJumpMs).toBe(5000);
    expect(cfg({}, { maxSegmentDurationSec: 10 }).rtmp.timestampJumpMs).toBe(5000);
    expect(cfg({}, { maxSegmentDurationSec: 30 }).rtmp.timestampJumpMs).toBe(5000);
    expect(cfg({}, { maxSegmentDurationSec: 1, segmentTargetMs: 500, partTargetMs: 200 }).rtmp.timestampJumpMs).toBe(500);
  });

  it("V1 explicit values are kept", () => {
    expect(cfg({ timestampToleranceMs: 0, timestampJumpMs: 1 }).rtmp).toMatchObject({ timestampToleranceMs: 0, timestampJumpMs: 1 });
    expect(cfg({ timestampToleranceMs: 1000, timestampJumpMs: 1001 }).rtmp).toMatchObject({ timestampToleranceMs: 1000, timestampJumpMs: 1001 });
    expect(cfg({ timestampJumpMs: 11999 }).rtmp.timestampJumpMs).toBe(11999);
  });

  it("V1 bounds: tolerance integer 0..1000, jump integer >= 1", () => {
    for (const v of [-1, 1001, 1.5, "100"]) expect(bad({ timestampToleranceMs: v })).toContain("rtmp.timestampToleranceMs: must be an integer 0..1000");
    for (const v of [0, -5, 1.5, "5000"]) expect(bad({ timestampJumpMs: v })).toContain("rtmp.timestampJumpMs: must be an integer >= 1");
  });

  it("V1 rejects jump <= tolerance (explicit and via the derived default)", () => {
    expect(bad({ timestampToleranceMs: 200, timestampJumpMs: 200 })).toContain("rtmp.timestampJumpMs: must be > rtmp.timestampToleranceMs");
    expect(bad({ timestampJumpMs: 100 })).toContain("rtmp.timestampJumpMs: must be > rtmp.timestampToleranceMs");
    // derived default 500 (maxSegmentDurationSec 1) <= tolerance 600
    expect(bad({ timestampToleranceMs: 600 }, { maxSegmentDurationSec: 1, segmentTargetMs: 500, partTargetMs: 200 })).toContain("rtmp.timestampJumpMs: must be > rtmp.timestampToleranceMs (default 500 <= 600)");
  });

  it("V1 rejects jump >= maxSegmentDurationSec * 1000", () => {
    expect(bad({ timestampJumpMs: 12000 })).toContain("rtmp.timestampJumpMs: must be < hls.maxSegmentDurationSec * 1000");
    expect(bad({ timestampJumpMs: 4000 }, { maxSegmentDurationSec: 4 })).toContain("rtmp.timestampJumpMs: must be < hls.maxSegmentDurationSec * 1000");
    expect(cfg({ timestampJumpMs: 3999 }, { maxSegmentDurationSec: 4 }).rtmp.timestampJumpMs).toBe(3999);
  });

  it("V1 unknown keys in rtmp are still rejected", () => {
    expect(bad({ timestampJump: 5 })).toContain("rtmp.timestampJump: unknown key");
  });
});
