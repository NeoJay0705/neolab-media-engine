# Media Engine Core — Requirements

Status: CONFIRMED after read-only review (round 1). The open choices (F3 opaque `streamId`, F4 both tracks required, F5 close on keyframe interval over the maximum, §14 phasing) were decided from requirement first principles at the user's delegation. Delivery is split into phases (§14). Each phase gets its own design and tasks documents with the prefix `media-engine-core_P<n>-<name>_`.
Source: the user's private streaming-protocol survey and the requirement discussion. Survey proposals are not requirements unless listed here.

## 1. Goal and scope

A public, open-source live media engine written in TypeScript on Node.js. It acts as the **Origin** only: it accepts encoder ingest, packages LL-HLS without transcoding, and exposes control, event and metadata interfaces to private services.

The following systems are private and outside this repository: backend, playlist server, Shield, CDN, service registry and autoscaler.

```text
OBS ──RTMP(S)──► L4 LB ──► media engine ×N (this repo, Origin only)
viewer ──► CDN ──► Shield (request coalescing, stream→engine routing) ──► engine HTTP output
playlist server ──subscribe──► engine metadata stream
engine ──admission hook / lifecycle events──► backend ──control API──► engine
```

- There is no Edge mode. The CDN handles scale-out, and the Shield handles request coalescing in front of the engines.
- License: MIT or Apache-2.0 (final choice made before the first public commit). Code must not be copied from projects whose license is incompatible (for example, AGPL OvenMediaEngine). Dependency licenses must be compatible.

## 2. Roles and identities

- R2.1 The backend is the only authority for business decisions. Because the system is distributed, only the backend can make atomic decisions such as admission, duplicate rejection versus reconnect takeover, session identity across reconnects, and business maximum duration. The engine supplies facts and faithfully executes the backend's decisions.
- R2.2 The engine knows **connections**, not sessions.
  - A unique, never-reused `connectionId` is assigned when an RTMP publish command is received, before the admission hook is called.
  - The admission hook response returns an opaque `streamId`. The engine attaches it to that connection's events and metadata. Joining connections into one live session (`sessionId`, grace period, playlist stitching) is done by the private services.
- R2.3 Every engine process has a `nodeId` (configured, stable) and a `bootId` (new on every start). Private services use them to detect restarts and fence stale state.

## 3. Ingest

- R3.1 RTMP publish from OBS-compatible encoders. **Both** H.264 video and AAC audio are required, passed through without transcoding.
- R3.2 RTMPS (TLS) is supported and enabled or disabled by configuration, with certificate paths from configuration.
- R3.3 Unsupported codecs or malformed streams close the connection with reason `protocol_error`.
- R3.4 Mid-stream encoder parameter changes (for example, resolution or codec config) produce a new init segment and a discontinuity point in the output and metadata. They must not corrupt the output.
- R3.5 Timeouts (all configurable):
  - A TCP connection idle before a publish command is closed silently; no `connectionId` has been assigned.
  - An admitted connection that does not become `ready` (R6.1) within the startup timeout is closed with reason `timeout`.
  - A connection that receives no media for the no-media timeout is closed with reason `timeout`. This covers half-open TCP connections.
- R3.6 RTMP has no reconnect concept. An encoder reconnect is a new connection with a new `connectionId`. The stream key and source address are not reliable connection identities.

## 4. Admission

- R4.1 On publish, the engine calls the backend admission hook before accepting media. The call carries a configured shared credential, so the backend can authenticate the engine. The hook is the only admission path; there is no static-key mode.
- R4.2 The hook request contains at least: `connectionId`, `nodeId`, `bootId`, app/stream key, and source address.
- R4.3 If the hook is unreachable, times out or returns an invalid response, the publish is denied (fail closed).
- R4.4 Duplicate publish versus reconnect is decided by the backend. For that decision, the engine provides on request the state of any existing connection on that node, including its last media receive time. On the backend's instruction, the engine terminates the old connection by `connectionId`. The old connection may be on another engine node, so the backend must be able to query and terminate it there.
- R4.5 Until it is terminated, an old connection writes only to its own connection-scoped output and metadata. It must never mix into, terminate or change a newer connection.
- R4.6 The hook response reserves a transcoding field: a list of lower renditions requested by the business. In the MVP, a non-empty request denies the publish explicitly, with `closed` reason `rejected`; it must not be silently ignored.
- R4.7 The repository ships an example hook service. It is used for tests, load tests and demos only.

## 5. Playback output (to the Shield)

- R5.1 LL-HLS output: fMP4/CMAF partial segments, blocking playlist reload (`_HLS_msn` / `_HLS_part`), preload hints and a sliding window.
  - Part duration and window size are configurable.
  - Without transcoding, segments must start on encoder keyframes. The segment duration is a target: a segment closes at the first keyframe after the target is reached.
  - `INDEPENDENT=YES` is set only on parts that start with a keyframe.
  - A configurable maximum segment duration defines `EXT-X-TARGETDURATION`. A keyframe interval that exceeds it closes the connection with reason `protocol_error`.
- R5.2 Output paths are connection-scoped and never reused, so CDN or Shield caches never mix reconnects.
- R5.3 Engine-emitted HTTP behavior:
  - Segments, parts and init segments are immutable.
  - Playlists have short cache lifetimes.
  - A request for an announced part, or a blocking reload, is held until the part exists.
  - If the connection closes, held requests are released immediately: playlist requests get the final playlist with `#EXT-X-ENDLIST`, and part requests get a non-cacheable error (`Cache-Control: no-store`). A hold timeout also returns a non-cacheable error.
- R5.4 The engine emits connection-scoped **relative** paths, with no external host or scheme, in metadata and in playlists.
- R5.5 The engine performs no viewer authorization. Media output is reachable only by the Shield, through network restriction plus a shared credential. Checking the credential is configurable (enabled in production, optional for standalone debugging).
- R5.6 HTTP output TLS is enabled or disabled by configuration.
- R5.7 The engine also serves its own per-connection playlist, for standalone use and debugging.
- R5.8 After a connection closes, its output stays readable for a configurable retention time and is then removed.

## 6. Lifecycle events (engine → backend)

- R6.1 Events, each carrying `nodeId`, `bootId`, a sequence number strictly monotonic per `(nodeId, bootId)` and a timestamp. Connection events also carry `connectionId` and, when known, `streamId`.

| Event | Meaning |
|---|---|
| `node_up` | The engine started; includes its endpoints (playback output, metadata, control API) |
| `ready` | Playable: audio and video codec config are received, the first keyframe has arrived and the first part is produced |
| `stalled` / `recovered` | After `ready`, no media for the configured stall time (shorter than the no-media timeout in R3.5) / media resumes |
| `closed` | Includes a reason: `unpublished` (encoder sent unpublish/deleteStream), `disconnected` (TCP closed or reset without unpublish), `timeout`, `terminated` (control API), `rejected` (hook denial, hook failure or R4.6), `protocol_error`, `max_duration`, `shutdown` (drain wait expired) |

- R6.2 Events are pushed with retries through a bounded buffer. When the buffer overflows, the oldest events are dropped. The backend detects gaps through the sequence number and reconciles by listing connections (R8.1). There is no event replay endpoint.
- R6.3 The engine reports facts only. Business states such as LIVE, INTERRUPTED and grace are derived by the backend.

## 7. Metadata stream (engine → playlist server)

- R7.1 The playlist server initiates the subscription. Each pair of playlist-server instance and engine uses one connection that multiplexes all subscribed streams.
- R7.2 A subscription filters either by an explicit set of `streamId`s or by a hash shard of `streamId` (k of n). Changing the filter means re-subscribing. Adding or removing playlist-server instances is handled by the playlist server (private).
- R7.3 The metadata is sufficient to build valid LL-HLS playlists without reading media. It includes:
  - `nodeId`, `bootId`, `connectionId`, `streamId`
  - segment and part sequence numbers and durations
  - the independent flag
  - relative URIs, plus the init segment URI and version
  - the next-part preload hint
  - part target and target duration
  - codec string, resolution and bitrate
  - program date time
  - discontinuity markers
  - the oldest available sequence (sliding-window eviction)
  - an explicit connection-closed notification
- R7.4 Messages are batched. A batch is sent when it reaches N messages or waits T ms, whichever comes first. N and T are configurable; provisional defaults are finalized by load-test measurements (§10).
- R7.5 Slow consumers: engine memory per subscription is bounded.
  - When the backlog exceeds a threshold, the engine stops queueing individual messages and only marks which streams are dirty. When the backlog drains, it sends each dirty stream's latest snapshot (the recent playlist window).
  - Connection-closed notifications are never lost through this coalescing.
  - The engine disconnects a subscription only if it makes no progress for a configured time.
- R7.6 On (re)subscription, the engine first sends a snapshot of the current state of the subscribed streams, then incremental updates. A per-connection monotonic version makes the snapshot-to-incremental transition gap-free.

## 8. Control API (backend → engine)

- R8.1 The backend can list connections, query one connection's state (including last media receive time and readiness), terminate a connection by `connectionId`, and enter or leave draining.
- R8.2 The control API and the metadata subscription require authentication. They are reachable by the private services, not by viewers.

## 9. Restart, draining and resource limits

- R9.1 The engine never force-closes streams to save resources. The business maximum duration (for example, a 24 h default, with special identities negotiated separately) is enforced by the backend through the control API.
- R9.2 Safety cap: the engine has a configurable maximum connection duration as a last line of defense when the backend is unreachable. The default is 48 h; when the cap is reached, the connection closes with reason `max_duration`.
- R9.3 Draining: in this mode the engine rejects new publishes **before** calling the admission hook, while existing ingest and playback output continue.
  - Readiness and liveness are separate health endpoints. Readiness reports not-ready while draining, so the L4 LB stops assigning new publishes.
- R9.4 The two ways to drain behave differently:
  - Control API draining keeps the process running until the backend leaves draining.
  - SIGTERM draining exits once the connection count reaches zero, or when the configurable maximum drain wait expires (unlimited by default). On expiry, remaining connections close with reason `shutdown`.
  - Before exiting, pending events and metadata are flushed within a bounded time.
  - Deployments must configure a matching orchestrator termination grace period.
- R9.5 A crash loses all in-memory connection state, and no state is persisted. Recovery relies on encoder reconnect plus `bootId` fencing by private services.
- R9.6 A draining engine stays subscribable and queryable until its connection count reaches zero. A reconnect may land on another engine; the private services must handle a stream moving between engines.

## 10. Observability and load testing

- R10.1 Metrics:
  - connection count
  - ingest and output bitrate
  - request latency
  - event-loop utilization (ELU)
  - memory
  - draining state
  - lag per metadata subscriber

  The service registry and the autoscaler themselves are private.
- R10.2 The repository includes load-test tools:
  - a multi-stream synthetic RTMP publisher (using FFmpeg)
  - an HLS viewer request generator that exercises blocking reloads and preload hints
  - a measurement of the batch N/T trade-off (added latency versus CPU and message rate)
- R10.3 Capacity is not fixed in advance; it is measured per hardware after development. The design keeps streams independent, so that later sharding across workers or processes is possible.
- R10.4 Metrics exposure (confirmed for P4): Prometheus text format at `GET /metrics` on a dedicated `metrics` listener with configurable host and port (default `0.0.0.0:9464`), enabled by default, without authentication. It is for the internal network only and must not be exposed publicly.
- R10.5 Measurement method (confirmed for P4):
  - Only the engine side is measured. Consumer throughput (playlist server, backend) is measured later by each private service.
  - Hardware: one development machine. The engine process is pinned to 1 dedicated core (`taskset`, whole process, no worker pool); the load tools run on other cores. The result is the capacity of one engine process on one core.
  - Load per stream: one RTMP publish of 1080p60, 6 Mbps H.264 with a 2 s keyframe interval plus AAC, encoded once and pushed with stream copy; one viewer that models a Shield (blocking playlist reload and preload-hint part requests); one metadata subscriber that subscribes to all streams and only counts.
  - Capacity: the stream count is increased in steps until saturation, defined as ELU > 0.8, a viewer part lateness p99 > 500 ms, or a failed stream (dropped publish, viewer error, or ingest below 90 % of the published rate) (lateness = part arrival time minus its expected time on the real-time schedule; a blocking reload's response time is not used because it includes the normal wait for the next part). A basic figure first; steps and thresholds are tool parameters.
  - N/T: measured at T ∈ {1, 5, 20, 50, 100} ms. The default T is the smallest T whose ELU exceeds that of T = 100 ms by at most 5 percentage points; the default N is 2 × the largest batch observed at that T near capacity, rounded up to a multiple of 100 (at most 10000), so that T decides when a batch is sent.
  - A CPU profile of the engine is recorded at saturation.
  - The report states the machine, the stream specification, the limits (load tools on the same host, loopback network, consumers not measured) and how to rerun.

## 11. Deferred (not in MVP)

- Transcoding / ABR. When implemented: the source rendition is passed through as the top rendition, lower renditions come from the hook response, and renditions higher than the source are never produced. The source resolution is unknown at hook time, so the ladder is filtered once the resolution is known.
- E-RTMP, SRT, WHIP.
- Recording and DVR.
- Stall detection by media timestamps advancing slower than wall-clock time.

## 12. Out of engine scope (private services)

- Viewer authorization: the playlist server and CDN token checks.
- Session stitching across reconnects (`DISCONTINUITY`, continuous media sequence).
- The business 24 h maximum duration.
- The stream→engine routing table (Shield / backend).
- CDN/Shield cache-key configuration.
- The service registry and the autoscaler.
- How the playlist server scales its consumption capacity.

## 13. Facts to verify during design

Verified; results are in `media-engine-core_external-facts.md`.

- Whether OBS sends `FCUnpublish` / `deleteStream` on normal stop, its reconnect timing, its behavior with a half-open connection, and its default keyframe interval (relevant to R5.1).
- Node.js capabilities used by the design (for example, `http2`, `tls`, `net` `reusePort`, `worker_threads` constraints). A `net.Socket` cannot be transferred to a worker thread; this was verified on Node v22.

## 14. Delivery phases

Each phase is designed, implemented, reviewed and accepted before the next phase starts.

| Phase | Requirements | Acceptance focus |
|---|---|---|
| P1 ingest-llhls | R2.2, R2.3, R3 (except R3.2), R4.1–R4.3, R4.5 (output isolation), R4.6, R4.7, R5 (except R5.5, R5.6). Close reasons are classified and logged only | A synthetic FFmpeg RTMP stream plays end to end through hls.js. Automated tests cover fail-closed admission, transcoding denial, cache headers, blocking reload and preload-hint holding, release on close, discontinuity and keyframe-aligned segmentation |
| P2 lifecycle-control | R6, R8 (control API auth), R4.4, R4.5 (takeover), R9, R3.2, R5.5, R5.6 | A test backend (extending the R4.7 hook) receives events and calls the control API. Two engine instances verify cross-node takeover, event retries and gap reconciliation, and both draining modes |
| P3 metadata-stream | R7, R8.2 (metadata auth), R9.6 (subscribable while draining), R3.4 / R4.5 / R5.4 in metadata | A minimal test playlist builder consumes only metadata and serves an LL-HLS playlist that hls.js plays. N/T use provisional defaults |
| P4 observability-loadtest | R10 (including R10.4, R10.5); finalizes the N/T defaults | Load tools run reproducibly. A measurement report gives the N/T recommendation and per-hardware capacity |
