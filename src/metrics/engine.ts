import { performance } from "node:perf_hooks";
import type { DrainMode } from "../control/server.js";
import type { AdmissionResult } from "../rtmp/connection.js";
import type { CloseReason } from "../rtmp/sink.js";
import { Registry, type Counter, type Histogram, type Sample } from "./registry.js";

/** The engine's metric set (P4 design §3). Counters and the histogram are pushed on the hot path, everything else is read at scrape time. */

export type MediaKind = "playlist" | "blocking_playlist" | "media" | "other";

/** Seconds; held requests include the hold time. */
export const DURATION_BUCKETS: readonly number[] = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** Live state of one metadata subscription, read at scrape time. */
export interface SubscriptionMetrics {
  readonly id: string;
  readonly backlogBytes: number;
  readonly queuedMessages: number;
  readonly coalescing: boolean;
  readonly pendingAgeSeconds: number;
}

export interface EngineMetricSources {
  connections(): number;
  drainMode(): DrainMode;
  subscriptions(): Iterable<SubscriptionMetrics>;
  /** `rtmp.maxStreams`; undefined (or absent) when unlimited: the gauge then has no sample. */
  maxStreams?(): number | undefined;
  /** P9 (R10.6): transcoding capacity in use and its effective limit (0 while the encoder is unusable). Absent: both gauges read 0. */
  transcode?: { inUse(): number; limit(): number };
  /** P10 (R10.6): recording buffer bytes in use and the configured limit. Absent (recording disabled): both gauges read 0. */
  recording?: { bufferBytes(): number; limitBytes(): number };
}

export interface EngineMetrics {
  readonly registry: Registry;
  /** Bytes of one RTMP/RTMPS socket `data` event. */
  readonly ingestBytes: (n: number) => void;
  /** Body bytes of one successful media response. */
  readonly outputBytes: (n: number) => void;
  /** Duration in seconds of one media-listener request. */
  readonly mediaRequest: (kind: MediaKind, seconds: number) => void;
  /** Duration in seconds of one control-listener request (not the subscribe route). */
  readonly controlRequest: (seconds: number) => void;
  /** An admission outcome was applied (P5 design §6); `seconds` is the hook call duration, absent for pre-hook rejections. */
  readonly admission: (result: AdmissionResult, seconds?: number) => void;
  /** A TCP connection was closed at accept because of `rtmp.maxConnections`. */
  readonly tcpRejected: () => void;
  /** `n` lifecycle events were dropped by the sender's buffer. */
  readonly eventsDropped: (n: number) => void;
  /** One failed event delivery attempt. */
  readonly eventDeliveryFailed: () => void;
  /** A connection that had a connectionId closed. */
  readonly connectionClosed: (reason: CloseReason) => void;
  /** A response with headers sent finished or closed (not for /health/live and /health/ready). */
  readonly httpResponse: (listener: "media" | "control", code: number) => void;
  /** One configuration reload finished (P7 design D10). */
  readonly configReload: (result: "success" | "failure") => void;
  /** A transcoder session failed (P9 design §5; incremented by T8). */
  readonly transcoderFailure: () => void;
  /** A transcoder session was restarted (P9 design §5; incremented by T8). */
  readonly transcoderRestart: () => void;
  /** A recorded segment was dropped (P10 §4). */
  readonly recordingSegmentDropped: () => void;
  /** One failed recording upload attempt, media or index (P10 §4). */
  readonly recordingUploadFailure: () => void;
}

const MEMORY_TYPES = { rss: "rss", heap_used: "heapUsed", heap_total: "heapTotal", external: "external", array_buffers: "arrayBuffers" } as const;
const DRAIN_MODES = ["none", "api", "signal"] as const;

export function createEngineMetrics(src: EngineMetricSources): EngineMetrics {
  const registry = new Registry();
  const one = (value: number): Sample[] => [{ value }];

  registry.collected("gauge", "engine_rtmp_connections", "Registered RTMP/RTMPS connections.", () => one(src.connections()));
  const ingest: Counter = registry.counter("engine_ingest_bytes_total", "Bytes read from RTMP/RTMPS sockets.");
  const output: Counter = registry.counter("engine_output_bytes_total", "Body bytes of successful media responses.");

  const duration: Histogram = registry.histogram("engine_http_request_duration_seconds", "HTTP request duration from the request event to the response finish or close.", ["listener", "kind"], DURATION_BUCKETS);
  const media = {
    playlist: duration.labels({ listener: "media", kind: "playlist" }),
    blocking_playlist: duration.labels({ listener: "media", kind: "blocking_playlist" }),
    media: duration.labels({ listener: "media", kind: "media" }),
    other: duration.labels({ listener: "media", kind: "other" }),
  } satisfies Record<MediaKind, { observe(v: number): void }>;
  const api = duration.labels({ listener: "control", kind: "api" });

  const admissions = new Map<string, number>();
  registry.collected("counter", "engine_admissions_total", "Admission outcomes by result.", () => [...admissions].map(([result, value]) => ({ labels: { result }, value })));
  const hookDuration = registry.histogram("engine_hook_duration_seconds", "Admission hook call duration, for calls whose outcome was applied.", [], DURATION_BUCKETS).labels({});
  registry.collected("gauge", "engine_rtmp_max_streams", "Configured rtmp.maxStreams (no sample when unlimited).", () => {
    const max = src.maxStreams?.();
    return max === undefined ? [] : one(max);
  });
  const tcpRejected: Counter = registry.counter("engine_rtmp_tcp_rejected_total", "TCP connections closed at accept because of rtmp.maxConnections.");
  const eventsDropped: Counter = registry.counter("engine_events_dropped_total", "Lifecycle events dropped by the sender buffer.");
  const deliveryFailures: Counter = registry.counter("engine_event_delivery_failures_total", "Failed lifecycle event delivery attempts.");
  const closedByReason = new Map<string, number>();
  registry.collected("counter", "engine_connections_closed_total", "Closed RTMP connections that had a connectionId, by close reason.", () => [...closedByReason].map(([reason, value]) => ({ labels: { reason }, value })));
  const responses = new Map<string, { listener: string; code: string; value: number }>();
  registry.collected("counter", "engine_http_responses_total", "HTTP responses by listener and status code (health endpoints excluded).", () => [...responses.values()].map((r) => ({ labels: { listener: r.listener, code: r.code }, value: r.value })));
  const reloads = new Map<string, number>([["success", 0], ["failure", 0]]);
  registry.collected("counter", "engine_config_reloads_total", "Configuration reloads (SIGHUP) by result.", () => [...reloads].map(([result, value]) => ({ labels: { result }, value })));
  registry.collected("gauge", "engine_transcode_encoders_in_use", "Transcoding encoders (D20 units) held by connections.", () => one(src.transcode?.inUse() ?? 0));
  registry.collected("gauge", "engine_transcode_encoders_limit", "Effective transcoding encoder limit (0 for encoder none or while the encoder probe fails).", () => one(src.transcode?.limit() ?? 0));
  const transcoderFailures: Counter = registry.counter("engine_transcoder_failures_total", "Transcoder session failures.");
  const transcoderRestarts: Counter = registry.counter("engine_transcoder_restarts_total", "Transcoder session restarts.");
  const recordingDropped: Counter = registry.counter("engine_recording_segments_dropped_total", "Recorded segments dropped (retry limit, memory limit or shutdown).");
  const recordingFailures: Counter = registry.counter("engine_recording_upload_failures_total", "Failed recording upload attempts (media and index objects).");
  registry.collected("gauge", "engine_recording_buffer_bytes", "Bytes held in memory for recording uploads (0 when recording is disabled).", () => one(src.recording?.bufferBytes() ?? 0));
  registry.collected("gauge", "engine_recording_buffer_limit_bytes", "Configured recording.maxBufferBytes (0 when recording is disabled).", () => one(src.recording?.limitBytes() ?? 0));
  const bump = (m: Map<string, number>, k: string): void => void m.set(k, (m.get(k) ?? 0) + 1);

  registry.collected("counter", "engine_event_loop_active_seconds_total", "Event loop active time.", () => one(performance.eventLoopUtilization().active / 1000));
  registry.collected("counter", "engine_event_loop_idle_seconds_total", "Event loop idle time.", () => one(performance.eventLoopUtilization().idle / 1000));
  registry.collected("counter", "engine_process_cpu_seconds_total", "Process user + system CPU time.", () => {
    const u = process.cpuUsage();
    return one((u.user + u.system) / 1e6);
  });
  registry.collected("gauge", "engine_memory_bytes", "Process memory by type.", () => {
    const m = process.memoryUsage();
    return Object.entries(MEMORY_TYPES).map(([type, key]) => ({ labels: { type }, value: m[key] }));
  });
  registry.collected("gauge", "engine_draining", "Draining mode (one series is 1).", () => {
    const mode = src.drainMode() ?? "none";
    return DRAIN_MODES.map((m) => ({ labels: { mode: m }, value: m === mode ? 1 : 0 }));
  });

  const perSub = (name: string, help: string, value: (s: SubscriptionMetrics) => number): void =>
    registry.collected("gauge", name, help, () => [...src.subscriptions()].map((s) => ({ labels: { subscription: s.id }, value: value(s) })));
  perSub("engine_metadata_subscription_backlog_bytes", "Bytes buffered in the response of a metadata subscription.", (s) => s.backlogBytes);
  perSub("engine_metadata_subscription_queued_messages", "Messages queued, dirty or pending close for a metadata subscription.", (s) => s.queuedMessages);
  perSub("engine_metadata_subscription_coalescing", "1 while the metadata subscription coalesces.", (s) => (s.coalescing ? 1 : 0));
  perSub("engine_metadata_subscription_pending_age_seconds", "Age of the oldest pending update of a metadata subscription.", (s) => s.pendingAgeSeconds);

  return {
    registry,
    ingestBytes: (n) => ingest.inc(n),
    outputBytes: (n) => output.inc(n),
    mediaRequest: (kind, seconds) => media[kind].observe(seconds),
    controlRequest: (seconds) => api.observe(seconds),
    admission: (result, seconds) => {
      bump(admissions, result);
      if (seconds !== undefined) hookDuration.observe(seconds);
    },
    tcpRejected: () => tcpRejected.inc(),
    eventsDropped: (n) => eventsDropped.inc(n),
    eventDeliveryFailed: () => deliveryFailures.inc(),
    connectionClosed: (reason) => bump(closedByReason, reason),
    configReload: (result) => bump(reloads, result),
    transcoderFailure: () => transcoderFailures.inc(),
    transcoderRestart: () => transcoderRestarts.inc(),
    recordingSegmentDropped: () => recordingDropped.inc(),
    recordingUploadFailure: () => recordingFailures.inc(),
    httpResponse: (listener, code) => {
      const k = `${listener} ${code}`;
      const r = responses.get(k);
      if (r === undefined) responses.set(k, { listener, code: String(code), value: 1 });
      else r.value++;
    },
  };
}
