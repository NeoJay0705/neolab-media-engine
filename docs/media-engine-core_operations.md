# Media Engine Core — Operations Notes

Living document for deployment. Design references: `media-engine-core_P2-lifecycle-control_design.md`, `media-engine-core_P3-metadata-stream_design.md`.

## 1. Listeners

| Listener | Config | Default port | Callers | Protection |
|---|---|---|---|---|
| RTMP ingest | `rtmp` | 1935 | Encoders, through the L4 LB | Admission hook (fail closed) |
| RTMPS ingest (optional) | `rtmps` (absent = off) | 443 | Encoders, through the L4 LB | TLS + admission hook |
| Media HTTP(S) | `http`, `http.tls` (absent = cleartext) | 8080 | The Shield only | Network restriction + `http.shieldSecret` bearer (absent = check off, warned at start; set it in production) |
| Control | `control` | 8090 | Backend, playlist servers, L4 LB / orchestrator probes | Private network only; `/v1/metadata/subscribe` requires `metadata.secret` bearer; other `/v1/*` require `control.secret` bearer; `/health/*` has no credential |

Advertise the addresses the private services can reach in `advertise.mediaUrl` and `advertise.controlUrl`; they are sent in `node_up` (with `endpoints.metadata`, the subscribe URL on the control listener).

## 2. Secrets

| Secret | Direction | Used for |
|---|---|---|
| `hook.secret` | engine → backend | Admission hook and lifecycle events (`Authorization: Bearer`) |
| `control.secret` | backend → engine | Control API |
| `http.shieldSecret` | Shield → engine | Media output |
| `metadata.secret` | playlist server → engine | Metadata subscription |

Secrets live only in the config file; they are never logged. Use `config.example.json` as a template; never commit a real config.

## 3. Health and draining

- Liveness: `GET /health/live`. Readiness: `GET /health/ready` (503 while draining). Point the L4 LB health check at readiness so a draining engine stops receiving new publishes.
- API drain: `PUT /v1/node/draining {"draining": true|false}`. The process keeps running until the backend leaves draining.
- Signal drain (SIGTERM or SIGINT): new publishes are rejected; the process exits when the connection count reaches 0, or when `shutdown.maxDrainWaitMs` expires (absent = unlimited), then sends pending metadata and ends every subscription for up to `shutdown.flushTimeoutMs`, closes the listeners, and flushes events for up to `shutdown.flushTimeoutMs`. Repeated signals are ignored; use SIGKILL to stop at once (events are lost).
- **Orchestrator termination grace period ≥ `maxDrainWaitMs` + 2 × `flushTimeoutMs` + 1 s.** With an unlimited drain wait, the grace period decides when live streams are cut.

## 4. Events

- `POST events.url` with `{ "events": [...] }`, at least once, in `seq` order, one request at a time. The backend de-duplicates by `(nodeId, bootId, seq)`.
- A `seq` gap means events were dropped (buffer `events.bufferSize`); reconcile with `GET /v1/connections`. A new `bootId` means the node restarted and its old connections are gone.

## 5. Metadata stream

- `POST /v1/metadata/subscribe` with `{"streamIds": [...]}` or `{"shard": {"k": k, "n": n}}` (shard: `fnv1a32(streamId) mod n = k`). The response is NDJSON, one batch per line; it starts with `hello`, a snapshot and `snapshot_end`. One subscription per playlist-server instance and engine; re-subscribe to change the filter.
- Subscriptions stay available while draining. A subscriber that makes no progress while its backlog is over 1 MiB is disconnected after `metadata.noProgressTimeoutMs`; it re-subscribes and gets a new snapshot.
- `metadata.batchMaxMessages` / `metadata.batchMaxWaitMs` (N/T) are provisional until the P4 measurements.

## 6. TLS

Certificates and keys are read once at start; an unreadable or invalid file stops the start (exit code 1). Replacing a certificate requires a restart (drain first).
