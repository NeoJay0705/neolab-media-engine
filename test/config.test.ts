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
const base = () => ({ nodeId: "n1", hook: { url: "http://h/x", secret: "s" } });

function problems(obj: unknown): string {
  try {
    loadConfig(write(obj));
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return (e as ConfigError).message;
  }
  throw new Error("expected ConfigError");
}

describe("loadConfig", () => {
  it("loads config.example.json with defaults, frozen", () => {
    const c = loadConfig("config.example.json");
    expect(c).toEqual({
      nodeId: "node-1",
      rtmp: { host: "0.0.0.0", port: 1935, idleTimeoutMs: 10000, startupTimeoutMs: 15000, noMediaTimeoutMs: 10000, maxMessageBytes: 8388608 },
      hook: { url: "http://127.0.0.1:3000/hook", secret: "change-me", timeoutMs: 3000 },
      http: { host: "0.0.0.0", port: 8080 },
      hls: { partTargetMs: 500, segmentTargetMs: 2000, maxSegmentDurationSec: 12, extraWindowSegments: 0, retentionMs: 60000 },
    });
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
    expect(problems({ hook: base().hook })).toContain("nodeId");
    expect(problems({ ...base(), nodeId: "bad id" })).toContain("nodeId");
    expect(problems({ ...base(), nodeId: "a".repeat(65) })).toContain("nodeId");
  });

  it("rejects missing/invalid hook fields", () => {
    expect(problems({ nodeId: "n" })).toMatch(/hook\.url[^]*hook\.secret|hook\.secret[^]*hook\.url/);
    expect(problems({ nodeId: "n", hook: { url: "ftp://x", secret: "s" } })).toContain("hook.url");
    expect(problems({ nodeId: "n", hook: { url: "not a url", secret: "s" } })).toContain("hook.url");
    expect(problems({ nodeId: "n", hook: { url: "http://x", secret: "" } })).toContain("hook.secret");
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
    for (const f of ["nodeId", "rtmp.port", "hook.url", "hook.secret", "extra"]) expect(m).toContain(f);
  });

  it("reports unreadable and malformed files as ConfigError", () => {
    expect(() => loadConfig(join(dir, "nope.json"))).toThrow(ConfigError);
    const p = join(dir, "bad.json");
    writeFileSync(p, "{not json");
    expect(() => loadConfig(p)).toThrow(ConfigError);
  });
});
