# P1 ingest-llhls — Design

Status: CONFIRMED after read-only review (round 1); open choices decided from requirement first principles at the user's delegation. Requirements: `media-engine-core_requirements.md` §14 P1. External facts: `media-engine-core_external-facts.md`.
Scope: R2.2, R2.3, R3 (except R3.2), R4.1–R4.3, R4.5 (output isolation), R4.6, R4.7, R5 (except R5.5, R5.6). Close reasons are classified and logged only; event emission is P2.
Spec reference: Apple HLS `draft-pantos-hls-rfc8216bis` (referred to below as "HLS spec"). Where this design says "per HLS spec", the implementer must cite the exact section in a code comment, and must report any value that differs from this design instead of silently choosing one.

## 1. Technology

| Item | Decision | Reason |
|---|---|---|
| Runtime | Node ≥ 22, ESM, TypeScript 7.0.2, built with `tsc` to `dist/` | Verified environment (N1–N4) |
| Runtime dependencies | None. Uses `node:net`, `node:http`, `node:crypto`. RTMP, AMF0, FLV, fMP4 and LL-HLS are implemented in-repo | These are bounded formats. Implementing them in-repo gives full control of error behavior and avoids AGPL or maintenance risk |
| Dev dependencies | vitest, @types/node, playwright-core (uses the system Google Chrome), hls.js (test page only) | Licenses: MIT / Apache-2.0 |
| License | Apache-2.0 | Includes an explicit patent grant; compatible with all dependencies |
| HTTP | HTTP/1.1 keep-alive | The engine is reached only by the Shield; viewer-facing HTTP/2 is provided by the CDN. TLS is P2 |
| Process model | Single process. Each connection is an independent pipeline object; nothing is shared between connections | R10.3 |
| External tool | `ffmpeg` / `ffprobe` on PATH, for tests only | T1, T3 |

## 2. Modules

```text
src/
  config/     JSON config file (--config <path>); validated at start, fail fast. config.example.json holds fake values
  identity/   nodeId (config), bootId and connectionId (crypto.randomUUID)
  log/        JSON lines to stdout; the stream key and hook secret are never logged
  rtmp/       handshake, chunk demux/mux, AMF0, command state machine
  admission/  hook client
  media/      FLV tag parsing, AVC/AAC config parsing (SPS → width/height), fMP4 writer, part/segment cutter, pipeline
  hls/        playlist model and rendering, held-request registry, in-memory store, retention
  http/       routes, headers
  main.ts
examples/hook-server/   R4.7 example hook (allow-list JSON: key → streamId); tests, load tests and demo only
```

Config validation includes: `maxSegmentDuration` is a positive integer ≥ the segment target; part target > 0; all timeouts > 0.

## 3. RTMP ingest

- **Handshake:** simple (non-digest) handshake: C0/C1 → S0/S1/S2 → C2. A C0 version other than 3 closes the socket. OBS 32.2 librtmp and the FFmpeg client publish with this handshake. If a real client needs the digest handshake, that is a defect to fix, not a scope change.
- **Chunks:**
  - Message header formats fmt 0–3, including extended timestamps. A continuation chunk (fmt 3) carries the extended timestamp whenever its message header used one.
  - The accepted peer chunk size is bounded (1 … 65536). The message length is capped (default 8 MiB); exceeding the cap gives `protocol_error`.
- **Protocol control:** Set Chunk Size, Window Acknowledgement Size, Set Peer Bandwidth, Acknowledgement, and User Control (StreamBegin, PingRequest/PingResponse).
- **Command state machine:**
  - `connect` → `_result`.
  - `releaseStream` / `FCPublish` → acknowledged.
  - `createStream` → `_result` with a stream id.
  - `publish` → admission (§4).
  - `FCUnpublish` / `deleteStream` → close with reason `unpublished`.
  - Out-of-order or duplicate commands (for example, `publish` before `connect`/`createStream`, or a second `publish`) give `protocol_error`.
- **Data messages:** type 18 (`@setDataFrame onMetaData`) is ignored. Audio (type 8) and video (type 9) go to the media pipeline only after admission succeeds.
- **Codecs (R3.1, R3.3):** only AVC video (codec id 7) and AAC audio (sound format 10) are accepted. Enhanced-RTMP extended headers, other codecs and malformed tags give `protocol_error`.
- **Timeouts (R3.5, configurable):**

| Timeout | Default | Starts | Behavior |
|---|---|---|---|
| Idle before `publish` | 10 s | Socket accepted | Silent close; no `connectionId` exists yet |
| Startup (to ready) | 15 s | Admission accepted | Close with `timeout`. Ready = both codec configs received, the first keyframe arrived and the first part was produced. A video-only or audio-only stream therefore times out (R3.1) |
| No media | 10 s | Admission accepted; reset by each audio or video message | Close with `timeout` (covers a half-open TCP connection, O6) |

- **Close reasons (logged in P1):** `unpublished`, `disconnected` (FIN or RST without unpublish), `timeout`, `rejected`, `protocol_error`.

## 4. Admission (R4.1–R4.3, R4.6)

- On `publish`, the engine assigns a `connectionId` (R2.2) and **pauses socket reads** until the hook settles. Media can never be accepted before admission, and pipelined messages are not lost.
- The engine POSTs JSON to the configured hook URL with `Authorization: Bearer <hookSecret>`. This lets the backend authenticate the engine; otherwise the hook would be an open stream-key oracle.
  - Request: `{ connectionId, nodeId, bootId, app, streamKey, remoteAddress }`
  - Response: `200 { allow: boolean, streamId?: string, transcode?: unknown[] }`
- The publish is accepted only when `allow === true`, `streamId` is a non-empty string, and `transcode` is absent or empty. Every other outcome is a denial:
  - transport error
  - timeout (default 3 s)
  - non-200 status
  - invalid JSON or schema
  - `allow: false`
  - a non-empty `transcode`
- On acceptance, the engine replies `onStatus NetStream.Publish.Start`, resumes reads and starts the startup and no-media timers. On denial, it replies `onStatus NetStream.Publish.BadName` and closes the connection with reason `rejected`.
- No hook result is cached, and failed hook calls are not retried. OBS does not retry a denied first publish (O5).

## 5. Media pipeline

### 5.1 FLV parsing

- **Video:**
  - Frame type 5 (info/command frame) is ignored.
  - AVC packet type 0 is the decoder config (avcC). Type 1 is NALUs with a signed 24-bit composition time. Type 2 (end of sequence) is ignored.
- **Audio:** AAC packet type 0 is the AudioSpecificConfig; type 1 is a raw frame.
- **SPS parsing** (for width and height only):
  - Remove emulation-prevention bytes.
  - Skip High-profile scaling lists.
  - Apply frame cropping, so 1080p yields 1920×1080, not 1920×1088.

### 5.2 Timebase

- **Video:** 90 kHz timescale, converted from RTMP ms, with signed composition offsets.
- **Audio:**
  - Timescale = the AAC sample rate.
  - Audio DTS = base + n × 1024.
  - When the RTMP timestamp runs ahead of the computed DTS by more than one frame, the DTS is moved forward. It is never moved backward.
- **Monotonicity:** a raw RTMP timestamp that decreases within a track gives `protocol_error`.
- **Duration limit (64-bit decode time):** decode times are 64-bit (`tfdt` version 1). A 32-bit `tfdt` would wrap after 13.25 h at 90 kHz. The 32-bit RTMP ms timestamp wraps only after about 49.7 days, beyond the 48 h safety cap, so RTMP timestamp wrap is not handled.

### 5.3 fMP4

- **Init segment:** one init segment holds both tracks: `ftyp`, then `moov` (`mvhd`; per track `tkhd`, `mdia` with `avc1/avcC` or `mp4a/esds`; `mvex/trex`).
- **Part:**
  - A part is a `moof` plus an `mdat`.
  - Each `traf` has:
    - `tfhd`: track_ID and the `default-base-is-moof` flag (0x020000).
    - `tfdt` version 1.
    - `trun` version 1, with `data_offset`, per-sample duration, size and flags (sync vs non-sync for video), and a signed composition offset.
  - A track with no samples in a part gets no `traf`.
  - A segment is the concatenation of its parts. This is valid because of `default-base-is-moof`.
- **Sample duration:** the next sample's DTS minus its own, so one sample per track is buffered. A buffered sample that must be flushed before its successor arrives (at a part cut, a config change or close) gets this duration:
  - video: the previous frame's duration, or 1/30 s for a single frame
  - audio: 1024 samples

### 5.4 Codec config change (R3.4)

- **Before ready:** the stored config is replaced; no discontinuity.
- **After ready:** on a config that differs byte-for-byte from the current one:
  1. The open part and segment are flushed and closed (if non-empty).
  2. The pipeline enters a pending-reconfiguration state. Both the AVC and the AAC config may update while it is pending. Video frames are dropped until a keyframe arrives.
  3. When the next keyframe arrives, it starts a new segment with exactly **one** new init version, one `EXT-X-DISCONTINUITY` and one `EXT-X-MAP`. Audio DTS is re-based in the new sample-rate timescale.
- **Repeated config:** an identical, repeated config is ignored.

### 5.5 Stream start

Video frames before the first keyframe are dropped.

## 6. LL-HLS output (R5)

### 6.1 Cutting rules

- **Parts:**
  - The cut is decided when a video frame arrives. The part is closed **before** adding that frame if the frame would make the part longer than `PART-TARGET`. Default `PART-TARGET` = 0.5 s.
  - A part covers the audio samples whose DTS is before the cut point.
  - `INDEPENDENT=YES` is set only when the part starts with a keyframe.
- **Segments:**
  - If the arriving frame is a keyframe and the segment has reached its target (default 2 s), the segment is closed and the frame starts segment msn+1.
  - Otherwise the frame starts the next part of the same segment. A short final part before a keyframe boundary is allowed by the HLS spec.
- **Preload hint:** because the cut is decided on an arriving frame, the URI of the next part is always known when the hint is written. A hinted part is therefore always produced unless the connection closes.
- **Inter-frame gaps (design decision):** OBS drops B/P frames under congestion (O6), so an inter-frame gap can exceed `PART-TARGET`.
  - Sample timestamps are kept true: the timeline and A/V sync stay correct. The part containing the gap is published with its real duration, even if that exceeds `PART-TARGET`.
  - This is a deliberate, logged exception: correct media timing is preferred over the tag limit in that rare case.
  - Under normal frame cadence, parts satisfy the HLS spec Part Target rules.
  - (P8) Variable frame gaps could end a part past `PART-TARGET` (found on iOS); the part is then closed before the last frame. See `media-engine-core_P8-part-target_design.md`.
- **Maximum segment duration:**
  - The default is 12 s, giving `EXT-X-TARGETDURATION:12`. This accepts the OBS default GOP of 250 frames at ≥ 20.9 fps (O7, T3).
  - It is checked on every arriving video frame: if the open segment would exceed it, the connection closes immediately with `protocol_error`, without waiting for a keyframe.
  - Documentation recommends a 2 s keyframe interval.

### 6.2 Playlist

- **Paths (R5.2, R5.4):** `/live/{connectionId}/llhls.m3u8`, `init-{v}.mp4`, `seg-{msn}.m4s`, `part-{msn}.{i}.m4s`. All playlist URIs are relative.
- **Tags:**
  - `EXT-X-VERSION:6` (§8: `EXT-X-MAP` without I-FRAMES-ONLY needs 6; §6.2.1: not higher than needed).
  - `EXT-X-TARGETDURATION`.
  - `EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=<3×PART-TARGET>`.
  - `EXT-X-PART-INF`, `EXT-X-MEDIA-SEQUENCE`, `EXT-X-DISCONTINUITY-SEQUENCE`.
  - `EXT-X-MAP`: the active map is emitted before the first listed segment and again after each discontinuity.
  - `EXT-X-PROGRAM-DATE-TIME`: on the first listed segment and after each discontinuity.
  - `EXT-X-PRELOAD-HINT`.
- **Part listing:** `EXT-X-PART` tags are listed for a segment while the media after it is ≤ 3 × TARGETDURATION (§6.2.2). Evicted parts and segments stay downloadable for 3 × TARGETDURATION after their tags are removed (§6.2.2).
- **Window (invariants after every eviction):**
  - The remaining segments total ≥ 3 × TARGETDURATION (HLS spec minimum); the extra segment count is configurable.
  - `DISCONTINUITY-SEQUENCE` increases for each evicted discontinuity.
  - The active `EXT-X-MAP` precedes the first listed segment.

### 6.3 Blocking reload and held requests

| Request | Behavior |
|---|---|
| Invalid parameters, or `_HLS_part` without `_HLS_msn` | 400 `no-store` |
| `_HLS_msn` > last listed msn + 2, or `_HLS_part` beyond the Advance Part Limit (3 / PART-TARGET = 6) | 400 `no-store` (§6.2.5.2) |
| `_HLS_msn` only | Held until segment msn is complete |
| `_HLS_msn` + `_HLS_part` | Held until that part exists. A part index beyond the segment's final part is treated as part 0 of the next segment (§6.2.5.2) |
| Any blocking parameters on a playlist that has `ENDLIST` | Ignored; the final playlist is returned (§6.2.5.2). Malformed values still get 400 |
| Hinted, not-yet-produced part | Held until produced |
| Any other unknown part or segment | 404 `no-store` |
| Hold timeout (shared, configurable; default 3 × TARGETDURATION, §6.2.5.2) | 503 `no-store` |
| Client disconnects while held | The waiter and its timer are removed |

### 6.4 Connection close and retention

- **Closed before ready:** all requests for that connection return 404 `no-store`.
- **Closed after ready:**
  1. Buffered samples are flushed into a final part.
  2. The open segment is finalized (`EXTINF` + `seg-{msn}.m4s`).
  3. `EXT-X-PRELOAD-HINT` is removed and `#EXT-X-ENDLIST` is appended.
  4. Held playlist requests get the final playlist. Held part requests get 404 `no-store`.
- **Retention:** output stays readable for the retention time (default 60 s, R5.8), then returns 404 `no-store`.

### 6.5 Headers

| Response | Content-Type | Cache-Control |
|---|---|---|
| `llhls.m3u8` without blocking parameters | `application/vnd.apple.mpegurl` | `no-cache` |
| `llhls.m3u8` with `_HLS_msn` | `application/vnd.apple.mpegurl` | `public, max-age=1` |
| init / segment / part | `video/mp4` | `public, max-age=31536000, immutable` |
| any error | — | `no-store` |

All responses send `Access-Control-Allow-Origin: *` (fixed). Media is not credentialed, and standalone browser playback needs it.

### 6.6 Memory

Memory is bounded per connection by the window plus retention.

## 7. Verification

Each item exists because removing it would leave the listed requirement unverified.

| # | What | Requirement | Method |
|---|---|---|---|
| V1 | An FFmpeg publish yields a playlist; ffprobe decodes init + part and init + segment as avc1 and mp4a | R3.1, R5.1 | integration |
| V2 | Hook deny, unreachable, timeout, invalid response and non-empty `transcode` all deny the publish with `rejected`; the hook request carries all R4.2 fields; the stream key is absent from logs | R2.3, R4.1–R4.3, R4.6, R4.7 | integration |
| V3 | Playlist rules (part durations under normal cadence, EXTINF ≤ TARGETDURATION, INDEPENDENT, preload hint, relative URIs); every §6.3 row; window invariants (remaining ≥ 3 × TARGETDURATION, `DISCONTINUITY-SEQUENCE`, top `MAP`); §6.4 close behavior; §6.5 headers; 404 after retention | R5.1, R5.3, R5.4, R5.7, R5.8 | cutter unit tests with synthetic samples; HTTP integration tests |
| V4 | Default config accepts `-g 250` at 30 fps; a GOP above the maximum closes with `protocol_error` mid-segment, without a second keyframe | R5.1 | pipeline (T3) and RTMP integration (T4) |
| V5 | A codec config change gives exactly one DISCONTINUITY + new MAP, even when AVC and AAC change together; an identical repeated config is ignored; both sides decode | R3.4 | pipeline test with tags from FFmpeg-generated FLV files |
| V6 | Pre-publish idle closes silently; startup timeout (including a video-only `-an` stream) and no-media timeout (SIGSTOP on FFmpeg) close with `timeout` | R3.1, R3.5 | integration |
| V7 | A graceful FFmpeg quit is classified `unpublished`; kill -9 is classified `disconnected` | close classification | integration |
| V8 | Two simultaneous connections with the same key get distinct `connectionId`s and isolated outputs; closing one does not affect the other | R2.2, R3.6, R4.5 | integration |
| V9 | hls.js with `lowLatencyMode` keeps playing in headless Chrome without fatal errors; latency is recorded, not gated. Plus one human check with OBS at default settings | P1 acceptance | E2E + manual runbook |
| V10 | Unsupported video or audio codec, Enhanced-RTMP header, malformed tag, decreasing timestamp, invalid handshake version, invalid command order and oversized message all close with `protocol_error` | R3.3 | RTMP and pipeline tests |

Not tested separately: AMF0 round trips, config parsing and other thin wrappers. They are covered by the tests above.

## 8. Non-functional

- P1 does not optimize for performance or concurrency. Memory is bounded by the window plus retention.
- The hook is the only external dependency; it fails closed, with no cache and no retry.
- Secrets (the hook secret) live only in config files. The repository holds only `config.example.json` with fake values.

## 9. Review record

Implementation (T4): spec values were verified against draft-pantos-hls-rfc8216bis-22, and the design above was updated where the spec differed (part beyond the final part, the evicted-part grace period, directives ignored after ENDLIST, version 6). The cutter closes a segment at a keyframe ≥ target − half a frame duration, to absorb ms rounding. Phase review fixes: the Advance Part Limit is measured from the last produced part, and already-satisfied requests are served first; a config-change flush emits the hint for part 0 of the next segment; the maximum-duration check includes the arriving frame's duration.

Round 1 (independent read-only review): F1–F14 accepted. F4c was decided as "keep true timestamps; allow an overrun only for inter-frame gaps". Removed: `onMetaData` parsing, the P1 codec string, stream-key hashing in logs and configurable CORS. Kept: hook Bearer authentication (needed so the backend can authenticate the engine). V10 added; V1–V8 extended; T2–T4 acceptance re-ordered (tasks file).
