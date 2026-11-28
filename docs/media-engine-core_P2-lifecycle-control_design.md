# P2 lifecycle-control — Design

Status: CONFIRMED after read-only review (rounds 1–2); approval decided from requirement first principles at the user's delegation. Open choices (listener layout, health authentication, credentials, event transport, TLS layout, scale) were decided from requirement first principles at the user's delegation.
Requirements: `media-engine-core_requirements.md` §14 P2. Builds on `media-engine-core_P1-ingest-llhls_design.md`; P1 behavior is unchanged unless stated here.
Scope: R6, R8 (control API authentication), R4.4, R4.5 (takeover), R9, R3.2, R5.5, R5.6.

## 1. Decisions

| # | Item | Decision | Reason |
|---|---|---|---|
| D1 | Listeners | The media HTTP listener (for the Shield) stays as in P1. A new **control** HTTP listener serves the control API and the health endpoints. P3 adds the metadata stream to the control listener | R5.5 and R8.2 have different callers. Separate ports let the deployment restrict each one at the network level |
| D2 | Health authentication | Health endpoints require no credential | L4 LB and orchestrator probes often cannot send headers. They only reveal liveness and the draining state |
| D3 | Credentials | Three shared secrets, one per trust direction: `hook.secret` for engine → backend (hook **and** events), `control.secret` for backend → engine, `http.shieldSecret` for Shield → engine. All are sent as `Authorization: Bearer <secret>` and compared in constant time. No secret is ever logged | R4.1, R8.2, R5.5. Events and the hook authenticate the same party (the engine) to the same party (the backend) |
| D4 | Event transport | HTTP POST of JSON batches to `events.url`. One request in flight at a time, in sequence order. Delivery is at least once; the backend de-duplicates by `seq` | R6.2. One in-flight request keeps the order and makes gaps unambiguous |
| D5 | TLS | RTMPS is a **separate** listener next to plain RTMP, enabled by the presence of `rtmps`. The media HTTP listener has an optional `tls` block. The control listener has no TLS option (not required; it is reachable only on the private network, R8.2). Certificates are read once at start; a change needs a restart | R3.2, R5.6 |
| D6 | Scale | Single process, no extra concurrency design. Cross-node decisions are made by the backend; the engine only answers queries and executes terminations | R2.1, R10.3 |

## 2. Configuration (additions)

All new keys are validated at start (fail fast, as in P1). `config.example.json` holds fake values.

| Key | Default | Rule |
|---|---|---|
| `rtmp.stallTimeoutMs` | 5000 | integer 1 … 2147483647, **<** `rtmp.noMediaTimeoutMs` |
| `rtmp.maxConnectionDurationMs` | 172800000 (48 h) | integer 1 … 2147483647 |
| `rtmps` | absent (disabled) | object `{ host = "0.0.0.0", port = 443 (0 … 65535), certPath, keyPath }` |
| `http.shieldSecret` | absent (check disabled; a warning is logged at start) | non-empty string |
| `http.tls` | absent (cleartext) | object `{ certPath, keyPath }` |
| `control` | required | `{ host = "0.0.0.0", port = 8090 (0 … 65535), secret (required) }` |
| `events` | required | `{ url (required, http(s)), timeoutMs = 3000 (1 … 2147483647), bufferSize = 10000 (≥ 1) }`. Authenticated with `hook.secret` (D3) |
| `advertise` | required | `{ mediaUrl, controlUrl }`, http(s) URLs as reachable by the private services. Sent in `node_up` |
| `shutdown` | — | `{ maxDrainWaitMs? (1 … 2147483647; absent = unlimited, R9.4), flushTimeoutMs = 5000 (1 … 2147483647) }` |

`certPath` and `keyPath` are required non-empty strings in every TLS block (`rtmps`, `http.tls`). The upper bound 2147483647 exists because Node.js `setTimeout` turns larger values into 1 ms.

Certificate and key files that cannot be read or parsed stop the start with an error (exit code 1).

## 3. Connection lifecycle (engine side)

### 3.1 Registry and snapshot

The RTMP layer keeps a registry of every connection that has a `connectionId` and is not closed (RTMP and RTMPS together). This is the "connection count" used by draining. Connections before `publish` have no `connectionId`; they are not listed and not counted.

- A connection leaves the registry synchronously inside its logical `close()`, not when the socket finishes closing (a rejected connection may flush for up to 2 s, P1). The set of raw sockets kept for teardown is separate.
- A publish rejected for draining (§6.1) never enters the registry.

Snapshot (used by the control API and by events):

```text
{ connectionId, streamId | null,
  state: "admitting" | "publishing" | "ready",   // hook pending | admitted, not ready | ready (P1 definition)
  stalled: boolean,
  startedAt: <epoch ms when connectionId was assigned>,
  lastMediaAt: <epoch ms of the last audio/video message> | null }
```

### 3.2 New close reasons

`CloseReason` gains `terminated`, `max_duration` and `shutdown`. The first cause still wins (P1). P1's server shutdown, which used `disconnected`, now uses `shutdown`.

| Trigger | Reason |
|---|---|
| Control API terminate (any state, including `admitting`; a pending hook call is aborted) | `terminated` |
| `rtmp.maxConnectionDurationMs` elapsed since `startedAt` (R9.2) | `max_duration` |
| SIGTERM drain wait expired (§6) | `shutdown` |
| `publish` while draining (§6) | `rejected` (log detail `draining`) |

### 3.3 Stall detection (R6.1)

- Starts when the connection becomes `ready`. Each audio or video message restarts the stall timer.
- When the timer fires: `stalled = true`, emit `stalled`.
- The next media message while stalled: `stalled = false`, emit `recovered`, restart the timer. `recovered` and the timer restart happen only after the sink has accepted the message and the connection is still open (a malformed frame gives only `closed`).
- `ready` is reported at most once, and never after close.
- The P1 no-media timeout runs independently and still closes with `timeout`.

### 3.4 Lifecycle observer

The RTMP server reports `ready`, `stalled`, `recovered` and `closed(snapshot, reason)` through an observer interface. `closed` is reported exactly once for every connection that received a `connectionId`, including hook denials and draining rejections. The observer is the only link between the RTMP layer and the event module.

## 4. Lifecycle events (R6)

### 4.1 Event model

```text
common:     { type, nodeId, bootId, seq, ts }        // seq: 1, 2, 3 … per (nodeId, bootId); ts: epoch ms
node_up:    + endpoints: { media, control }          // from advertise; P3 adds metadata. Always seq 1
ready | stalled | recovered:
            + connectionId, streamId
closed:     + connectionId, streamId | null, reason
```

The close `detail` (for example `draining`, `hook_timeout`) is logged only; it is not part of the event contract.

`streamId` is `null` only when the connection closed before admission succeeded.

**Startup order** (so that `node_up` is seq 1 and its endpoints answer):
1. Load the config and all TLS material.
2. Enqueue `node_up` into the event buffer with the sender not yet started.
3. Start the media and control HTTP listeners, then the RTMP and RTMPS listeners. Events from early connections queue behind `node_up`.
4. Start the sender only after all listeners are bound. A bind failure exits with code 1 and never sends `node_up`.

### 4.2 Delivery

- **Request:** `POST events.url`, `Authorization: Bearer <hook.secret>`, `redirect: "manual"`, body `{ "events": [ … ] }` with up to 100 events in `seq` order. Any 2xx acknowledges the whole batch.
- **Failure** (transport error, timeout `events.timeoutMs`, any non-2xx including 3xx): the same batch is retried after a backoff of 0.5 s, doubling up to 10 s. Delivery never gives up while the process runs.
- **Buffer:** at most `events.bufferSize` events wait behind the in-flight batch. When a new event arrives at a full buffer, the oldest waiting event is dropped. Drops are counted and logged as one warn per delivery attempt (not per event). Memory is bounded by `bufferSize` + 100 events.
- **`flush(timeoutMs)`** (used only at exit): wakes a sleeping backoff at once; during the flush, retries wait at most 0.5 s; at the deadline the in-flight request is aborted; after `flush` resolves, the sender stops and accepts no further delivery.
- **Gaps:** the backend detects a gap as a jump in `seq`, and reconciles with `GET /v1/connections` (R6.2). There is no replay endpoint.
- **Flush at exit:** see §6.2.

## 5. Control listener

All responses are JSON with `Cache-Control: no-store`. Errors are `{ "error": "<code>" }`.

Order of checks for every request: parse `URL.pathname`; if it is exactly `/health/live` or `/health/ready`, answer (405 for methods other than GET); otherwise check the control bearer credential in constant time (401 on failure) **before** method checks, routing and body reads. Authenticated request bodies are limited to 4 KiB (413).

### 5.1 Health (no authentication, D2)

| Route | Response |
|---|---|
| `GET /health/live` | 200 while the process serves requests |
| `GET /health/ready` | 200 when not draining; 503 while draining (either mode) |

### 5.2 Control API (`Authorization: Bearer <control.secret>`; missing or wrong → 401)

| Route | Response |
|---|---|
| `PUT /v1/node/draining` body `{ "draining": boolean }` | 200 `{ nodeId, bootId, draining: null \| "api" \| "signal" }`. `true` enters API draining (no change if already draining). `false` leaves API draining; 409 `signal_draining` during a SIGTERM drain. Invalid body → 400 |
| `GET /v1/connections` | 200 `{ nodeId, bootId, connections: [snapshot…] }` |
| `GET /v1/connections/{connectionId}` | 200 `{ nodeId, bootId, connection: snapshot }`; 404 when unknown or closed |
| `POST /v1/connections/{connectionId}/terminate` | 204 after the connection is closed with `terminated`; 404 when unknown or closed |
| other paths / methods | 404 / 405 |

R4.4 is met by `GET /v1/connections…` (state and `lastMediaAt`) plus `terminate`. Because every engine has its own control listener (advertised in `node_up`), the backend can query and terminate a connection on any node.

R4.5 (takeover): output paths are already connection-scoped (P1). A terminated connection ends with `ENDLIST` and stays readable for the retention time; a newer connection, on the same or another node, never shares or changes it.

## 6. Draining and shutdown (R9.3, R9.4, R9.6)

### 6.1 Common draining behavior

- `publish` is answered before any hook call: the connection gets its `connectionId`, receives `onStatus NetStream.Publish.BadName`, and closes with `rejected` (log detail `draining`). No hook request is made.
- Existing connections, media output and the control listener keep working. Readiness returns 503.

### 6.2 SIGTERM / SIGINT drain

SIGINT behaves exactly like SIGTERM. Once draining has started, further signals are ignored (a repeated SIGTERM from a supervisor must not cut live streams; R9.1, R9.4).


1. Enter `signal` draining. A later API `draining: false` gets 409.
2. Wait until the connection count is 0, or `shutdown.maxDrainWaitMs` expires. On expiry, all registered connections close with `shutdown`.
3. Move to `closing` on the next event-loop turn (`setImmediate`), so that in-flight handlers (for example the 204 of a terminate that closed the last connection) and the release of held playlist requests with `ENDLIST` (P1 §6.4) complete first.
4. Close all listeners: stop accepting; destroy pre-publish RTMP sockets and RTMPS sockets still in the TLS handshake at once (silently); close idle HTTP connections; after a fixed 1 s grace, destroy all remaining HTTP connections.
5. `flush(shutdown.flushTimeoutMs)` the event buffer.
6. Exit with code 0.

The control API stays queryable until step 4 (R9.6). Deployments must set the orchestrator termination grace period ≥ `maxDrainWaitMs` + `flushTimeoutMs` + 1 s; this is stated in this design and in `docs/media-engine-core_operations.md` (T5).

### 6.3 API drain

The process keeps running until the backend sends `draining: false` (R9.4). Nothing closes automatically.

## 7. Media listener changes (R5.5, R5.6)

- When `http.shieldSecret` is set, every request without the matching bearer credential gets 401 with `Cache-Control: no-store`, before method checks and routing. When it is absent, P1 behavior is unchanged.
- With `http.tls`, the media listener is HTTPS (HTTP/1.1). All P1 routes and headers are unchanged.

## 8. RTMPS (R3.2)

`tls.createServer` with `handshakeTimeout = rtmp.idleTimeoutMs`. Each secure socket is handled by the same `RtmpConnection` code as plain RTMP, with the same timeouts, registry and observer. The listener also tracks raw TCP sockets from its `connection` event, so that shutdown can destroy sockets still in the TLS handshake (`tls.Server` has no `closeAllConnections`).

## 9. Example backend (R4.7 extended; tests and demos only)

`examples/hook-server/server.mjs` gains, without breaking the P1 hook contract (any path other than `/events` is the hook):

- **Config additions:** `controlSecret` (used for its calls to engine control APIs) and optional `takeover: { staleMs }`.
- **`POST /events`** (body limit 512 KiB): checks the bearer secret, records events per `(nodeId, bootId)`, ignores duplicate `seq`, keeps `endpoints` from `node_up`, and maintains a table of active connections keyed by `connectionId` from `ready` / `closed`. A `closed` event removes only the entry with that `connectionId`. On a `seq` gap it calls `GET /v1/connections` on that node and replaces that node's entries (connections with `streamId: null` are skipped). Control URLs are built with `new URL(path, endpoints.control)`.
- **Takeover policy** (only when `takeover` is set; business logic example only): when the stream key maps to a `streamId` that the table shows as active on some node, the hook queries that connection on its node.
  - 404: treat it as gone, remove the old entry, allow.
  - `lastMediaAt ?? startedAt` older than `staleMs`: `POST …/terminate` on that node; on 204 or 404 remove the old entry, then allow (reconnect takeover).
  - otherwise, or when the query or terminate call fails (unreachable, other status): deny (duplicate publish; fail closed as R4.3).
- A `node_up` with a new `bootId` for a known `nodeId` removes that node's entries from older boots (R2.3, R9.5 fencing).
- An allowed publish is entered into the table immediately, with its `nodeId` and `connectionId`.

## 10. Verification

Process-level items run the built `dist/main.js`. "Why kept" answers: which requirement would be unverified without it, and why no other item already covers it. Checks removed in review round 2 are listed under the table.

| # | What | Requirement | Why kept | Method |
|---|---|---|---|---|
| V1 | `node_up` is seq 1 with `endpoints`; `ready` and `closed` carry the §4.1 fields; `seq` increases by exactly 1 | R6.1, R2.3 | The only check of the event wire format, `node_up` and `seq` continuity on the real process | process + local receiver |
| V2 | (unit) retry after 500, connection refused and 3xx; order and bearer header; overflow drops the oldest and leaves a `seq` gap; `flush` returns within its bound with the receiver down. (process) the example backend detects the gap and its reconciled table equals `GET /v1/connections` | R6.2 | R6.2 is exactly retry + bounded buffer + gap reconciliation; the unit part is deterministic, the process part is the §14 acceptance | unit + process |
| V3 | 401 without and with a wrong token on list, get, terminate, draining and an unknown path; list/get return the §3.1 snapshot with `lastMediaAt` advancing; terminate → 204, `closed`/`terminated`, playlist `ENDLIST`, then 404; `control.secret` absent from the log | R8.1, R8.2, R4.4 | The only check of the control API contract and its authentication | process |
| V4 | Two engine processes + example backend: a second publish of the same key on node B is denied while node A is live (its `closed` has `reason: rejected`, `streamId: null`, sent once); after FFmpeg on node A is SIGSTOPped longer than `staleMs`, the publish on node B terminates node A's connection and is accepted; node A output ends with `ENDLIST` and no longer changes; node B output plays | R4.4, R4.5, R6.1 | The only cross-node check; §14 acceptance | process ×2 |
| V5 | API drain: readiness 503, liveness 200; a new publish is rejected with zero hook requests; the existing stream keeps producing parts; after that stream ends the process stays up and queryable with 0 connections; leaving drain restores readiness and admission | R9.3, R9.4, R9.6 | API-drain behavior differs from SIGTERM drain (stays up at 0 connections) | process |
| V6 | SIGTERM with a live stream: the process stays up, readiness 503, the control API answers, `draining: false` gets 409; it exits 0 after the encoder quits, with the `closed` event delivered first. With `maxDrainWaitMs`: `closed`/`shutdown` delivered, then exit. With no stream and an unreachable receiver: exit within `flushTimeoutMs` + 2 s | R9.4, R9.6 | The only check of the signal drain, the `shutdown` reason and bounded exit | process |
| V7 | A short `maxConnectionDurationMs` closes a live stream with `max_duration` | R9.2 | The only check of the safety cap | in-process |
| V8 | FFmpeg publishes over `rtmps://` (self-signed certificate generated at test time); the stream becomes ready and plays. Runs in the same process as V9 | R3.2 | The only check of RTMPS | process |
| V9 | With `http.shieldSecret`: 401 `no-store` without or with a wrong credential, 200 with it; the secret is absent from the log. Media over HTTPS answers correctly | R5.5, R5.6 | The only check of the Shield credential and HTTPS output | process |
| V10 | Config: defaults (48 h cap, `maxDrainWaitMs` absent = unlimited, `rtmps` absent = disabled); `stallTimeoutMs` < `noMediaTimeoutMs`; required sections; TLS paths required; an unreadable certificate exits with code 1 | R9.2, R9.4, R3.2, R5.6 | Defaults and enable/disable switches are requirement values that no runtime test exercises | unit + process |

Removed in round 2, with the reason:
- `GET /v1/node` check: the route was removed (not required by R8.1).
- Second-signal shutdown: the behavior was removed (not required; it could cut live streams).
- "Without `http.shieldSecret` → 200": every P1 HTTP test already runs without it.
- Control over HTTPS: `control.tls` was removed.
- "RTMPS port not open when disabled": replaced by the V10 config default; probing a closed port is unreliable.
- Process-level SIGSTOP/SIGCONT for `stalled`/`recovered`: verified once in-process (T1); the process-level wiring is the same path as `ready`, which V1 checks.

Not tested separately: backoff constants and thin wrappers.

## 11. Non-functional

- No performance work in P2. Event memory is bounded (§4.2).
- External dependencies: the hook (fails closed, P1) and the event receiver (retried, bounded buffer, never blocks ingest).
- Secrets live only in config files; tests generate certificates in a temporary directory (`*.pem` / `*.key` are gitignored).

## 12. Review record

Round 1 (independent read-only review): findings 1–10 accepted. Changes: deferred and guarded shutdown with a bounded HTTP close grace (§6.2); defined `flush` semantics (§4.2); startup order (§4.1); RTMPS raw-socket tracking (§8); registry removal at logical close and no registry entry for draining rejections (§3.1); `redirect: "manual"` and authentication before routing (§4.2, §5); full config bounds (§2); example backend fixes (§9); task list now names the P1 tests and fixtures each task must update; V3, V6, V9 extended.

Round 2 (read-only review of necessity, verification and task arrangement): accepted. Removed `GET /v1/node`, the second-signal force close, `control.tls`, `app`/`remoteAddress` in the snapshot and `detail` in events. Fixed: `node_up` is sent only after all listeners bind (§4.1); the example backend removes old entries on takeover (§9); health 405 and Shield check before method checks (§5, §7); pre-publish sockets are destroyed at once and the grace formula includes the 1 s HTTP grace (§6.2). Verification rewritten with a "why kept" column and V10; tasks re-arranged so that config, `main.ts` shutdown and `test/main.test.ts` are each changed once. Not adopted: merging the event module into T1 (kept separate so each task has one objective).

Implementation review (whole phase, read-only): accepted the HTTPS-listener shutdown fix (raw sockets in the TLS handshake are destroyed after the 1 s grace; `handshakeTimeout = rtmp.idleTimeoutMs`), fail-closed HTTPS construction, immediate table entry in the example backend without `takeover`, test robustness fixes and extra log redaction keys. Not adopted: new tests for a malformed frame while stalled, certificate/key mismatch and example-backend `bootId` fencing (design details, not P2 requirements; see §10 round 2).
