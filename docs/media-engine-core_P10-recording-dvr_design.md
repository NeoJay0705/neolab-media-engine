# P10 recording-dvr — Design

Status: CONFIRMED by the user after read-only review round 1. Requirements: `media-engine-core_requirements.md` R4.9, R5.16–R5.19, R7.3 (P10), R9.4 (P10), R9.5 (P10), R10.6 (P10); evaluation §11.5.

## 1. Decisions

| # | Item | Decision | Reason |
|---|---|---|---|
| D1 | Module | New `src/recording/`: `storage/` (object store clients), `recorder.ts` (one per node). The recorder observes the `HlsStore` like the metadata hub; `main.ts` installs one store observer that calls the hub, then the recorder | The store already reports every init and segment end with its `streamId`; no change to the media path |
| D2 | Hook | `record` must be a boolean when present, else `hook_invalid` (R4.3). `RtmpConnection.onAdmission` checks `record: true` without `recording.storage` **before** the T1 transcoding lease: it sets `streamId`, emits admission result `denied` and closes with `rejected`, detail `record_unsupported`. Otherwise the flag reaches the sink factory in the sink info, which calls `recorder.track(connectionId, streamId)` | R4.9; checking before T1 keeps the close reason exact and `closed` carries `streamId` (R6.1) |
| D3 | What is uploaded | The recorder keeps `{ initVersion, discontinuity, programDateTime }` from each `segmentStart` (the `segmentEnd` change does not carry them). On an `init` change: the init bytes (`getInit`). On a `segmentEnd` change: the segment bytes (`getSegment`, copied at once, so later eviction does not matter). A gap segment (`segmentEnd.gap`) has no object and gives a `gap` entry (not counted as dropped). Keys: `<prefix>` + the R5.4 relative path (`live/<cid>/[r<id>/]init-<v>.mp4`, `…/seg-<msn>.m4s`) | R5.16, R7.3. The same relative paths as the live output, so DVR/VOD playlists reuse the engine's URIs |
| D4 | Object headers | Media: `Content-Type` `video/mp4` (init) / `video/iso.segment` (segment); index: `application/json`. All: `Cache-Control: public, max-age=31536000, immutable` (as the engine's HTTP media) | Objects never change (keys are never reused); the CDN reads them directly |
| D5 | Upload queue | One ready FIFO per node, at most `recording.maxConcurrentUploads` requests in flight. Init state per `(connection, rendition, version)`: `pending` \| `uploaded` \| `dropped`. A segment whose init is `pending` waits outside the FIFO; it enters the FIFO when the init is uploaded and is dropped when the init is dropped; a later segment of a `dropped` init is dropped at once. Memory (`bufferBytes`) = bytes of every held item (waiting, queued, in flight, backing off). A segment that would exceed `recording.maxBufferBytes` is dropped at once (queued items are kept). Inits and index objects are always admitted, counted in `bufferBytes`, and share the concurrency limit | R5.18; no head-of-line blocking across connections; fMP4 segments need their init |
| D6 | Retry | A failed attempt (status not 2xx, network error, or `recording.requestTimeoutMs`) is retried after 1 s, doubling to 10 s, until `recording.retryTimeoutMs` after the first attempt; then the item is dropped. An item backing off holds no concurrency slot. Every failed attempt counts in the failure metric | R5.18 retry limit; a permanent error (403) ends in a bounded time |
| D7 | Notifications | Per recorded connection, consecutive `rseq` from 1: `recording_init` (uploaded init) and `recording_segment` (`status` `uploaded` \| `dropped` \| `gap`), emitted when the item settles | R7.3 (P10). A gap in `rseq` tells a subscriber to read the index (R5.19) |
| D8 | Index (R5.19) | Delta objects `<prefix>live/<cid>/index-<seq>.json`, `seq` from 0, each listing the entries settled since the previous written index. At most one index write per connection in flight: a periodic tick (`recording.indexIntervalMs`, only when entries are pending) is skipped while one is in flight. A dropped periodic index's entries go into the next one (new `seq`; keys are never reused). After the connection ended, all its items settled and no index write is in flight, the final index (`complete: true`, `total` = segment entries of the connection) is written; when it is dropped, the recording stays incomplete and the connection is forgotten | Deltas keep engine memory per connection small (a 24 h stream has about 200,000 entries). Readers union all `index-*.json` of the connection, deduplicated by `(rendition, msn)` and `(rendition, version)`; complete when the `complete` object exists and the union has `total` segment entries |
| D9 | Connection end | `recorder.closed(connectionId)` is called from the RTMP lifecycle `closed` in `main.ts`: a tracked connection that never had a store change is forgotten without objects or notifications. A visible connection is finalized after its store `ended` change (D8) | The store reports nothing for a connection that never became visible; segments of a closed connection are still uploaded (R5.18) |
| D10 | Metadata hub | `hub.recording(connectionId, streamId, message)`: for each subscription whose filter matches `streamId`, not ending and not coalescing, the message is queued (batched as usual); while coalescing it is dropped. Not part of snapshots, no `ver`, also for connections the subscription does not know or that were removed after R5.8 retention | R7.3 (P10): timely only, loss detected by `rseq` |
| D11 | Shutdown (R9.4) | `closing()` runs `recorder.close(shutdown.recordingFlushTimeoutMs)` before `metadata.close()`: stop the index timer, finalize every visible tracked connection (forget the others), wait for all items and final indexes. At the deadline, in-flight requests are aborted; every unsettled segment (waiting, queued, backing off, in flight) is reported `dropped` and counted; unwritten indexes are abandoned (incomplete) | R5.18, R9.4. The metadata flush then delivers the drop notifications |
| D12 | S3 client | In-repo `ObjectStore.put(key, body, { contentType, cacheControl, signal })` (an `AbortSignal` for D6 timeouts and D11 aborts). `S3Store`: single `PUT` per object, AWS Signature V4 (`AWS4-HMAC-SHA256`, signed `x-amz-content-sha256`) with `node:crypto` and global `fetch`; virtual-hosted or path-style URL. GCS: endpoint `https://storage.googleapis.com`, HMAC key, region `auto` | No runtime dependencies (P1 rule). GCS accepts `AWS4-HMAC-SHA256` with HMAC keys (https://cloud.google.com/storage/docs/authentication/signatures) |
| D13 | Dir store | `type: "dir"`: writes `<path>/<key>` through a temporary file and rename; development and tests only | R5.17 |
| D14 | Not reloaded | Storage settings and keys need a restart (SIGHUP ignores the changes with the existing warning) | R9.7 does not list them |

## 2. Configuration

| Key | Default | Bounds / notes |
|---|---|---|
| `recording.storage` | absent = recording disabled | `{ type: "s3", endpoint, region, bucket, accessKeyId, secretAccessKey, pathStyle (false), prefix }` or `{ type: "dir", path, prefix }`. `endpoint`: an `http(s)` URL. `bucket`: non-empty, no `/` or whitespace. `prefix`: default `""`; otherwise `[A-Za-z0-9._/-]+` without a leading `/`, `..` or `//`; a `/` is appended when missing |
| `recording.maxBufferBytes` | 1073741824 (1 GiB) | ≥ 16 MiB. Sizing: node upload bytes/s × tolerated outage (100 streams × 6 Mbit/s ≈ 75 MB/s → about 14 s) |
| `recording.maxConcurrentUploads` | 64 | 1–1024 |
| `recording.retryTimeoutMs` | 60000 | 1000 – 2147483647 |
| `recording.requestTimeoutMs` | 15000 | 1000 – 2147483647 |
| `recording.indexIntervalMs` | 60000 | 1000 – 2147483647 |
| `shutdown.recordingFlushTimeoutMs` | 10000 | 0 – 2147483647; add it to the orchestrator grace period |

## 3. Wire formats

Metadata messages (protocol version stays 2; old subscribers ignore new types). `key` is the full object key (prefix included).

```text
recording_init:    { type, connectionId, streamId, rseq, rendition, version, key }
recording_segment: { type, connectionId, streamId, rseq, rendition, msn, status, key?, initVersion, discontinuity, programDateTime, durationSec }
```

Index object:

```text
{ version: 1, nodeId, bootId, connectionId, streamId, seq, complete, total?,
  inits:    [ { rendition, version, key } ],
  segments: [ { rendition, msn, status, key?, initVersion, discontinuity, programDateTime, durationSec } ] }
```

## 4. Metrics (R10.6)

| Metric | Type |
|---|---|
| `engine_recording_segments_dropped_total` | counter |
| `engine_recording_upload_failures_total` | counter (each failed attempt, media and index) |
| `engine_recording_buffer_bytes`, `engine_recording_buffer_limit_bytes` | gauges; 0 when recording is disabled |

## 5. Verification

| # | Check | Requirement | Why it is kept |
|---|---|---|---|
| V1 | `S3Store` PUT to a local S3-compatible service that validates SigV4 (Docker, in `test/e2e/`): bytes and headers read back equal; a wrong secret fails | R5.17 | The only proof that the signer interoperates; GCS uses the same signer |
| V2 | Recorder, real `HlsStore`, fake store: every init and complete segment of every rendition put once with the D3 key and the store's bytes; gap → no object, `gap` entry; unrecorded or never-visible connection → nothing; notification fields; consecutive `rseq` | R5.16, R7.3 | Core contract |
| V3 | Recorder failures (fake store): retry then success; retry timeout → `dropped`; memory limit → incoming segment dropped, init admitted; dropped init → waiting and later segments dropped; metric callbacks on each trigger | R5.18, R10.6 | Each failure rule is a separate branch |
| V4 | Index: periodic delta; no second write while one is in flight; final `complete` with `total` after an in-flight periodic index; a dropped periodic index's entries in the next one; final index dropped → no further writes; union equals all entries | R5.19 | Completeness of the record |
| V5 | Hub unit (`backlogThresholdBytes`): recording messages reach matching subscriptions only, not in snapshots, dropped while coalescing, delivered for a removed connection. Process: SIGTERM with a hanging store exits within the bound and the drop notifications arrive before the subscription ends | R7.3, R9.4 | Delivery rules and the shutdown order across `main.ts` |
| V6 | Admission: `record: true` without storage → `rejected` (`record_unsupported`, `streamId` in `closed`); non-boolean → `hook_invalid`; `record: false` → no upload | R4.9 | Fail-closed rule |
| V7 | E2E: FFmpeg publish (source + one transcoded rendition, CPU) with `record: true` to a `dir` store in a temporary directory (deleted afterwards); after close, a VOD playlist per rendition built from the index objects plays in hls.js to the end, duration within one segment of the published duration | R5.16, R5.19 | Proves the recording is playable, the purpose of the phase |

`npm test` and `npm run test:e2e` stay green. GCS is not tested automatically; a manual check is described in the operations document.

## 6. Non-functional notes

- Recording adds node upload bandwidth (the sum of rendition bitrates per recorded stream) and HTTPS CPU in the engine process; the P4/P9 capacities are without recording. Measuring capacity with recording is not required.
- Out of scope: server-side encryption options.
