# P5 ops-hardening — Design

Status: CONFIRMED by the user after read-only review round 1 (OBS frame-rate signalling not verified: the measured source does not depend on it).
Requirements: `media-engine-core_requirements.md` items marked "(P5)": R3.7–R3.9, R4.2 (PROXY source address), R5.1 (`INDEPENDENT-SEGMENTS`), R6.1 (`limit_exceeded`), R7.3 (frame rate, audio fields), R7.7, R7.8, R9.1, R9.3 (`full`), R10.6, R10.7. Builds on the P1–P4 designs; their behavior is unchanged unless stated here.

## 1. Decisions

| # | Item | Decision | Reason |
|---|---|---|---|
| D1 | Where limits live | All R3.7 counters live in `src/rtmp/server.ts` (one process, one event loop, so plain counters are exact; no locking) | Single-threaded Node.js; the server already owns the registry and both listeners |
| D2 | Pre-hook check order | On `publish`: draining → maximum streams → hook concurrency. The first failing check rejects with `rejected` and detail `draining` / `max_streams` / `hook_busy`; no hook request is made | R3.7, R9.3; a rejected publish never reaches the backend |
| D3 | Bitrate cap form | Per connection, from admission on: bytes of socket `data` events are summed in 1 s buckets (`Math.floor(performance.now() / 1000)`). On every `data` event, **before** the bytes are parsed, if the bytes of the last `W` buckets (or since admission, if shorter) exceed `maxIngestBitrate × W / 8`, the connection closes with `limit_exceeded`, detail `ingest_bitrate` | Checking before a full window elapses bounds the bytes held per window from the first second (a flood cannot run for `W` seconds unchecked); a normal start never exceeds the full-window budget. O(1) per event; no timer |
| D4 | Frame-rate source | **Measured**: per completed segment with `n` video frames, `frameRate` = `(n − 1)` ÷ (DTS of its last frame − DTS of its first frame), rounded to 3 decimals; `0` (unknown) when `n < 2` or that span is below 1 s. Only real timestamps are used, so a segment flushed at a close or a codec change (whose last frame duration is estimated) is not inflated. The subscriber uses the maximum of the non-zero values it has seen (the HLS `FRAME-RATE` definition: the maximum frame rate) | Encoder signalling is not reliable (§8 F2: FFmpeg/libx264 marks its VUI rate as not fixed; VUI and `onMetaData` are optional in general); measuring the delivered frames does not depend on the encoder. Accuracy: RTMP timestamps are in ms, so a span ≥ 1 s is within about ±0.1 % (59.94 may read 59.88–60.00), which is harmless for player variant selection |
| D5 | Audio fields | `channels` (from the AAC config, `channelCount()`) and `sampleRate` are added to the init information | Already parsed in `src/media/aac.ts` |
| D6 | PROXY protocol on RTMPS | Both listeners become `net.Server`s owned by the engine. RTMPS sockets are wrapped by `new tls.TLSSocket(socket, { isServer: true, secureContext })` with a handshake timer (`rtmp.idleTimeoutMs`). With PROXY enabled and bytes left after the header, they are handed to TLS through a small `Duplex` wrapper (no wrapper when nothing is left) | Verified on Node v22.23.4 (§8 F1). `tls.Server` reads from the socket handle and would lose the bytes already read with the header. One code path for TCP accounting and the PROXY header on both listeners |
| D7 | Heartbeat timing | One timer per subscription, armed after the snapshot, refreshed on every line written and re-armed when coalescing ends; cleared when coalescing starts, in `finish()` and in `cleanup()`. Its callback returns without writing if the subscription is dead, ending or coalescing; otherwise it writes `[{"type":"heartbeat"}]` | The gap between lines is then at most the interval, also after coalescing ends with nothing dirty (`resume()` writes nothing then). While coalescing the socket is backlogged; the no-progress watchdog already covers it |
| D8 | Log level | A top-level `log.level` (default `info`); `createLogger(sink?, now?, level = "debug")` drops lines below `level` (the function default keeps existing test callers unchanged; `src/main.ts` passes `config.log.level`). A `child(fields)` logger adds fixed fields; the media pipeline gets one with `connectionId` and `streamId` | R10.7 without touching every call site |
| D9 | Metric collection | Same pattern as P4: counters on the event, gauges read at scrape time. RTMP, events and HTTP code get optional callbacks; absent when metrics are disabled | Hot paths pay nothing when disabled |

## 2. Configuration (additions)

Validated at start (fail fast). `config.example.json` gains the keys with their defaults, including `"log": { "level": "info" }` (except keys whose default is absent: `rtmp.maxStreams`, and `rtmps.proxyProtocol` because `rtmps` itself is absent).

| Key | Default | Rule |
|---|---|---|
| `rtmp.maxConnections` | `1000` | integer ≥ 1; open TCP sockets of both listeners |
| `rtmp.maxStreams` | absent = unlimited | integer ≥ 1 |
| `rtmp.maxIngestBitrate` | `20000000` | integer ≥ 0, bits per second; `0` disables the cap |
| `rtmp.ingestBitrateWindowSec` | `10` | integer 1 … 60 |
| `rtmp.proxyProtocol` | `false` | boolean |
| `rtmps.proxyProtocol` | `false` | boolean |
| `hook.maxConcurrent` | `100` | integer ≥ 1 |
| `metadata.heartbeatIntervalMs` | `5000` | integer 100 … 60000 |
| `log` | optional | object; absent = defaults |
| `log.level` | `"info"` | one of `debug`, `info`, `warn`, `error` |

## 3. Ingest (`src/rtmp/`)

### 3.1 Accept path (`server.ts`)

```text
TCP accept (plain or TLS listener, both net.Server)
  ├─ rawSockets.size ≥ maxConnections → destroy at once, onTcpRejected(), debug log "tcp rejected"
  ├─ rawSockets.add(raw) (delete on raw close); capture raw.remoteAddress ?? ""; raw.setNoDelay(true)
  ├─ proxyProtocol on this listener? → read header (§3.3); invalid / timeout → destroy, debug log
  ├─ TLS listener → TLSSocket (D6), handshake timer = rtmp.idleTimeoutMs; failure → destroy
  └─ new RtmpConnection(socket, { remoteAddress, ... }); then connections.add; then initialData (plain + PROXY)
```

- `rawSockets` holds every accepted raw socket of **both** listeners and is the open-socket count (no separate counter). Shutdown destroys them all.
- Until `RtmpConnection` owns the socket (PROXY read, TLS handshake), temporary `error`/`end`/`close` handlers log at `debug`, clear the timers and destroy both the TLS socket and the raw socket; they are removed on handoff. No socket error may reach an unhandled `error` event.
- `Duplex` wrapper: raw `data` → push (pause raw on backpressure, resume on read); writes → raw; `final` → raw end; destroy ↔ raw destroy in both directions, so closing the connection always closes the raw socket and frees its slot.
- `remoteAddress` is passed in (the PROXY address, or the captured peer address); `RtmpConnection` no longer reads `socket.remoteAddress`.
- Plain RTMP with PROXY: the bytes after the header are delivered as `initialData` after `connections.add(conn)` and are reported to `onIngestBytes`. RTMPS with PROXY: they go to TLS through the `Duplex` wrapper (D6).

### 3.2 Publish checks and hook concurrency (`connection.ts`, `server.ts`)

- New deps: `isFull(): boolean` (`registry.size >= maxStreams`), `tryAcquireHook(): boolean` and `releaseHook()` (in-flight counter ≤ `hook.maxConcurrent`; released exactly once when the call settles or is aborted).
- `startAdmission` runs the D2 checks before `register`. A rejection sends the existing `onStatus` error and calls `close("rejected", detail, true)`, as the draining rejection does today (the connection has a `connectionId`, so `closed` is sent).
- RtmpServer API: `isFull()` for readiness; `maxStreams()` for the gauge.
- Metric callbacks (optional): `onTcpRejected()`, `onAdmission(result, seconds?)` — `seconds` is the hook call duration, absent for pre-hook rejections (`draining`, `capacity`).

### 3.3 PROXY header (`src/rtmp/proxy.ts`, new)

A pure, incremental parser: `push(buf) → { done: false } | { done: true, address: string | null, rest: Buffer } | throws ProtocolError`.

- Version is detected from the first bytes: v1 starts with `PROXY ` (ASCII); v2 starts with the 12-byte signature `0D 0A 0D 0A 00 0D 0A 51 55 49 54 0A`. Anything else is invalid.
- v1: one line ending in CRLF, at most 107 bytes including CRLF (a bare LF is invalid). `PROXY TCP4|TCP6 <src> <dst> <srcport> <dstport>` with valid IPv4/IPv6 addresses for the family and ports 0–65535 → `src`; `PROXY UNKNOWN` optionally followed by a space and any text → `null`.
- v2: byte 13 high nibble must be 2; low nibble command `0` LOCAL → `null`, `1` PROXY, others invalid. Byte 14 high nibble family `0` UNSPEC, `1` INET, `2` INET6, `3` UNIX, others invalid; low nibble protocol 0–2, others invalid. Bytes 15–16 = length of the remainder (big-endian), at most 4096; it must be at least 12 (INET), 36 (INET6) or 216 (UNIX). LOCAL, UNSPEC and UNIX → `null`; INET/INET6 → source address. The remainder (TLVs) is skipped. IPv6 addresses are formatted like Node's `remoteAddress`.
- `null` means "use the socket peer address" (R3.9).
- The header must complete within `rtmp.idleTimeoutMs`.

### 3.4 Bitrate cap (`connection.ts`)

D3. State per connection: a ring of `W` bucket counters plus the bucket second of the last write; advancing clears at most `W` buckets (all of them when the gap is ≥ `W` s). Active only when `maxIngestBitrate > 0` and the connection is admitted. Close: `close("limit_exceeded", "ingest_bitrate")`; the close log line carries `ingestBitrateBps` = `round(windowBytes × 8 / W)`.

### 3.5 Close reason and log line

- `CloseReason` gains `limit_exceeded` (`src/rtmp/sink.ts`; events pass it through unchanged).
- Close log line (R10.7): with a `connectionId`: `info` (`warn` for `protocol_error` and `limit_exceeded`), fields `connectionId`, `streamId` (when known), `reason`, `detail` (when present), `remoteAddress`, `durationMs` (since the `publish` command). Without a `connectionId`: `debug`, with `reason`, `detail` and `remoteAddress` only (no `durationMs`).

## 4. Output and metadata

### 4.1 Playlist tag

`#EXT-X-INDEPENDENT-SEGMENTS` after `#EXT-X-VERSION` in `src/hls/playlist.ts` and in `examples/playlist-builder/state.mjs`.

### 4.2 New fields (R7.3)

| Where | Field | Source |
|---|---|---|
| `InitInfo` (`src/media/pipeline.ts`), `init` message, `stream.inits[]` | `channels`, `sampleRate` | AAC config (D5) |
| Cutter `segmentEnd` | `videoFrames`, `firstVideoDts`, `lastVideoDts` | the segment's video samples |
| Pipeline / store `segmentEnd`, `segment_end` message, complete segments in `stream.segments[]` | `frameRate` | D4; a segment completed by `ConnectionState.end()` without `segmentEnd()` has `0` |

### 4.3 Protocol version and heartbeat (R7.7, R7.8)

- `hello`: `{ "type": "hello", "protocolVersion": 1, "nodeId", "bootId", "heartbeatIntervalMs" }`.
- `heartbeat`: `{ "type": "heartbeat" }`, written as its own line by D7; it has no `ver` and is not batched.
- Subscriber rule (stated in the protocol document): nothing received for 3 × `heartbeatIntervalMs` → treat as dead and re-subscribe; ignore unknown message types and unknown fields.
- `examples/playlist-builder/state.mjs`: `apply` returns the state unchanged for `heartbeat` and any type other than `hello`, `snapshot_end`, `stream`, `init`, `segment_start`, `part`, `hint`, `segment_end`, `closed`, **before** the `connectionId` lookup.

### 4.4 Protocol document

`docs/metadata-protocol.md` (public): endpoint, authentication, request body and filters, error responses, NDJSON framing (one JSON array per line), the snapshot → incremental sequence, every message with its fields, `ver` rules (gap detection, `closed` exception), coalescing behavior as seen by the subscriber, heartbeat and dead-subscription rule, `frameRate` (0 = unknown; use the maximum of non-zero values), compatibility rules (ignore unknown types and fields; `protocolVersion` changes only for incompatible changes). Written by the main agent from P3 §4–§6 and this design.

## 5. Readiness (R9.3)

`GET /health/ready`: `drain.mode !== null` → 503 `{ "error": "draining" }`; else `rtmp.isFull()` → 503 `{ "error": "full" }`; else 200.

## 6. Metrics (R10.6)

| Metric | Type | Labels | Source |
|---|---|---|---|
| `engine_admissions_total` | counter (labeled counters use `registry.collected("counter", …)`; `registry.ts` unchanged) | `result` = `allowed`\|`denied`\|`hook_error`\|`hook_timeout`\|`capacity`\|`draining` | Counted when the admission outcome is applied (not when the connection closed while the hook was pending). `hook_denied`, `transcode_unsupported` → `denied`; `hook_unreachable`, `hook_status`, `hook_invalid` → `hook_error`; `max_streams`, `hook_busy` → `capacity` |
| `engine_hook_duration_seconds` | histogram | — | hook call start to settle, for calls whose outcome is applied; P4 buckets |
| `engine_rtmp_max_streams` | gauge | — | `rtmp.maxStreams`; no sample when unlimited |
| `engine_rtmp_tcp_rejected_total` | counter | — | §3.1 |
| `engine_events_dropped_total` | counter | — | `EventSender` buffer overflow, counted in `emit()` when the event is dropped |
| `engine_event_delivery_failures_total` | counter | — | each failed delivery attempt |
| `engine_connections_closed_total` | counter | `reason` (the R6.1 reasons) | the lifecycle observer `closed` (only connections with a `connectionId`) |
| `engine_http_responses_total` | counter | `listener` = `media`\|`control`, `code` | on `finish`/`close` when headers were sent; `/health/live` and `/health/ready` excluded; the subscribe route included (a 200 subscription is counted when it ends) |

No label carries a `connectionId` or `streamId`. The operations document gets one line per metric with its alert and action.

## 7. Verification (acceptance)

Each item maps to one requirement; none can be dropped without leaving that requirement unverified.

| V | Requirement | Check |
|---|---|---|
| V1 | §2 | Config unit tests: defaults; each new key rejects an out-of-range or wrong-type value; `config.example.json` loads |
| V2 | R10.7 | Unit: `log.level` filters lower levels; `child()` adds fields. Process (`dist/main.js`): a connection close line carries the R10.7 fields; a pre-publish close is not logged at `info`; a pipeline warning carries `connectionId` |
| V3 | R3.7 TCP | `maxConnections: 2`: the third TCP socket is closed at once; with RTMPS enabled the count is shared; after one socket closes, a new connection is accepted (no slot leak, also over RTMPS) |
| V4 | R3.7 streams, R9.3 | `maxStreams: 1`: a second publish gets `closed`/`rejected`/`max_streams` with zero hook requests; `/health/ready` is 503 `full` while one stream is up, 200 after it closes; draining + full → `draining` |
| V5 | R3.7 hook | `hook.maxConcurrent: 1` with a slow hook: a second concurrent publish is rejected `hook_busy` with no second hook request; after the first settles, and after a first connection disconnects while its hook is pending, a new publish reaches the hook (slot released) |
| V6 | R3.8 | FFmpeg stream above a low cap → `closed` reason `limit_exceeded` (event and log); the same stream under the cap, and with `maxIngestBitrate: 0`, stays up past the window |
| V7 | R3.9, R4.2 | Parser unit tests: v1 TCP4/TCP6/UNKNOWN, v2 INET/INET6/LOCAL/UNSPEC with TLVs, split across chunks, malformed and oversized input. In-process RTMP server: with PROXY on, the hook's `remoteAddress` is the header address on RTMP and RTMPS (v1 and v2), with the header and the first RTMP/TLS bytes sent in one write; LOCAL → socket peer address; no header, or no header within `idleTimeoutMs` → closed, no hook request |
| V8 | R5.1, R7.3, R7.7, R7.8 | Playlist contains `#EXT-X-INDEPENDENT-SEGMENTS`; `hello` has `protocolVersion: 1` and `heartbeatIntervalMs`; an idle subscription receives a heartbeat within the interval (+ tolerance), also after a coalescing period ends; `init` and `stream` snapshot messages have `channels`/`sampleRate` matching the FFmpeg input; `segment_end.frameRate` and complete snapshot segments with a span ≥ 1 s are within 0.1 % of 30 and of 60000/1001 for FFmpeg inputs at those rates; a flushed short segment reports `0`; the example builder ignores `heartbeat` and an unknown type |
| V9 | R10.6 | Process (`dist/main.js`): each new metric changes on its trigger (one scrape before and after); `engine_rtmp_max_streams` is absent when unlimited and present when set; `engine_http_responses_total` excludes `/health/live` and `/health/ready` and counts a media hold-timeout 503; `engine_connections_closed_total` does not count a pre-publish close |

All existing tests stay green (`npm test`, `npm run test:e2e`).

## 8. Verified facts

| # | Fact | How |
|---|---|---|
| F1 | On Node v22.23.4, a server-side `new tls.TLSSocket(socket, { isServer: true, secureContext })` completes the handshake (`secure` event) on a plain accepted socket, and on a `Duplex` wrapper that first delivers bytes already read with a PROXY v1 header. `tls.Server.emit("connection", socket)` after `socket.unshift(rest)` times out (TLS reads the handle and misses the unshifted bytes) | Local scripts run by the main agent during design |
| F2 | FFmpeg (libx264, FLV output) at 30 and 60000/1001 fps writes SPS VUI timing (`num_units_in_tick`/`time_scale` = 1/60 and 1001/120000) with `fixed_frame_rate_flag = 0`, and an `onMetaData` `framerate`. OBS (a GUI application) could not be run in this environment; the measured source (D4) does not depend on what it sends | `ffmpeg … -bsf:v trace_headers`, `strings` on the FLV, run by the main agent during design |

## 9. Non-functional notes

- Cost: the bitrate cap adds O(1) work per socket `data` event; the `Duplex` wrapper (a JS stream path) is used only for RTMPS with PROXY enabled.
- No new dependency.
