import { describe, expect, it } from "vitest";
import { createEngineMetrics, DURATION_BUCKETS } from "../src/metrics/engine.js";
import { escapeLabelValue, Registry } from "../src/metrics/registry.js";
import { parseProm } from "./helpers/prom.js";

describe("V2: exposition", () => {
  it("counter and gauge: HELP/TYPE lines, values, collected samples at scrape time", () => {
    const r = new Registry();
    const c = r.counter("things_total", "Things.");
    let g = 1;
    r.collected("gauge", "level", "Level\nwith \\ newline.", () => [{ value: g }]);
    r.collected("gauge", "none", "No samples.", () => []);
    c.inc();
    c.inc(41);
    expect(r.render()).toBe(
      ["# HELP things_total Things.", "# TYPE things_total counter", "things_total 42", "# HELP level Level\\nwith \\\\ newline.", "# TYPE level gauge", "level 1", "# HELP none No samples.", "# TYPE none gauge", ""].join("\n"),
    );
    g = 2.5;
    const p = parseProm(r.render());
    expect(p.get("level")).toBe(2.5);
    expect(p.families.get("things_total")).toMatchObject({ type: "counter", samples: [{ value: 42 }] });
    expect(p.families.get("none")!.samples).toEqual([]);
  });

  it("histogram: cumulative buckets, +Inf, _sum, _count; values on a bucket edge belong to that bucket", () => {
    const r = new Registry();
    const h = r.histogram("lat_seconds", "Latency.", ["kind"], [0.1, 1, 10]);
    const a = h.labels({ kind: "a" });
    for (const v of [0.05, 0.1, 0.5, 1, 1.0000001, 10, 11, 100]) a.observe(v);
    h.labels({ kind: "b" }).observe(0.2);
    expect(h.labels({ kind: "a" })).not.toBe(a); // a new handle, the same series:
    h.labels({ kind: "a" }).observe(0);
    const p = parseProm(r.render());
    const b = (kind: string, le: string): number | undefined => p.get("lat_seconds_bucket", { kind, le });
    expect(["0.1", "1", "10", "+Inf"].map((le) => b("a", le))).toEqual([3, 5, 7, 9]); // 0, 0.05, 0.1 | +0.5, 1 | +1.0000001, 10 | +11, 100
    expect(p.get("lat_seconds_count", { kind: "a" })).toBe(9);
    expect(p.get("lat_seconds_sum", { kind: "a" })).toBeCloseTo(0.05 + 0.1 + 0.5 + 1 + 1.0000001 + 10 + 11 + 100, 6);
    expect(["0.1", "1", "10", "+Inf"].map((le) => b("b", le))).toEqual([0, 1, 1, 1]);
    expect(p.get("lat_seconds_count", { kind: "b" })).toBe(1);
    expect(p.families.get("lat_seconds")!.type).toBe("histogram");
  });

  it("label value escaping: backslash, quote, newline; the parser reads the original back", () => {
    expect(escapeLabelValue('a\\b"c\nd')).toBe('a\\\\b\\"c\\nd');
    const r = new Registry();
    const nasty = 'x\\y"z\nw {},=#';
    r.collected("gauge", "esc", "Escaping.", () => [{ labels: { v: nasty, w: "" }, value: 1 }]);
    const text = r.render();
    expect(text).toContain('esc{v="x\\\\y\\"z\\nw {},=#",w=""} 1\n');
    expect(parseProm(text).select("esc")[0]!.labels).toEqual({ v: nasty, w: "" });
  });

  it("rejects invalid, duplicate names and bad buckets", () => {
    const r = new Registry();
    expect(() => r.counter("1bad", "x")).toThrow();
    r.counter("ok_total", "x");
    expect(() => r.counter("ok_total", "x")).toThrow();
    expect(() => r.histogram("h", "x", [], [1, 1])).toThrow();
    expect(() => r.histogram("h2", "x", [], [Infinity])).toThrow();
  });

  it("the strict parser rejects malformed text", () => {
    for (const bad of ["x 1", "# TYPE x counter\nx 1\n", "# HELP x h\n# TYPE x counter\nx one\n", "# HELP x h\n# TYPE x counter\nx 1\nx 1\n", '# HELP x h\n# TYPE x gauge\nx{a="\\q"} 1\n', "# HELP x h\n# TYPE x gauge\n\nx 1\n"]) {
      expect(() => parseProm(bad), bad).toThrow();
    }
  });

  it("engine metric set: names, types and labels (§3), parsed strictly", () => {
    let mode: null | "api" | "signal" = null;
    let subs = [{ id: "s1", backlogBytes: 10, queuedMessages: 3, coalescing: true, pendingAgeSeconds: 1.5 }];
    const m = createEngineMetrics({ connections: () => 2, drainMode: () => mode, subscriptions: () => subs, maxStreams: () => 4 });
    m.ingestBytes(100);
    m.ingestBytes(23);
    m.outputBytes(7);
    m.mediaRequest("playlist", 0.003);
    m.mediaRequest("other", 20);
    m.controlRequest(0.5);
    m.admission("allowed", 0.003);
    m.admission("allowed", 0.2);
    m.admission("capacity");
    m.tcpRejected();
    m.eventsDropped(3);
    m.eventDeliveryFailed();
    m.connectionClosed("disconnected");
    m.connectionClosed("disconnected");
    m.httpResponse("media", 503);
    m.httpResponse("control", 401);
    m.httpResponse("control", 401);
    m.configReload("failure");
    const p = parseProm(m.registry.render());
    expect([...p.families].map(([n, f]) => `${n}:${f.type}`)).toEqual([
      "engine_rtmp_connections:gauge",
      "engine_ingest_bytes_total:counter",
      "engine_output_bytes_total:counter",
      "engine_http_request_duration_seconds:histogram",
      "engine_admissions_total:counter",
      "engine_hook_duration_seconds:histogram",
      "engine_rtmp_max_streams:gauge",
      "engine_rtmp_tcp_rejected_total:counter",
      "engine_events_dropped_total:counter",
      "engine_event_delivery_failures_total:counter",
      "engine_connections_closed_total:counter",
      "engine_http_responses_total:counter",
      "engine_config_reloads_total:counter",
      "engine_transcode_encoders_in_use:gauge",
      "engine_transcode_encoders_limit:gauge",
      "engine_transcoder_failures_total:counter",
      "engine_transcoder_restarts_total:counter",
      "engine_recording_segments_dropped_total:counter",
      "engine_recording_upload_failures_total:counter",
      "engine_recording_buffer_bytes:gauge",
      "engine_recording_buffer_limit_bytes:gauge",
      "engine_event_loop_active_seconds_total:counter",
      "engine_event_loop_idle_seconds_total:counter",
      "engine_process_cpu_seconds_total:counter",
      "engine_memory_bytes:gauge",
      "engine_draining:gauge",
      "engine_metadata_subscription_backlog_bytes:gauge",
      "engine_metadata_subscription_queued_messages:gauge",
      "engine_metadata_subscription_coalescing:gauge",
      "engine_metadata_subscription_pending_age_seconds:gauge",
    ]);
    expect(p.get("engine_rtmp_connections")).toBe(2);
    expect(p.get("engine_admissions_total", { result: "allowed" })).toBe(2);
    expect(p.get("engine_admissions_total", { result: "capacity" })).toBe(1);
    expect(p.get("engine_hook_duration_seconds_count")).toBe(2); // the pre-hook rejection has no duration
    expect(p.select("engine_hook_duration_seconds_bucket").map((s) => s.labels.le)).toEqual([...DURATION_BUCKETS.map(String), "+Inf"]);
    expect(p.get("engine_rtmp_max_streams")).toBe(4);
    expect(p.get("engine_rtmp_tcp_rejected_total")).toBe(1);
    expect(p.get("engine_events_dropped_total")).toBe(3);
    expect(p.get("engine_event_delivery_failures_total")).toBe(1);
    expect(p.get("engine_connections_closed_total", { reason: "disconnected" })).toBe(2);
    expect(p.get("engine_http_responses_total", { listener: "media", code: "503" })).toBe(1);
    expect(p.get("engine_http_responses_total", { listener: "control", code: "401" })).toBe(2);
    expect(p.get("engine_config_reloads_total", { result: "failure" })).toBe(1);
    expect(p.get("engine_config_reloads_total", { result: "success" })).toBe(0);
    expect(parseProm(createEngineMetrics({ connections: () => 0, drainMode: () => null, subscriptions: () => [] }).registry.render()).select("engine_rtmp_max_streams")).toEqual([]);
    expect(p.get("engine_ingest_bytes_total")).toBe(123);
    expect(p.get("engine_output_bytes_total")).toBe(7);
    const d = "engine_http_request_duration_seconds";
    expect(p.get(`${d}_count`, { listener: "media", kind: "playlist" })).toBe(1);
    expect(p.get(`${d}_bucket`, { listener: "media", kind: "playlist", le: "0.005" })).toBe(1);
    expect(p.get(`${d}_bucket`, { listener: "media", kind: "playlist", le: "0.001" })).toBe(0);
    expect(p.get(`${d}_bucket`, { listener: "media", kind: "other", le: "10" })).toBe(0);
    expect(p.get(`${d}_bucket`, { listener: "media", kind: "other", le: "+Inf" })).toBe(1);
    expect(p.get(`${d}_count`, { listener: "control", kind: "api" })).toBe(1);
    expect(p.select(`${d}_bucket`, { listener: "control", kind: "api" }).map((s) => s.labels.le)).toEqual([...DURATION_BUCKETS.map(String), "+Inf"]);
    expect(p.select(`${d}_count`).map((s) => `${s.labels.listener}/${s.labels.kind}`).sort()).toEqual(["control/api", "media/blocking_playlist", "media/media", "media/other", "media/playlist"]);
    expect(p.select("engine_memory_bytes").map((s) => s.labels.type)).toEqual(["rss", "heap_used", "heap_total", "external", "array_buffers"]);
    expect(p.select("engine_draining").map((s) => `${s.labels.mode}=${s.value}`)).toEqual(["none=1", "api=0", "signal=0"]);
    mode = "signal";
    expect(parseProm(m.registry.render()).select("engine_draining").map((s) => `${s.labels.mode}=${s.value}`)).toEqual(["none=0", "api=0", "signal=1"]);
    expect(p.get("engine_metadata_subscription_backlog_bytes", { subscription: "s1" })).toBe(10);
    expect(p.get("engine_metadata_subscription_queued_messages", { subscription: "s1" })).toBe(3);
    expect(p.get("engine_metadata_subscription_coalescing", { subscription: "s1" })).toBe(1);
    expect(p.get("engine_metadata_subscription_pending_age_seconds", { subscription: "s1" })).toBe(1.5);
    subs = [];
    expect(parseProm(m.registry.render()).select("engine_metadata_subscription_coalescing")).toEqual([]);
  });
});
