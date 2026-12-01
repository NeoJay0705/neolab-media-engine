# Media Engine Core — Requirements

Status: CONFIRMED after read-only review (round 1). The open choices (F3 opaque `streamId`, F4 both tracks required, F5 close on keyframe interval over the maximum, §14 phasing) were decided from requirement first principles at the user's delegation. Delivery is split into phases (§14). P5 requirements (marked "(P5)") were confirmed by the user after P4 and revised after a read-only review (round 1). P6 and P7 requirements (marked "(P6)", "(P7)") are proposed after P5 from the §11.2 groups 4–7 evaluation (§11.3), revised after a read-only review (round 1) and confirmed by the user. P9 requirements (marked "(P9)", D1 transcoding / ABR together with D2 E-RTMP) were defined with the user from the evaluation in §11.4 and confirmed by the user. P10 requirements (marked "(P10)", D4 recording and DVR) were defined with the user from the evaluation in §11.5, revised after a read-only review (round 1) and confirmed by the user. P11 requirements (§15, packaging and CI, for use by private services in a separate repository) were defined with the user and confirmed by the user. Each phase gets its own design and tasks documents with the prefix `media-engine-core_P<n>-<name>_`.
Source: the user's private streaming-protocol survey and the requirement discussion. Survey proposals are not requirements unless listed here.

## 1. Goal and scope

A public, open-source live media engine written in TypeScript on Node.js. It acts as the **Origin** only: it accepts encoder ingest, packages LL-HLS with the source passed through (P9: plus lower renditions transcoded by an external FFmpeg process, R5.9–R5.15), and exposes control, event and metadata interfaces to private services.

The following systems are private and outside this repository: backend, playlist server, Shield, CDN, service registry and autoscaler.

```text
OBS ──RTMP(S)──► L4 LB ──► media engine ×N (this repo, Origin only)
viewer ──► CDN ──► Shield (request coalescing, stream→engine routing) ──► engine HTTP output
playlist server ──subscribe──► engine metadata stream
engine ──admission hook / lifecycle events──► backend ──control API──► engine
```

- There is no Edge mode. The CDN handles scale-out, and the Shield handles request coalescing in front of the engines.
- License: Apache-2.0 (`LICENSE`). Code must not be copied from projects whose license is incompatible (for example, AGPL OvenMediaEngine). Dependency licenses must be compatible.

## 2. Roles and identities

- R2.1 The backend is the only authority for business decisions. Because the system is distributed, only the backend can make atomic decisions such as admission, duplicate rejection versus reconnect takeover, session identity across reconnects, and business maximum duration. The engine supplies facts and faithfully executes the backend's decisions.
- R2.2 The engine knows **connections**, not sessions.
  - A unique, never-reused `connectionId` is assigned when an RTMP publish command is received, before the admission hook is called.
  - The admission hook response returns an opaque `streamId`. The engine attaches it to that connection's events and metadata. Joining connections into one live session (`sessionId`, grace period, playlist stitching) is done by the private services.
- R2.3 Every engine process has a `nodeId` (configured, stable) and a `bootId` (new on every start). Private services use them to detect restarts and fence stale state.

## 3. Ingest

- R3.1 RTMP publish from OBS-compatible encoders. **Both** H.264 video and AAC audio are required, passed through without transcoding. (P9) R3.17–R3.21 extend the accepted video and audio codecs; the source video is still passed through.
- R3.2 RTMPS (TLS) is supported and enabled or disabled by configuration, with certificate paths from configuration.
- R3.3 Unsupported codecs or malformed streams close the connection with reason `protocol_error`.
- R3.4 Mid-stream encoder parameter changes (for example, resolution or codec config) produce a new init segment and a discontinuity point in the output and metadata. They must not corrupt the output.
- R3.5 Timeouts (all configurable):
  - A TCP connection idle before a publish command is closed silently; no `connectionId` has been assigned.
  - An admitted connection that does not become `ready` (R6.1) within the startup timeout is closed with reason `timeout`.
  - A connection that receives no media for the no-media timeout is closed with reason `timeout`. This covers half-open TCP connections.
- R3.6 RTMP has no reconnect concept. An encoder reconnect is a new connection with a new `connectionId`. The stream key and source address are not reliable connection identities.
- R3.7 (P5) Capacity limits, all configurable:
  - Maximum open RTMP/RTMPS TCP connections, combined across both listeners, counted from TCP accept until socket close (PROXY header read, TLS handshake, pre-publish, admitting and admitted; default 1000). A new TCP connection over the limit is closed at once; no `connectionId` is assigned and no event is sent.
  - Maximum streams: connections that have a `connectionId` and are not closed, that is, admitting or admitted (default unlimited). A publish over the limit is rejected **before** the admission hook, with `closed` reason `rejected`.
  - Maximum concurrent admission hook calls (default 100). A publish that would exceed it is rejected before the hook, with `closed` reason `rejected`.
- R3.8 (P5) Per-connection ingest bitrate cap: when the average ingest bitrate of a publishing connection over a configurable window (default 10 s) exceeds the cap (default 20 Mbps; 0 disables it), the connection closes with reason `limit_exceeded`.
- R3.9 (P5) PROXY protocol v1 and v2 on the RTMP and RTMPS listeners, enabled per listener by configuration (default disabled). When enabled, the version is detected automatically, the header is read before the RTMP handshake (and before TLS on RTMPS), the address from the header is the connection's source address (R4.2, logs), and a connection without a valid header is closed with no `connectionId`. For a valid header that carries no client address (v1 `UNKNOWN`, v2 `LOCAL` or `AF_UNSPEC`), the socket peer address is used.
- R3.10 (P6) Encoder compatibility. Target encoders are OBS-based desktop tools and mobile apps (PRISM Live Studio, Streamlabs; iOS and Android). The behaviors in R3.11–R3.16 (selected by the rule in §11.3) do not close the connection.
- R3.11 (P6) Codec configuration (sequence header) tags and ignored tags are excluded from timestamp tracking (order check, R3.12 correction, R3.13 jump detection and R3.14 wrap extension) and do not update the track's last timestamp, so a configuration re-sent mid-stream with a zero or stale timestamp is accepted. A re-sent configuration that is unchanged has no effect on the output; a changed one follows R3.4.
- R3.12 (P6) A small backward timestamp step behind the track's last accepted timestamp, within a configurable tolerance, is corrected so that output timestamps never decrease.
- R3.13 (P6) A large timestamp jump (forward beyond a configurable threshold, or backward beyond the R3.12 tolerance) starts a new discontinuity range in the output and metadata, as in R3.4 but reusing the current init segment when the codec configuration did not change (the metadata protocol document is updated to match, R7.8). Within each range audio and video stay aligned on one timeline, and a jump seen on both tracks produces one discontinuity. `PROGRAM-DATE-TIME` is re-anchored to wall-clock time at the new range. The forward threshold is below the R5.1 maximum segment duration, and R5.1 still applies, including while waiting for the first keyframe of the new range.
- R3.14 (P6) The 32-bit RTMP timestamp wraps around (RTMP serial-number arithmetic); the engine extends it to a continuous timeline instead of treating the wrap as a decrease.
- R3.15 (P6) AAC: explicit SBR / PS signalling in the AudioSpecificConfig (HE-AAC, HE-AAC v2; both the hierarchical object types 5 / 29 and the backward-compatible sync extension) gives the matching codec string, output channel count and output sample rate in metadata (R7.3). The output audio timing uses the true access-unit duration: core samples per frame (1024 or 960, from `frameLengthFlag`) at the core sample rate, with a consistent fMP4 audio timescale.
- R3.16 (P6) RTMP protocol coverage: the server answers both the simple and the digest-based (complex) handshake; unpacks aggregate messages (type 22) and dispatches their sub-messages (a malformed aggregate still closes with `protocol_error`); handles AMF3 command messages (type 17) as AMF0 commands after their leading format byte (full AMF3 value encoding stays unsupported, R3.3); and ignores AMF3 data messages (type 15) like AMF0 data.
- R3.17 (P9) Enhanced RTMP (Veovera E-RTMP v2) video: H.264 (`avc1`), HEVC (`hvc1`) and AV1 (`av01`) in enhanced video packets; HEVC also as the legacy FLV codec id 12. Other video FourCCs (VP8, VP9, VVC) and unknown packet types close with `protocol_error`.
- R3.18 (P9) Audio: AAC (legacy or `mp4a`) is passed through. Opus, FLAC and AC-3 (E-RTMP enhanced audio) are accepted and transcoded to AAC (R5.12). Other audio formats close with `protocol_error`.
- R3.19 (P9) E-RTMP multitrack: each video track is one rendition sent by the encoder (encoder-side ABR); track 0 is the primary track. Only audio track 0 is used; other audio tracks are ignored without closing. A video track whose keyframes do not align with the primary track's is dropped from the output and logged; the stream continues.
- R3.20 (P9) E-RTMP signalling: the client's `fourCcList` and `videoFourCcInfoMap` / `audioFourCcInfoMap` are accepted; the connect `_result` states the server's support (codec maps and `capsEx` with Multitrack and ModEx). ModEx packets (including `TimestampOffsetNano`) and video Metadata packets are parsed without closing. Reconnect Request is not offered.
- R3.21 (P9) HDR video (PQ or HLG transfer) closes with `protocol_error` (HDR is deferred, D6).

## 4. Admission

- R4.1 On publish, the engine calls the backend admission hook before accepting media. The call carries a configured shared credential, so the backend can authenticate the engine. The hook is the only admission path; there is no static-key mode.
- R4.2 The hook request contains at least: `connectionId`, `nodeId`, `bootId`, app/stream key, and source address.
- R4.3 If the hook is unreachable, times out or returns an invalid response, the publish is denied (fail closed).
- R4.4 Duplicate publish versus reconnect is decided by the backend. For that decision, the engine provides on request the state of any existing connection on that node, including its last media receive time. On the backend's instruction, the engine terminates the old connection by `connectionId`. The old connection may be on another engine node, so the backend must be able to query and terminate it there.
- R4.5 Until it is terminated, an old connection writes only to its own connection-scoped output and metadata. It must never mix into, terminate or change a newer connection.
- R4.6 The hook response reserves a transcoding field: a list of lower renditions requested by the business. In the MVP, a non-empty request denies the publish explicitly, with `closed` reason `rejected`; it must not be silently ignored. (P9) Replaced: the field is executed (R5.9). Each entry gives the height, the video bitrate and a maximum frame rate; an empty list requests no server-side lower renditions.
- R4.7 The repository ships an example hook service. It is used for tests, load tests and demos only.
- R4.8 (P9) Transcoding capacity. The maximum transcoding work per node is configurable; its unit is chosen in design to match the measured bottleneck (concurrent encoder sessions on GeForce GPUs, throughput on data-center GPUs or CPU). Admission uses two decision points:
  - T1, after the hook response: a non-empty rendition list reserves transcoding capacity; without free capacity the publish is denied with `closed` reason `rejected`. A publish without a rendition list is checked against R3.7 only.
  - T2, when the codec configuration and resolution are known: if no transcoding is needed (multitrack input, every requested rendition filtered out, H.264 video and AAC audio), the reservation is released. If transcoding is needed without a reservation (non-H.264 video, R5.10; non-AAC audio, R5.12), free capacity is taken; without it the connection closes with `limit_exceeded`.
  - A full transcoding capacity does not make readiness not-ready (R9.3); it is exposed in metrics (R10.6). When the GPU is unusable, the transcoding capacity counts as zero.
- R4.9 (P10) The hook response may carry a boolean `record` field (absent means false). A recorded connection is uploaded to object storage (R5.16). When the engine has no storage configured, a publish with `record: true` is denied explicitly with `closed` reason `rejected`.

## 5. Playback output (to the Shield)

- R5.1 LL-HLS output: fMP4/CMAF partial segments, blocking playlist reload (`_HLS_msn` / `_HLS_part`), preload hints and a sliding window.
  - Part duration and window size are configurable.
  - Without transcoding, segments must start on encoder keyframes. The segment duration is a target: a segment closes at the first keyframe after the target is reached.
  - `INDEPENDENT=YES` is set only on parts that start with a keyframe.
  - (P5) Media playlists include `#EXT-X-INDEPENDENT-SEGMENTS`.
  - (P8) When every inter-frame gap is at most 15 % of `PART-TARGET` minus 1 ms (74 ms at the default 500 ms, i.e. about 13.5 fps or more), also when the gaps vary (variable-frame-rate encoders, e.g. iOS), every part lasts at most `PART-TARGET`, and every part except an `INDEPENDENT=YES` part or the last part of a segment lasts at least 85 % of it (the two MUST rules of rfc8216bis §4.4.4.9). A larger gap up to `PART-TARGET` still avoids a part above `PART-TARGET` when the part can end before the gap and still last 85 % or start with a keyframe; otherwise the P1 behavior is kept (the part is logged when it exceeds `PART-TARGET`).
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
- R5.9 (P9) Renditions: the source video is passed through as the top rendition (with multitrack input, each encoder track is passed through and no server-side lower renditions are produced). Server-side lower renditions come from the hook list (R4.6); entries whose height is not below the source height are dropped once the source resolution is known; output video is H.264; a rendition above the source is never produced.
- R5.10 (P9) H.264 compatibility rendition: when no H.264 rendition at the top resolution exists (non-H.264 source video, or multitrack input whose tracks at the top resolution are not H.264), an H.264 rendition at the top resolution is added, with a configurable bitrate.
- R5.11 (P9) Alignment: all renditions start segments on the same source keyframes (equal media timestamps and segment sequence numbers) and carry the same discontinuities (R3.4, R3.13), so that players can switch renditions (RFC 8216 §6.2.4). Parts are cut per rendition by the R5.1 rules. Each rendition has its own connection-scoped paths (R5.2); the engine's own playlist (R5.7) adds a multivariant playlist.
- R5.12 (P9) Audio: one AAC audio track is shared by all renditions: the source AAC passed through, or the non-AAC source audio transcoded once to AAC.
- R5.13 (P9) Latency: each part of a transcoded rendition is available at most 0.5 s (p95) after the source part with the same start time, at the configured transcoding capacity.
- R5.14 (P9) Transcoder: an external FFmpeg process; FFmpeg is not shipped with the engine. The encoder is selected by configuration: GPU (NVIDIA NVDEC/NVENC) or CPU (libx264). When the GPU is configured but unusable at start, the start fails (exit code 1). There is no GPU-to-CPU fallback during a stream.
- R5.15 (P9) Transcoder failure: the ingest connection and the source rendition continue. The transcoder is restarted with an increasing delay (cap configurable, default 30 s) and no retry limit, on the same timeline; the missing time of the affected renditions is reported as a gap in metadata and in the engine's own playlist (`EXT-X-GAP` / `GAP=YES`). If the restarted transcoder produces a different codec configuration, all renditions get a discontinuity at the same point. When the source audio is transcoded (R5.12), every rendition depends on the transcoder and has the gap.
- R5.16 (P10) Recording upload. For a recorded connection (R4.9), the engine uploads every init segment and every complete segment of every rendition (not parts) to object storage. Segments that are gaps (R5.15) have no object. Object keys are a configured prefix plus the connection-scoped relative path of R5.2 / R5.4, so keys are never reused and contain the random `connectionId` (not sequential names). The engine never deletes uploaded objects. Live playback output is unchanged: the engine serves only its in-memory window (R5.1, R5.8) and does not serve uploaded objects.
- R5.17 (P10) Storage targets, selected by configuration: the S3-compatible API (AWS S3; Google Cloud Storage through its XML API with HMAC keys) for production, and a local directory for development and testing only.
- R5.18 (P10) Upload failure. Recording never affects the live stream: a failed upload is retried up to a configurable retry limit, and the data waiting for upload is held in memory up to a configurable limit per node. A segment that exceeds the retry limit or cannot be held within the memory limit is dropped and reported in metadata (R7.3). Init segments are not dropped for the memory limit; a segment is reported as uploaded only after its init segment is uploaded, and when an init segment exceeds the retry limit, the segments that use it are dropped. Segments of a connection that closes are still uploaded. On shutdown (R9.4), pending uploads continue within a bounded time; segments not uploaded by then are reported as dropped.
- R5.19 (P10) Recording index. For a recorded connection, the engine also writes index objects to object storage, at a configurable interval and once after every segment of the connection is uploaded or dropped. Together, the index objects of a connection list every uploaded init segment and every uploaded, dropped and gap segment with the R7.3 (P10) fields; the last one marks the recording complete. Index object keys are connection-scoped and never reused. Index objects follow the R5.18 retry, memory and shutdown rules, except that the entries of an index object that exceeds the retry limit are written in the next one. The index is the complete record; a recording without a complete mark (crash, or a final index that could not be written) is incomplete.

## 6. Lifecycle events (engine → backend)

- R6.1 Events, each carrying `nodeId`, `bootId`, a sequence number strictly monotonic per `(nodeId, bootId)` and a timestamp. Connection events also carry `connectionId` and, when known, `streamId`.

| Event | Meaning |
|---|---|
| `node_up` | The engine started; includes its endpoints (playback output, metadata, control API) |
| `ready` | Playable: audio and video codec config are received, the first keyframe has arrived and the first part is produced |
| `stalled` / `recovered` | After `ready`, no media for the configured stall time (shorter than the no-media timeout in R3.5) / media resumes |
| `closed` | Includes a reason: `unpublished` (encoder sent unpublish/deleteStream), `disconnected` (TCP closed or reset without unpublish), `timeout`, `terminated` (control API), `rejected` (hook denial, hook failure, R4.6, draining, or a R3.7 limit), `protocol_error`, `max_duration`, `shutdown` (drain wait expired), `limit_exceeded` (P5, R3.8; P9, R4.8 T2) |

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
  - (P5) video frame rate (as defined for the HLS `FRAME-RATE` attribute), audio channel count and audio sample rate; the frame-rate source is chosen in design after verifying what OBS and FFmpeg send
  - program date time
  - discontinuity markers
  - the oldest available sequence (sliding-window eviction)
  - an explicit connection-closed notification
  - (P9) per rendition: rendition identity, codec string, resolution, bandwidth and frame rate, its own segment and part data, and gaps (R5.15); the shared audio information. This is an incompatible change: the protocol version becomes 2 (R7.8)
  - (P10) for a recorded connection: for each uploaded init segment its rendition, init version and object key; for each uploaded segment its rendition, sequence number, object key, start time (program date time), duration, discontinuity and init version; for each dropped segment (R5.18) and each gap segment (R5.15) the same fields without the object key, marked as dropped or gap. These notifications continue after the connection-closed notification and after the R5.8 retention, until every segment of the connection is uploaded or dropped (the metadata protocol document is updated, staying compatible with protocol version 2). They are for timely updates only: like other messages they may be coalesced (R7.5) and are not repeated in a re-subscription snapshot (R7.6); a subscriber that missed some reads the recording index (R5.19)
- R7.4 Messages are batched. A batch is sent when it reaches N messages or waits T ms, whichever comes first. N and T are configurable; provisional defaults are finalized by load-test measurements (§10).
- R7.5 Slow consumers: engine memory per subscription is bounded.
  - When the backlog exceeds a threshold, the engine stops queueing individual messages and only marks which streams are dirty. When the backlog drains, it sends each dirty stream's latest snapshot (the recent playlist window).
  - Connection-closed notifications are never lost through this coalescing.
  - The engine disconnects a subscription only if it makes no progress for a configured time.
- R7.6 On (re)subscription, the engine first sends a snapshot of the current state of the subscribed streams, then incremental updates. A per-connection monotonic version makes the snapshot-to-incremental transition gap-free.
- R7.7 (P5) Heartbeat: when a subscription has sent nothing for a configurable interval (default 5 s), the engine sends a heartbeat message. The first message carries the heartbeat interval. The protocol document (R7.8) states when a subscriber should treat a subscription as dead and re-subscribe.
- R7.8 (P5) The engine owns the metadata protocol; upstream services follow it. A public protocol document in this repository specifies the metadata subscription protocol: request and authentication, framing, every message, ordering and versioning, heartbeat, and compatibility rules. The first message carries a protocol version (starting at 1). Subscribers must ignore unknown message types and unknown fields, so additions do not break them.

## 8. Control API (backend → engine)

- R8.1 The backend can list connections, query one connection's state (including last media receive time and readiness), terminate a connection by `connectionId`, and enter or leave draining.
- R8.2 The control API and the metadata subscription require authentication. They are reachable by the private services, not by viewers.

## 9. Restart, draining and resource limits

- R9.1 Except for the per-connection safety caps (R3.8, R9.2) and the transcoding capacity at T2 (P9, R4.8), the engine never force-closes streams to save resources. The business maximum duration (for example, a 24 h default, with special identities negotiated separately) is enforced by the backend through the control API.
- R9.2 Safety cap: the engine has a configurable maximum connection duration as a last line of defense when the backend is unreachable. The default is 48 h; when the cap is reached, the connection closes with reason `max_duration`.
- R9.3 Draining: in this mode the engine rejects new publishes **before** calling the admission hook, while existing ingest and playback output continue.
  - Readiness and liveness are separate health endpoints. Readiness reports not-ready while draining, so the L4 LB stops assigning new publishes.
  - (P5) Readiness also reports not-ready while the stream count is at the R3.7 maximum. The response tells the two causes apart (`draining`, `full`); `draining` takes precedence when both apply.
- R9.4 The two ways to drain behave differently:
  - Control API draining keeps the process running until the backend leaves draining.
  - SIGTERM draining exits once the connection count reaches zero, or when the configurable maximum drain wait expires (unlimited by default). On expiry, remaining connections close with reason `shutdown`.
  - Before exiting, (P10) pending recording uploads continue within a bounded time (R5.18), then pending events and metadata are flushed within a bounded time.
  - Deployments must configure a matching orchestrator termination grace period.
- R9.5 A crash loses all in-memory connection state, and no state is persisted ((P10) segments not yet uploaded are lost in a crash and are not reported). Recovery relies on encoder reconnect plus `bootId` fencing by private services.
- R9.6 A draining engine stays subscribable and queryable until its connection count reaches zero. A reconnect may land on another engine; the private services must handle a stream moving between engines.
- R9.7 (P7) Credential reload without restart. On SIGHUP the engine re-reads its configuration file and the configured TLS certificate and key files (also when their paths are unchanged), and applies new TLS certificates and keys (RTMPS, HTTP output) and new shared secrets (`hook.secret`, `control.secret`, `http.shieldSecret`, `metadata.secret`). Existing connections, including metadata subscriptions, stay open; new TLS connections, later requests and new subscriptions use the new values.
  - Each inbound secret (control, Shield, metadata) accepts one or more non-empty values (a single value stays valid), checked in constant time, so the old and new values are both valid during a rotation.
  - The outbound `hook.secret` switches at reload for both admission hook calls and lifecycle event deliveries, including retries of queued events.
  - Validation is all-or-nothing: an invalid file, certificate, key or secret fails the reload and keeps every running value unchanged. Changes to keys that cannot be reloaded (including enabling or disabling RTMPS, HTTP output TLS or the Shield credential check) are ignored with a warning; they need a restart.
  - Each reload logs its result, never secret values or key material, and counts it in a metric (R10.6).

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

- R10.6 (P5) Operational metrics. Every metric maps to an alert an operator can act on; no label carries a `connectionId` or `streamId`.

  | Metric | Alert → action |
  |---|---|
  | Admission outcomes by result: allowed, denied, hook error, hook timeout, capacity (R3.7), draining; plus the hook call duration | Hook failures or latency rise → check the backend hook |
  | Configured maximum streams (gauge, omitted when unlimited; compared with the existing connection count) | Near the limit → scale out |
  | TCP connections rejected by the R3.7 connection limit | Rejections → look for a connection flood |
  | Events dropped (buffer overflow) and failed event deliveries | Any drop or sustained failures → check the backend event endpoint |
  | Closed connections that have a `connectionId` (matching R6.1 `closed`), by reason | Spikes of `protocol_error`, `timeout` or `limit_exceeded` → check encoders or the network |
  | HTTP responses on the media and control listeners by listener and status code, excluding health endpoints (hold timeouts included) | 5xx or 401 spikes → check load or Shield credentials |
  | (P7) Credential reloads by result (success, failure) | A failure → fix the configuration file and reload again |
  | (P9) Transcoding capacity in use and its limit; admissions denied at T1 for transcoding capacity (closes at T2 are counted by the closed-reason metric) | Near or at the limit → scale out GPU nodes |
  | (P9) Transcoder failures and restarts | Sustained failures → check the GPU, driver and FFmpeg on the node |
  | (P10) Recording segments dropped (R5.18) | Any drop → check object storage and the node network |
  | (P10) Recording upload failures (each failed attempt) | Sustained failures → check storage credentials, quota and network |
  | (P10) Recording data waiting for upload and its limit | Near the limit → check storage latency or node upload bandwidth; scale out |

- R10.8 (P9) The load-test tools also measure transcoding capacity and the R5.13 latency per hardware (GPU and CPU encoders), with the R10.5 stream specification and a configurable rendition list. The operations document covers the FFmpeg and GPU driver prerequisites, container GPU access (`NVIDIA_DRIVER_CAPABILITIES` including `video`), the cloud GPU instance mapping, and the HEVC patent-licensing note (a business decision, §11.4).

- R10.7 (P5) Logs: the log level is configurable (default `info`). Per-RTMP-command logs are at `debug`. Every close of a connection that has a `connectionId` logs one line at `info` or above with `connectionId`, `streamId` (when known), reason, detail (when present, for example which limit was hit), source address and duration. Closes before a `connectionId` exists (idle, TCP connection limit, invalid PROXY header) log at most at `debug`. Every warning about a connection that has a `connectionId` carries it.

## 11. Deferred (not in MVP)

- D1 Transcoding / ABR. When implemented: the source rendition is passed through as the top rendition, lower renditions come from the hook response, and renditions higher than the source are never produced. The source resolution is unknown at hook time, so the ladder is filtered once the resolution is known.
- D2 E-RTMP.
- D3 SRT, WHIP.
- D4 Recording and DVR.
- D5 Stall detection by media timestamps advancing slower than wall-clock time.
- (P10) D4 is adopted for P10 as recording upload (R4.9, R5.16–R5.19); DVR and VOD playlists are built by the playlist server (§11.5, §12).
- (P9) D1 and D2 are adopted for P9 (§11.4); the items left out of P9 stay deferred: D6 HDR video (PQ/HLG passthrough and tone mapping for H.264 renditions); VP8, VP9 and VVC input; E-RTMP Reconnect Request; multiple audio tracks (for example languages); E-AC-3 and MP3 input; HEVC or AV1 output renditions; GPU-to-CPU fallback during a stream; lifecycle events for transcoder failures.

### 11.1 Post-MVP candidates (each needs evaluation)

Source: a read-only functional gap review after P4; the main agent checked each finding against `src/`. C1, C2 (as R3.8), C3, C4, C7, C8 and C10 were adopted for P5 (R3.7–R3.9, R5.1, R7.3, R7.7, R7.8, R9.3, R10.6, R10.7); per-source-address limits were not adopted. C5, C6 and the handshake/message-type findings were adopted for P6 (R3.10–R3.16) and C9 for P7 (R9.7); C11–C14 and D5 stay deferred (§11.3). Deferred items are not requirements; one becomes a requirement only after its evaluation question is answered and the user confirms it.

| ID | Candidate | Scenario | Current behavior (evidence) | Evaluate before adopting |
|---|---|---|---|---|
| C1 | Ingest capacity limits: maximum RTMP connections (before publish and admitted) and maximum concurrent admission hook calls. When full, new publishes are rejected before the hook and readiness reports not-ready | A connection or publish flood, or load above the measured capacity (about 100 streams per core, P4 report), overloads the whole process. A publish flood turns into hook calls to the backend | `src/rtmp/server.ts` sets no connection cap; hook calls in `src/rtmp/connection.ts` are unbounded | Limit values from the P4 capacity; whether per-source-address limits are needed (depends on C3); interaction with R9.3 readiness |
| C2 | Per-connection ingest rate or memory cap | One publisher at a very high bitrate fills its in-memory window (about 72 s per stream). The process is OOM-killed and every stream on the node closes | Only `rtmp.maxMessageBytes` (8 MiB per message) exists | Form of the limit (bitrate over a window or bytes held per connection); close reason; default value versus the business maximum bitrate |
| C3 | PROXY protocol (v1/v2) on the RTMP(S) listeners | An L4 LB that rewrites source addresses (SNAT) makes the R4.2 source address the LB address | `socket.remoteAddress` is used directly (`src/rtmp/connection.ts`) | Whether the deployed L4 LB preserves the client address; if not, which PROXY version it sends |
| C4 | Metadata subscription heartbeat | A subscription with no active streams sends nothing after `snapshot_end`. An LB or firewall drops the idle TCP connection silently, the half-open connection is not detected, and the playlist server misses stream starts | `src/metadata/hub.ts` writes nothing while idle; its watchdog runs only while coalescing | Heartbeat message format (a protocol change for the playlist server) and interval; whether TCP keepalive alone is enough |
| C5 | RTMP timestamp robustness | (a) A config or ignored tag sent mid-stream with timestamp 0 closes the stream with `timestamp_decreasing`, because the order check runs before tag parsing. (b) A 32-bit timestamp wraparound is treated as decreasing. (c) Small backward jitter closes the stream. OBS starts at 0, and the R9.2 cap prevents a wrap from OBS | `src/media/pipeline.ts` `onVideoTag` / `onAudioTag`; `src/rtmp/chunk.ts` wraps with `>>> 0` | Reproduce with real encoders and relays (hardware encoders, mobile apps, restreamers) before choosing between reordering the check, unwrapping, and re-anchoring with a discontinuity |
| C6 | HE-AAC / HE-AAC v2 signalling | HE-AAC with explicit backward-compatible signalling is reported as `mp4a.40.2` with the core channel count. 960-sample frames would drift. OBS defaults to AAC-LC | `src/media/aac.ts` parses only the core AudioSpecificConfig; `src/media/cutter.ts` hardcodes 1024 samples per frame | Which target encoders send HE-AAC, and how players behave with the current codec string |
| C7 | Operational metrics: hook outcome and latency, dropped events and delivery failures, closes by reason, HTTP status and hold timeouts, held request count | Operators cannot alert on hook outages, event loss or protocol-error spikes without parsing logs | `src/metrics/engine.ts` has none of these | Which alerts operators need; label cardinality |
| C8 | Configurable log level and per-connection log fields | A 100-stream node logs every RTMP command at debug level; some pipeline warnings carry no `connectionId` | `src/log/index.ts` has no level filter | Default level; whether correlation IDs across hook, event and control calls are needed |
| C9 | Hot reload of TLS certificates and shared secrets | Rotation needs a restart, and draining a node can take as long as its longest stream (24–48 h) | `media-engine-core_operations.md`: replacing a certificate requires a restart | Rotation frequency versus drain cost; reload trigger (signal, file watch or control API); a window where both old and new secrets are accepted |
| C10 | `#EXT-X-INDEPENDENT-SEGMENTS` in the playlist, and frame rate (plus audio channels and sample rate) in metadata | Every segment starts on a keyframe (R5.1) but the playlist does not declare it. A multivariant playlist needs `FRAME-RATE`, which the metadata cannot supply | `src/hls/playlist.ts`; `src/metadata/messages.ts` | Whether the playlist server builds a multivariant playlist before ABR; source of the frame rate (SPS VUI, `onMetaData`, or measured) |
| C11 | Closed captions (CEA-608/708): detect them in H.264 SEI and report them in metadata | The playlist server cannot declare `CLOSED-CAPTIONS`; captions sent as RTMP data messages are dropped | SEI is not parsed; `MSG_DATA_AMF0` is ignored in `src/rtmp/connection.ts` | Whether the business needs captions; which caption sources are used |
| C12 | Timed metadata (ID3, `emsg`, `EXT-X-DATERANGE`) from RTMP data messages | Interactive events (polls, scores, song titles) synchronized with the media are dropped | `MSG_DATA_AMF0` is ignored; no `emsg` in `src/media/fmp4.ts` | Whether the business needs timed metadata; carriage in media (`emsg`) or only in metadata |
| C13 | SCTE-35 ad markers and splice-point signalling | Server-side ad insertion cannot place ad breaks | No SCTE-35 parsing or splice-aligned cutting (`src/media/cutter.ts`) | Whether the business needs SSAI; the marker source from the encoder |
| C14 | HTTP/2 between the Shield and the engine | Each held LL-HLS request holds one HTTP/1.1 connection, so many streams times many Shield nodes need many connections | `src/http/server.ts` is HTTP/1.1 only | Measure the Shield-to-engine connection count and cost at capacity; Shield support for HTTP/2 upstreams |

### 11.2 Priority and grouping of the deferred items and candidates

This covers the deferred items D1–D5 (§11) and the candidates C1–C14 (§11.1). Groups 1–3 were adopted for P5 (see §11.1, without per-source-address limits); groups 4–7 were evaluated after P5 (§11.3). Items in one group share code paths or a decision, so they are evaluated and delivered together. The order is by impact: failures that affect every stream on a node come first, and business-dependent features come last. D1–D4 are large features; each is its own phase, decided by the business, and starts only after its prerequisite groups.

| Order | Group | Items | Why together | Why this order |
|---|---|---|---|---|
| 1 | Overload protection | C1, C2, C3 (decision only unless the LB rewrites addresses) | Same ingest and admission path and config; per-source limits in C1 need the real address from C3 | One bad publisher or a flood can close every stream on a node |
| 2 | Metadata protocol update | C4, C10 | Both change the metadata protocol, so the playlist server adopts one protocol version | Missed stream starts; best done before the playlist server is built against the protocol |
| 3 | Observability | C7, C8 | Same metrics and log wiring; it also makes the group 1 rejections visible | Close-by-reason metrics give production evidence for group 4 |
| 4 | Ingest timestamp and codec compatibility | C5, C6, D5 | All are input timestamp and codec handling in `src/media/` (`pipeline.ts`), evaluated with the same method (captures from real encoders) | Affects only non-OBS sources; needs evidence first |
| 5 | Credential rotation | C9 | TLS and config reload | Depends on the rotation policy; draining is a working fallback |
| 6 | Timed data in the stream | C11, C12, C13 | Share RTMP data-message and SEI parsing, `emsg` in fMP4, metadata extension and `EXT-X-DATERANGE` | New features; only if the business needs them |
| 7 | Shield transport | C14 | — | Performance only; measure first |

| Large feature | Prerequisite groups | Relation |
|---|---|---|
| D1 Transcoding / ABR | 1, 2 | Transcoding is CPU-heavy and changes the capacity model, so C1/C2 limits come first; a multivariant playlist needs the frame rate from C10 |
| D2 E-RTMP | 4 | Extends the same codec signalling and input parsing as C5/C6 |
| D3 SRT, WHIP | 1, 4 | New ingest listeners need the C1 limits and the real source address (C3), and the same timestamp handling as C5 |
| D4 Recording and DVR | 1 | A long window cannot stay in memory; this shapes the C2 per-connection memory cap |

### 11.3 Evaluation of groups 4–7 (after P5)

Source: a read-only study of the code and issue trackers of OvenMediaEngine (behavior only, AGPL code not copied), SRS, MediaMTX (with its RTMP library) and nginx-rtmp-module, checked by the main agent against `src/`. Selection rule: a behavior is supported when the RTMP/FLV/AAC specifications allow it or at least two established open-source servers handle it, the engine would otherwise close the stream or produce wrong output, and the cost is reasonable. No encoder captures were used: targets include Android, which cannot be tested, so the rule in R3.10 applies to every platform alike. Real-device publishing from iOS (PRISM, Streamlabs) is an acceptance check after implementation; Android remains an untested risk.

| Item | Decision | Evidence and reason |
|---|---|---|
| C5 (a) config or ignored tag with an old timestamp | Adopted (R3.11) | Re-sent configs from real devices (https://github.com/ossrs/srs/issues/2776 on a resolution change; https://github.com/bluenviron/mediamtx/issues/6132 from FFmpeg `flvenc`, whose empty configs stay rejected); the order check in `src/media/pipeline.ts` runs before tag parsing |
| C5 (c) small backward jitter | Adopted (R3.12) | OME, SRS and nginx-rtmp treat it as non-fatal; 1 ms DTS steps from real encoders (https://github.com/bluenviron/mediamtx/issues/1002) |
| Large timestamp jumps | Adopted (R3.13) | Timestamp jump on resolution change (srs#2776); a forward jump beyond the maximum segment duration currently closes with `segment_too_long`, and a backward one with `timestamp_decreasing` |
| C5 (b) 32-bit wrap | Adopted (R3.14) | Defined by RTMP; handled by OME, SRS and nginx-rtmp; `src/rtmp/chunk.ts` wraps with `>>> 0` |
| C6 HE-AAC | Adopted (R3.15) | Defined by ISO/IEC 14496-3; hierarchical signalling is parsed by OME, MediaMTX and nginx-rtmp (SRS has a TODO); the engine reads only the object type, first sample rate and channel configuration and fixes 1024 samples per frame |
| Digest handshake | Adopted (R3.16) | Streamlabs compatibility fix in MediaMTX (https://github.com/bluenviron/mediamtx/pull/1398); implemented by nginx-rtmp, SRS and MediaMTX; `src/rtmp/handshake.ts` has the simple handshake only |
| Aggregate and AMF3 messages | Adopted (R3.16) | Defined by RTMP; handled by nginx-rtmp and SRS; currently `protocol_error` |
| Large initial timestamp | Not needed | Already handled (64-bit `tfdt`) |
| D5 stall by media time | Deferred | None of the four servers does it; no evidence. Re-evaluate when production metrics show live-edge slips without stalls |
| C9 credential rotation | Adopted (R9.7) | Public certificate lifetimes are shrinking; a leaked secret must be replaceable without dropping streams; draining takes up to the longest stream (24–48 h). Works whether RTMPS terminates at the engine or at the L4 LB |
| C11 closed captions | Deferred | Not a confirmed business need. SEI NAL units pass through unchanged, so encoder captions already reach players. Re-evaluate when playlists must declare `CLOSED-CAPTIONS` |
| C12 timed metadata | Deferred | Target encoders do not send it; events can be aligned by the backend with `PROGRAM-DATE-TIME`, without the engine. Re-evaluate when an encoder must embed events |
| C13 SCTE-35 | Deferred | Ad insertion belongs to the playlist server and an ad service; target encoders do not send SCTE-35. Re-evaluate when such an encoder is adopted |
| C14 HTTP/2 to the Shield | Deferred | With Shield request coalescing, connections per engine stay small (about streams × Shield nodes per stream × 2); HTTP work is a small share of CPU in the P4 profile. A custom batch API would break per-URL caching. Re-evaluate when the Shield is designed and measured connection or HTTP CPU cost is significant |

### 11.4 Evaluation of D1 with D2 (P9)

Source: read-only studies of the E-RTMP specification, encoders, open-source servers, platforms, players, NVIDIA and FFmpeg documentation, cloud offerings and transcoder-failure behavior, plus a measurement on the development machine (raw results were not committed). The same selection rule as §11.3 applies to E-RTMP features.

| Item | Decision | Evidence and reason |
|---|---|---|
| Why together | D1 with D2 | Passing HEVC or AV1 through leaves players without that decoder with nothing to play; the H.264 renditions of D1 (R5.10) cover them. E-RTMP v2 multitrack is the encoder-side form of ABR |
| Video FourCCs | H.264, HEVC, AV1 (R3.17) | OBS writes `avc1`, `hvc1`, `av01` (https://github.com/obsproject/obs-studio/blob/master/plugins/obs-outputs/flv-mux.c); Apple HLS allows H.264, HEVC, AV1 but not VP8/VP9 (https://developer.apple.com/documentation/http-live-streaming/hls-authoring-specification-for-apple-devices) |
| Legacy HEVC codec id 12 | Adopted | Handled by SRS, Ant Media (PR #6586) and FFmpeg `flvdec` |
| Opus, FLAC, AC-3 | Adopted, transcoded to AAC (R3.18) | Larix sends Opus and FLAC (https://softvelum.com/larix/); MediaMTX and Nimble accept them; browser support for passing them through is uneven, so AAC is produced for all players |
| Multitrack | Adopted (R3.19) | OBS 30.2+ (custom servers need a JSON config override); Twitch Enhanced Broadcasting and Amazon IVS; IVS does not transcode multitrack input (https://docs.aws.amazon.com/ivs/latest/LowLatencyUserGuide/multitrack-video.html) |
| Transcoder | External FFmpeg, GPU or CPU (R5.14) | Measured on an RTX 5060 Ti and an 8-core CPU, 1080p60 source to 720p60/480p30/360p30: GPU added latency p95 0.17–0.20 s with the NVDEC (`cuvid`) decoder, CPU about 0.11–0.14 s at low load. GeForce allows 8 concurrent NVENC sessions with driver 580 (2 streams), data-center GPUs are unrestricted; CPU about 1.9 cores per H.264 stream. Keyframes of all renditions matched the source |
| Licensing | FFmpeg not shipped | The Ubuntu FFmpeg build is GPL; it is run as a separate program (GPL FAQ). HEVC encoding in cloud services may need a patent license (Access Advance); accepted as a business decision |
| Transcoder failure | Restart, ingest continues (R5.15) | OvenMediaEngine, SRS, MediaMTX and Nimble keep the ingest and the source; SRS and MediaMTX restart without a retry limit; GPU-to-CPU fallback exists only at encoder open (Ant Media, Wowza) |
| Cloud | Same engine, GPU instances | NVENC instances: AWS g4dn (T4), g6 (L4); GCP G2 (L4); Azure NCasT4_v3. Managed services (MediaLive, IVS, GCP Live Stream API) replace the whole pipeline and do not list LL-HLS output |

### 11.5 Evaluation of D4 (P10)

Source: discussion with the user and the official documents below, read by the main agent.

| Item | Decision | Evidence and reason |
|---|---|---|
| Recording and DVR together | One upload serves both | DVR (rewind during the live stream) and recording (VOD after it) use the same stored segments; a DVR-only stream is one whose objects other systems delete earlier, so the engine needs one `record` flag |
| Renditions | All renditions | DVR players still switch renditions; keeping all renditions also gives VOD without re-transcoding. Other systems may delete lower renditions and re-transcode the source |
| Storage | Object storage, S3-compatible API | Survives node scale-down. GCS XML API is interoperable with S3 tools by changing the endpoint to `https://storage.googleapis.com` and using HMAC keys (https://cloud.google.com/storage/docs/interoperability) |
| Request rate | Not a bottleneck at the expected scale | Segments only (about 2.5 PUT/s per stream with 2 s segments and 5 renditions). S3: at least 3,500 PUT/s per partitioned prefix (https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html). GCS: about 1,000 writes/s per bucket initially, ramp no faster than doubling every 20 minutes, avoid sequential names (https://cloud.google.com/storage/docs/request-rate); keys contain a random UUID (`connectionId`). The likely limit is node upload bandwidth (the sum of rendition bitrates) |
| DVR window and long playlists | Not an engine requirement | A long full playlist is costly at join, in player parsing and in playlist-server memory even with delta updates. Time-shifted playlists requested by start/end time keep each playlist small (AWS MediaPackage: query parameters, startover window up to 14 days, https://docs.aws.amazon.com/mediapackage/latest/userguide/time-shifted.html). Built by the playlist server from the metadata time index |
| Missed notifications | Index objects in storage (R5.19) | A subscriber that re-subscribes, restarts or is coalesced misses upload notifications; replaying a full list on each subscription is large (a 24 h stream has about 200,000 segments) and lost on an engine crash; a storage listing has no times or durations. Index objects survive both and the final one marks completion for VOD |
| Storage failure | Live continues, gaps reported | Recording is secondary to the live stream; same pattern as the transcoder failure (R5.15) |

## 12. Out of engine scope (private services)

- Viewer authorization: the playlist server and CDN token checks.
- Session stitching across reconnects (`DISCONTINUITY`, continuous media sequence).
- The business 24 h maximum duration.
- The stream→engine routing table (Shield / backend).
- CDN/Shield cache-key configuration.
- The service registry and the autoscaler.
- How the playlist server scales its consumption capacity.
- (P10) DVR and VOD playlists, the time index, the DVR window length, joining recordings across reconnects, and the retention and deletion of uploaded objects.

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
| P5 ops-hardening | R3.7–R3.9, R4.2 (PROXY source address), R5.1 (`INDEPENDENT-SEGMENTS`), R6.1 (`limit_exceeded`), R7.3 (frame rate, audio fields), R7.7, R7.8, R9.3 (`full`), R10.6, R10.7 | Automated tests show each limit rejecting or closing as specified, PROXY v1/v2 source addresses reaching the hook, heartbeats on an idle subscription, the new metadata fields and playlist tag with hls.js still playing, each new metric changing on its trigger, and the log level filter |
| P6 ingest-compat | R3.10–R3.16 (R3.15 also in R7.3 metadata) | Automated tests feed each behavior (re-sent configs with old timestamps, small backward steps, large forward and backward jumps, a 32-bit wrap, HE-AAC / HE-AAC v2 configs and 960-sample frames, digest handshake, aggregate and AMF3 messages) and show no close, non-decreasing output timestamps, discontinuities where specified, and hls.js still playing (960-sample frames are checked by output sample durations and metadata, not playback). After implementation the user publishes from PRISM and Streamlabs on iOS |
| P7 credential-reload | R9.7, R10.6 (reload metric) | Automated tests show, after SIGHUP: new TLS connections get the new certificate while existing connections stay open; old and new inbound secrets both accepted, then only the new one after the old is removed; both the admission hook and lifecycle event deliveries use the new secret; an invalid file keeps the old values; the reload metric changes |
| P8 part-target | R5.1 (P8 part duration) | A unit test with variable frame gaps shows no part above `PART-TARGET` and no part below 85 % except the exempt ones; found by the iOS device test of P6 (a 501 ms part with a 500 ms target) |
| P9 abr-ertmp | §1 (scope), R3.17–R3.21, R4.6 (P9), R4.8, R5.9–R5.15, R6.1 (`limit_exceeded` at T2), R7.3 (P9, protocol version 2), R9.1, R10.6 (P9), R10.8 | Automated tests feed E-RTMP HEVC, AV1, legacy id 12 HEVC, Opus/FLAC/AC-3 and multitrack input; hls.js plays the multivariant output; rendition keyframes and discontinuities align; T1/T2 admission and the transcoder restart with gaps behave as specified. Measured on the development machine: added latency within R5.13 and transcoding capacity for GPU and CPU. The design may split this phase |
| P10 recording-dvr | R4.9, R5.16–R5.19, R7.3 (P10), R9.4 (P10), R9.5 (P10), R10.6 (P10) | Automated tests write to a temporary local directory and delete it afterwards: every init and segment of every rendition of a recorded connection is stored once with the matching metadata; an unrecorded connection uploads nothing; `record: true` without storage is rejected; a failing store keeps the live stream and reports dropped segments within the limit; the index objects list every uploaded and dropped segment and the last one marks completion. The S3-compatible upload is verified against a local S3-compatible service |
| P11 packaging-ci | R15.1–R15.6 | The built image, run with a mounted config on the development machine: an FFmpeg RTMP stream plays through hls.js; `encoder: cpu` and `encoder: gpu` transcoding produce the multivariant output (`gpu` in a new container without a CUDA compute cache); `docker stop` drains and exits 0; `SIGHUP` reloads; the process is not root; the image holds no config or secrets. The CI workflow passes on GitHub with the GPU test skipped, and the same test still runs on the development machine |

## 15. Packaging and CI (P11)

Private services run the engine as a separate process or container and integrate only through its interfaces; they pin a released version.

- R15.1 Container image. The repository has a `Dockerfile` that builds a runtime image: Node.js 22, the built engine without development dependencies, and FFmpeg ≥ 6.1 from the base distribution with the components the engine uses (`h264_nvenc`, `libx264`, the NVDEC `cuvid` decoders, `scale_cuda`; Debian 13 provides 7.1.5, external facts T4). The process does not run as root. The config file is supplied at run time (mounted); the image contains no local config, secrets, test data or build artifacts other than the engine. The same image runs with `transcode.encoder` `none`, `cpu` or `gpu` (GPU: NVIDIA Container Toolkit with `NVIDIA_DRIVER_CAPABILITIES` including `video`, external facts T5).
- R15.2 Signals in the container. `SIGTERM` (for example `docker stop`) and `SIGHUP` sent to the container reach the engine, so draining (R9.4) and reload (R9.7) work as without a container.
- R15.3 Image distribution. This repository does not publish images (the distribution FFmpeg is GPL; §11.4 "Licensing"). The operations document covers building the image, running it with CPU and with GPU transcoding, the termination grace period, and the FFmpeg licensing note for anyone who distributes a built image.
- R15.4 CI. A GitHub Actions workflow runs on every push and pull request to `main`: install, `npm test` and the image build. The end-to-end tests (`npm run test:e2e`) run in a separate workflow started manually. Tests that need an NVIDIA NVENC GPU are skipped, with a visible reason, when no usable NVENC encoder is present, and still run where one is.
- R15.5 Versions. Releases are git tags `v<major>.<minor>.<patch>`; `v0.1.0` is tagged after P11 is accepted. Private services pin a tag.
- R15.6 GPU cold start (corrects R5.14). With `transcode.encoder: gpu`, the first transcoding session after the engine starts succeeds also on a host or in a new container without a CUDA compute cache. Found in P11: the distribution FFmpeg's CUDA filters are compiled for the GPU at first use (external facts T7), which takes longer than the input backlog limit (`transcode.maxInputBufferMs`), so every session failed and the compiled result was never cached.
