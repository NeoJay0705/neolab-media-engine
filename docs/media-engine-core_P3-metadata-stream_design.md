# P3 metadata-stream — Design

Status: CONFIRMED after read-only review round 1 (§10). D1–D4 were confirmed by the user; D5, the non-functional scope (§9) and the grace formula (§6.2) were decided from requirement first principles at the user's delegation.
Requirements: `media-engine-core_requirements.md` §14 P3. Builds on the P1 and P2 designs; P1/P2 behavior is unchanged unless stated here.
Scope: R7, R8.2 (metadata authentication), R9.6 (subscribable while draining), R9.4 (metadata flush at exit), R3.4 / R4.5 / R5.4 in metadata.

## 1. Decisions

| # | Item | Decision | Reason |
|---|---|---|---|
| D1 | Transport (R7.1) | One long-lived HTTP/1.1 response per subscription on the **control** listener: `POST /v1/metadata/subscribe`, response body is NDJSON (one JSON array = one batch per line). The filter is in the request body; changing it means a new request (R7.2). No new dependency | Confirmed by the user. Fits the P2 listener layout (P2 D1) and needs no WebSocket library. Node.js does not cut a streaming response after the request is complete (fact N5) |
| D2 | Shard hash (R7.2) | Stream `s` is in shard `k` of `n` when `fnv1a32(utf8(s)) mod n = k` (FNV-1a, 32 bit, offset basis 2166136261, prime 16777619, unsigned) | Confirmed by the user. Engine and playlist server must compute the same function |
| D3 | Credential | A fourth shared secret `metadata.secret` (playlist server → engine), `Authorization: Bearer`, constant-time compare, never logged. `control.secret` does not open the metadata route and `metadata.secret` does not open the control API | Confirmed by the user. R8.2; the playlist server and the backend are different callers |
| D4 | Exit flush (R9.4) | At SIGTERM/SIGINT exit, pending metadata is sent and every subscription response is ended, bounded by `shutdown.flushTimeoutMs`, **before** the listeners close | Confirmed by the user. The P2 listener close destroys open HTTP connections after 1 s |
| D5 | Version (R7.6) | "Per-connection" is read as per **ingest connection** (`connectionId`, the term of R2.2): every output connection has a monotonic `ver` that increases by 1 with each state change | A state version lets the consumer tell which incrementals a snapshot already contains, also across re-subscription and coalescing. A per-subscription counter would only repeat what TCP already guarantees |
| D6 | Bitrate (R7.3) | Measured, not encoder-declared: each part carries `bytes`; each complete segment carries `bitrate` = round(bytes × 8 / durationSec) bit/s (0 when the duration is 0) | P1 removed `onMetaData` parsing. Part bytes make a measurement possible from `ready`, before the first segment completes |
| D7 | Message model | Per-connection messages. A full `stream` message (the current playlist window) is sent when the subscriber does not yet know a connection or after coalescing; otherwise incremental messages that mirror the store changes | One state model for snapshot (R7.6), first appearance and coalescing (R7.5) |
| D8 | Scale | Single process; no extra concurrency design. Memory per subscription is bounded (§5) | R7.5, R10.3. Capacity and N/T are measured in P4 |

## 2. Configuration (additions)

Validated at start (fail fast). `config.example.json` holds fake values.

| Key | Default | Rule |
|---|---|---|
| `metadata` | required | object |
| `metadata.secret` | required | non-empty string |
| `metadata.batchMaxMessages` (N) | 100 (provisional) | integer 1 … 10000 |
| `metadata.batchMaxWaitMs` (T) | 20 (provisional) | integer 1 … 60000 |
| `metadata.noProgressTimeoutMs` | 30000 | integer 1000 … 2147483647 |

The backlog threshold (§5.2) is a fixed constant of 1 MiB (R7.5 asks for a threshold, not a setting); the hub constructor accepts an override (≥ 64 KiB) for tests only.

`node_up.endpoints` gains `metadata` = `new URL("/v1/metadata/subscribe", advertise.controlUrl).href`. The log redaction keys gain `metadataSecret`.

## 3. Engine-side data (pipeline and store)

### 3.1 Init information (R7.3 codec, resolution; R3.4)

`PipelineOutput.init(version, bytes, info)` gains `info = { codecs, width, height }`, computed when the init segment is built:

- AVC: `avc1.` + `raw.subarray(1, 4).toString("hex")` (profile, compatibility, level; two lowercase hex digits each), e.g. `avc1.64001f`.
- AAC: `mp4a.40.` + decimal `objectType` from the AudioSpecificConfig, e.g. `mp4a.40.2`.
- `codecs` = `"<avc>,<aac>"`; `width`/`height` from the SPS (P1).

The store keeps `info` next to the init bytes.

### 3.2 Store observer and version

`store.output(connectionId, streamId)` also takes the `streamId` (the sink factory has it). `HlsStore` gets one optional observer (set once by `main.ts`). Every `ConnectionState` has `ver`, starting at 0. Each change below increments `ver` and then calls the observer synchronously with `(cid, streamId, ver, …)`:

```text
init         { version, info }
segmentStart { msn, initVersion, discontinuity, programDateTime }
part         { msn, index, durationSec, independent, bytes }
hint         { msn, index }
segmentEnd   { msn, durationSec, bitrate, mediaSequence, discontinuitySequence }   // window after a possible eviction
ended        {}                    // end() first reports segmentEnd for every segment it completes
```

`removed(cid, streamId)` (retention expired, R5.8) does not change `ver`. A connection closed before its first segment was announced produces no observer call (it never had output, P1). `store.close()` at exit does not call the observer.

`store.snapshot(cid)` returns the state for the `stream` message (§4.3): the playlist view, `streamId`, `ver`, the init infos of all retained init versions, part `bytes`, segment `bitrate` and the `ended` flag.

## 4. Subscription protocol

### 4.1 Request

`POST /v1/metadata/subscribe`, `Authorization: Bearer <metadata.secret>`, JSON body (≤ 64 KiB, else 413), exactly one of:

- `{ "streamIds": [ "<id>", … ] }` — 1 … 1000 non-empty strings (duplicates are ignored);
- `{ "shard": { "k": <int>, "n": <int> } }` — 1 ≤ n ≤ 65536, 0 ≤ k < n.

Anything else → 400 `invalid_body`. Other methods → 405. While the hub is closing (§6.2) → 503 `shutting_down`. Subscriptions are accepted in every draining mode (R9.6); the hub does not look at the draining state.

### 4.2 Response and snapshot

200, `Content-Type: application/x-ndjson`, `Cache-Control: no-store`, chunked. Each line is one batch: a JSON array of messages.

On subscribe, in one synchronous turn and written at once (no T wait, lines of ≤ N messages):
1. `hello`.
2. For each matching connection that has output (live or within retention): `stream`, followed by `closed` when it has ended.
3. `snapshot_end`.

Afterwards only incrementals, `stream` and `closed` messages follow. The coalescing check (§5.2) starts after `snapshot_end` was written.

### 4.3 Messages

All URIs are relative (R5.4): `base` is the connection directory relative to the media origin root; file URIs are relative to `base`, exactly as in the engine's own playlist.

```text
hello:         { type, nodeId, bootId }
snapshot_end:  { type }
stream:        { type, ver, connectionId, streamId, base: "live/<cid>/",
                 targetDuration, partTarget, mediaSequence, discontinuitySequence,
                 inits:    [ { version, uri, codecs, width, height } ],
                 segments: [ { msn, initVersion, discontinuity, programDateTime, complete,
                               durationSec, bitrate?, uri?,          // bitrate and uri: complete segments only
                               parts: [ { index, durationSec, independent, bytes, uri } ] } ],
                 hint: { msn, index, uri } | null, ended }
init:          { type, ver, connectionId, version, uri, codecs, width, height }
segment_start: { type, ver, connectionId, msn, initVersion, discontinuity, programDateTime }
part:          { type, ver, connectionId, msn, index, durationSec, independent, bytes, uri }
hint:          { type, ver, connectionId, msn, index, uri }
segment_end:   { type, ver, connectionId, msn, durationSec, bitrate, uri, mediaSequence, discontinuitySequence }
closed:        { type, ver, connectionId }       // the connection ended; the playlist gets ENDLIST
```

`programDateTime` is epoch ms. `mediaSequence` is the oldest available segment (R7.3 sliding window). A `part` equal to the current hint clears the hint; `closed` clears it. `nodeId`/`bootId` in `hello` apply to every message of the subscription.

**Consumer rule (R7.6):** `stream` replaces the connection's state and sets `lastVer = ver`. Any other message of that connection with `ver ≤ lastVer` is already contained and is ignored for state (a `closed` is still the close notification); `ver = lastVer + 1` is applied; `ver > lastVer + 1` happens only for a `closed` whose connection was removed during coalescing (§5.2; the state no longer exists, so no newer `stream` precedes it): the consumer marks the connection ended. Any other gap never happens (the engine guarantees it; a consumer treats it as an error and re-subscribes). Applying the messages to an empty state reproduces the engine's playlist state; rendering it with the P1 playlist rules gives the engine's `llhls.m3u8` with URIs prefixed (V1).

R3.4: a codec change appears as a new `init` and a `segment_start` with `discontinuity: true` and the new `initVersion`. R4.5: messages are keyed by `connectionId`; two connections of the same `streamId` (takeover) are independent states, and `closed` of one never touches the other.

### 4.4 Filtering, first appearance and `closed`

A connection matches a subscription when its `streamId` is in the set or in the shard. Per subscription the hub keeps `known: Map<cid, { closedSent }>`.

- A store change of a matching connection not in `known` sends one `stream` (taken after the change) instead of the change, and adds it to `known`; `init` changes of an unknown connection are dropped (the later `stream` contains the inits).
- Every known connection that ends gets exactly one `closed` message per subscription (`closedSent`).
- `removed` sends nothing; it deletes the connection from `known` once its `closed` was sent (otherwise after it was sent, §5.2).

## 5. Batching and slow consumers (R7.4, R7.5)

### 5.1 Batching

Incremental messages are queued per subscription. A batch is written when, at the end of the current store operation (checked in a microtask, so a `part` and the following `hint` stay together), the queue holds ≥ N messages, or T ms after the first queued message. A batch can therefore exceed N by the messages of one operation.

### 5.2 Backlog and coalescing

- After each write, if `res.writableNeedDrain && res.writableLength > backlog threshold` (1 MiB), the subscription enters **coalescing**. Changes then only add the `connectionId` to an ordered `dirty` set; an `ended` change also adds it to `pendingClosed` (with its `ver`). Nothing else is queued.
- On each `drain` event, the hub sends from `dirty` in insertion order, removing each entry as it is sent: if the state exists, `stream` (the connection becomes known). After each written batch, if the threshold condition holds again, it stops and waits for the next `drain`. When `dirty` is empty, it sends `closed` for every `pendingClosed` connection that is known and has `closedSent` false, then leaves coalescing.
- Memory per subscription is bounded by the threshold + one batch + the `dirty`/`pendingClosed`/`known` sets (each at most the number of output connections). `closed` is never lost (R7.5): it is queued, or kept in `pendingClosed` until sent.

### 5.3 No progress

While coalescing, every second the hub compares `res.writableLength` with the previous check. A decrease, or a `drain` event since the previous check, is progress and restarts the no-progress time (after a `drain` the hub refills the buffer, so the length alone can rise although the reader progressed). With no progress for `noProgressTimeoutMs`, the response is destroyed (log `metadata subscription stalled`). The check stops when coalescing ends or the subscription closes. A subscription that is not coalescing is never disconnected by the engine.

## 6. Control listener and exit

### 6.1 Listener

Order of checks (extends P2 §5): health as before; then the credential — `metadata.secret` when `pathname` is exactly `/v1/metadata/subscribe`, `control.secret` otherwise (401 before method checks, routing and body reads); then the body limit (64 KiB for the subscribe route, 4 KiB otherwise); then routing. A subscription ends when the client closes it (the hub removes it), at no-progress, or at exit.

### 6.2 Exit (extends P2 §6.2)

Step 4 becomes:

- 4a. `metadata.close(shutdown.flushTimeoutMs)`: the hub enters closing at once — new subscriptions get 503 and further store observer calls are ignored. Each subscription writes its queued batch, or, when coalescing, finishes §5.2 on `drain`; then `res.end()`. `close` resolves when every subscription response has emitted `finish` or `close`; at the deadline the remaining responses are destroyed.
- 4b. Close all listeners (P2 step 4).

Steps 5 (event flush) and 6 (exit) are unchanged. All ingest connections are closed before step 3, so every `closed` message is queued before 4a. The orchestrator grace period becomes **≥ `maxDrainWaitMs` + 2 × `flushTimeoutMs` + 1 s** (operations notes updated). API draining changes nothing in the hub.

## 7. Example playlist builder (tests and demos only)

`examples/playlist-builder/`:

- `state.mjs`: a pure reducer (`apply(state, message)`, with the §4.3 consumer rule) and `render(connectionState, uriPrefix)` that implements the P1 playlist rules (same tags, part listing rule, `MAP`/`PROGRAM-DATE-TIME` placement, `ENDLIST`/hint). Used by the builder and by the tests.
- `server.mjs`: exports `startPlaylistBuilder(config)` (config: `listen`, `metadataUrl`, `metadataSecret`, `mediaUrl`, `filter`); the CLI entry reads a config file. It subscribes once, applies every batch and serves `GET /live/{connectionId}/llhls.m3u8` with blocking reload (`_HLS_msn`/`_HLS_part` held until present, at most 3 × TARGETDURATION → 503; ended → returned at once). URIs are absolute: `new URL(base + uri, mediaUrl + "/")` with `mediaUrl` normalized (no trailing `/`). `Cache-Control: no-cache`, `Access-Control-Allow-Origin: *`. A `ver` gap is logged as an error and the subscription is ended; only the CLI exits (code 1). When the subscription ends, it keeps serving its last state.
- It uses only the metadata stream; it never requests the engine's playlist. Tests get the `connectionId` from the control API.

## 8. Verification

Process-level items run the built `dist/main.js`. "Why kept": which requirement would be unverified without it, and why no other item covers it.

| # | What | Requirement | Why kept | Method |
|---|---|---|---|---|
| V1 | FFmpeg → engine. Builder A subscribes by `streamIds` before the publish; builder B by shard `0/1` after `ready`. hls.js plays builder A's playlist (live, `lowLatencyMode`) with `currentTime` advancing. After FFmpeg ends, the final playlists of A and B with the `mediaUrl + "/" + base` prefix removed are byte-identical to the engine's final `llhls.m3u8`; no URI in the received messages has a scheme or host | R7.3, R7.6, R5.4, §14 acceptance | The §14 acceptance; the only end-to-end proof that metadata alone suffices. B covers a non-empty snapshot followed by incrementals | e2e (Playwright) |
| V2 | (in-process, store + hub + `state.mjs`) `hello`, `snapshot_end`; per-connection `ver` contiguous for incrementals; at checkpoints during a synthetic stream (parts, segments, eviction, a codec change, close), `render(reduced state)` equals `renderPlaylist(store view)`; a subscription opened mid-stream converges the same way; a codec change gives `init` (new `codecs`/size) + `segment_start` with `discontinuity`; part `bytes` and segment `bitrate` (including the 0-duration case); exactly one `closed` per known ended connection, also for one ended before subscribing | R7.3, R7.6, R3.4, R7.5 (closed) | Deterministic coverage of every message type and field that V1 cannot observe (eviction, codec change, bitrate) | in-process |
| V3 | Filter: FNV-1a vectors (`""` → 0x811c9dc5, `"a"` → 0xe40c292c, `"foobar"` → 0xbf9cf968); `streamIds` and shard subscriptions receive exactly the matching streams over one subscription; two connections with the same `streamId` are separate states and closing the older one sends `closed` only for it | R7.1, R7.2, R4.5 | The hash must match the documented function exactly; R4.5 isolation in metadata is not checked elsewhere | in-process |
| V4 | Batching with fake timers: a batch is written at ≥ N messages at the end of an operation, or after T ms; a `part` and its `hint` are never split; the initial snapshot is written without waiting T | R7.4, R7.6 | The only check of N/T | in-process |
| V5 | Slow consumer (threshold override, a real TCP client that stops reading long enough to fill the kernel buffers): the queue stops growing while the stream continues; after reading resumes, the subscriber gets `stream` for dirty connections and `closed` for a connection that closed during the pause (also when it was removed during the pause), `ver` rules hold, and the reduced state renders equal to the engine. A client that never reads is disconnected after `noProgressTimeoutMs`; a slowly reading client is not. `close(timeoutMs)` with a non-reading client resolves within `timeoutMs` + 1 s and destroys it | R7.5, R9.4 (bounded) | The only check of bounded memory, coalescing, the disconnect rule and the bounded exit flush | in-process (real HTTP) |
| V6 | No/wrong token → 401; `control.secret` on the subscribe route → 401; `metadata.secret` on `/v1/connections` → 401; an invalid body → 400; GET → 405; `metadata.secret` absent from the log; `node_up.endpoints.metadata` is the subscribe URL | R8.2 | The only check of the metadata credential and its separation from the control credential | process |
| V7 | SIGTERM with a live stream and an open subscription: the process stays up; a **new** subscription during the signal drain gets 200 + `hello` + the live stream's `stream`; after FFmpeg quits, both subscribers receive `closed`, then the responses end cleanly (no reset), then the process exits 0 | R9.6, R9.4 | The only check of subscribability while draining and of the exit flush on the real process. One drain mode suffices: the hub does not look at the draining state | process |
| V8 | Codec string from known avcC/ASC bytes (`avc1.64001f`, `avc1.42e00a` with a zero-padded byte, `mp4a.40.2`, an extended AAC object type); the pipeline passes `info` for the first init and for a codec change (FFmpeg-generated FLV fixtures; width/height equal the fixture sizes); config defaults and bounds of `metadata.*` | R7.3, R3.4, R7.4 | Media playlists do not carry `CODECS`, so V1 cannot detect a wrong codec string or size; defaults are requirement values | unit |

Not tested separately: the builder's blocking-reload 503 timeout (test scaffolding) and log wording.

## 9. Non-functional

- No performance work in P3; N/T are provisional (P4 measures them). Memory per subscription is bounded (§5.2). An initial snapshot is bounded by the number of matching connections × the playlist window.
- No new runtime dependency. The playlist server is trusted (authenticated); the number of subscriptions is not limited.
- `metadata.secret` lives only in config files.

## 10. Review record

Round 1 (independent read-only review), accepted:
- Coalescing: entry requires `writableNeedDrain` (otherwise `drain` never fires); the resume sends `dirty` in bounded steps (§5.2).
- `ver` is per ingest connection, carried by `stream` and every per-connection message; `hello`/`snapshot_end` have none; consumer rule defined (D5, §4.3).
- Part `bytes` so bitrate is measurable before the first segment completes (D6).
- `closed` semantics: exactly one per known ended connection, including connections already ended at subscribe and connections removed during coalescing (§4.2, §4.4, §5.2).
- Exit: the hub ignores store changes once closing; `close` resolves on `finish`/`close` of every response or the deadline (§6.2).
- The initial snapshot is written at once, and the coalescing check starts after `snapshot_end` (§4.2).
- Verification: bitrate (V2), pipeline → init info (V8), bounded exit flush (V5), new subscription during signal drain (V7); V1 prefix fixed.
- Observer calls carry `streamId`; hex zero-padding; no-progress timer reset; `metadataSecret` redaction key; builder URL normalization and no `process.exit` outside its CLI.
- Removed as not required: the `removed` wire message, the separate `evicted` message (folded into `segment_end`), the `maxBacklogBytes` setting (constant), the builder's `/streams` route.
- Tasks: affected files named; `main.ts` change rule clarified.

Decisions at the user's delegation (first principles):
- D5 kept: R7.6 asks for a version that makes the snapshot-to-incremental transition gap-free; a per-subscription counter adds nothing over TCP ordering, a per-ingest-connection state version does.
- §9 kept: R7.4 makes N/T provisional and P4 measures them; R7.5 bounds memory per subscription; no requirement limits the number of authenticated subscriptions.
- §6.2 kept sequential (metadata flush, listener close, event flush): it keeps the verified P2 order unchanged; the longer grace period is only a documented deployment value (R9.4).
