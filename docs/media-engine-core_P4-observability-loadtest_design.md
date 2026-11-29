# P4 observability-loadtest — Design

Status: CONFIRMED by the user after read-only review round 1 (§9).
Requirements: `media-engine-core_requirements.md` §10 (R10.1–R10.5) and §14 P4. Builds on the P1–P3 designs; their behavior is unchanged unless stated here.

## 1. Decisions

| # | Item | Decision | Reason |
|---|---|---|---|
| D1 | Exposition | Prometheus text format 0.0.4, written by a small in-repo module (`src/metrics/`). No new dependency | R10.4. The metric set is small (counters, gauges, one histogram) |
| D2 | Listener | A separate `metrics` HTTP listener, `GET /metrics` only, no authentication, enabled by default | R10.4 |
| D3 | Pull model | Counters are incremented on the hot path (one addition per event). Gauges are read from their sources at scrape time | No timers; scrape cost is proportional to the number of metadata subscriptions |
| D4 | Bitrate | Exposed as byte counters; bitrate = `rate()` over a window | Standard Prometheus practice; exact over any window |
| D5 | ELU | Exposed as two counters (active and idle seconds) from `performance.eventLoopUtilization()`; ELU over a window = Δactive / (Δactive + Δidle) | Exact over any scrape interval; a gauge would depend on an arbitrary internal window |
| D6 | Subscriber identity | Each metadata subscription gets an id `s<n>` (a per-process counter), logged in the subscribe log line together with the filter and the remote address; it is the `subscription` label. Series are removed when the subscription ends | R10.1 asks for lag per subscriber; subscriptions carry no name. Cardinality = live subscriptions |
| D7 | Saturation latency | Measured by the viewer as **part lateness** (§5.3). Saturation when the p99 lateness > 500 ms, or when a stream fails (§5.5) | A blocking reload naturally waits up to one part (500 ms) for the next part, so its response time cannot be the saturation signal. Confirmed by the user (R10.5) |
| D8 | Load tools | Node.js `.mjs` scripts under `tools/loadtest/`, no new dependency; FFmpeg from PATH (fact T1). Results go to `.tmp/loadtest/` (already in `.gitignore`) | R10.2 |
| D9 | N for the N/T sweep | During the sweep N = 10000 (the maximum), so batches are sent only by T and the natural batch size is observed | R10.5 N rule needs the natural batch size |

## 2. Configuration (additions)

Validated at start (fail fast). `config.example.json` gains the section.

| Key | Default | Rule |
|---|---|---|
| `metrics` | optional | object; absent = all defaults |
| `metrics.enabled` | `true` | boolean; `false` = no metrics listener |
| `metrics.host` | `"0.0.0.0"` | non-empty string |
| `metrics.port` | `9464` | integer 0 … 65535 |

## 3. Metrics (R10.1)

| Metric | Type | Labels | Source |
|---|---|---|---|
| `engine_rtmp_connections` | gauge | — | `rtmp.connectionCount()` (registry; RTMP and RTMPS) |
| `engine_ingest_bytes_total` | counter | — | bytes of every RTMP/RTMPS socket `data` event (after TLS decryption) |
| `engine_output_bytes_total` | counter | — | body bytes of successful responses (`sendOk`) on the media listener (playlists, init, parts, segments); error bodies are not counted |
| `engine_http_request_duration_seconds` | histogram | `listener` = `media`\|`control`, `kind` | from the `request` event to the response `finish` or `close`. Media `kind` is route-based: once the path matches, `playlist`, `blocking_playlist` or `media` (init/part/segment), whatever the status (e.g. a 503 hold timeout stays `blocking_playlist`); `other` for auth, method, bad-URL and unknown-path errors. Control `kind` = `api` (health and control API); the metadata subscribe route is excluded (long-lived). Buckets: 0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10 s. Held requests include the hold time |
| `engine_event_loop_active_seconds_total` / `engine_event_loop_idle_seconds_total` | counter | — | `performance.eventLoopUtilization()` |
| `engine_process_cpu_seconds_total` | counter | — | `process.cpuUsage()` user + system |
| `engine_memory_bytes` | gauge | `type` = `rss`\|`heap_used`\|`heap_total`\|`external`\|`array_buffers` | `process.memoryUsage()` |
| `engine_draining` | gauge | `mode` = `none`\|`api`\|`signal` | `DrainState.mode`; exactly one series is 1 |
| `engine_metadata_subscription_backlog_bytes` | gauge | `subscription` | `res.writableLength` |
| `engine_metadata_subscription_queued_messages` | gauge | `subscription` | `queue.length + dirty.size + pendingClosed.size` |
| `engine_metadata_subscription_coalescing` | gauge | `subscription` | 0/1 |
| `engine_metadata_subscription_pending_age_seconds` | gauge | `subscription` | Not coalescing: `queue.length > 0 ? now − queueHeadAt : 0` (`queueHeadAt` = time the queue went from empty to non-empty). Coalescing: `dirtySince` = time of the first `dirty`/`pendingClosed` insertion while coalescing, cleared when coalescing ends; 0 when `dirty` and `pendingClosed` are empty. Seconds |

Label values are escaped per the text format (`\\`, `\"`, `\n`).

## 4. Listener and lifecycle

- `src/metrics/server.ts`: `http.createServer`; `GET /metrics` → 200, `Content-Type: text/plain; version=0.0.4; charset=utf-8`, `Cache-Control: no-store`; other paths 404; other methods on `/metrics` 405.
- Startup: listens together with the HTTP and control listeners (before RTMP) and logs `metrics listening` with `{ host, port }`. A bind failure exits with code 1, like the other listeners. `enabled: false` creates no listener and no log line.
- Process tests bind `metrics.port: 0` on `127.0.0.1` (the default 9464 would collide between parallel tests and between the two engines of `test/p2-backend.test.ts`).
- Shutdown: closed in the existing `Promise.all` step with the other listeners (P2 §6.2), so it stays up while draining.
- `docs/media-engine-core_operations.md`: listener table gains `metrics` (internal network only, no authentication).

## 5. Load tools (R10.2, R10.5)

All under `tools/loadtest/`, run by `npm run loadtest -- <options>`. Every child process is pinned with `taskset`: the engine to `--engine-cpu` (default 2), all load tools to the other online CPUs except the engine CPU's SMT siblings. `/sys/devices/system/cpu/online` and `/sys/devices/system/cpu/cpu<N>/topology/thread_siblings_list` are parsed as Linux cpulists (comma-separated integers and `a-b` ranges). Fail fast when `--engine-cpu` is not online or no tool CPU remains.

### 5.1 Sample (`sample.mjs`)

Generates `.tmp/loadtest/sample-1080p60.flv` once (skipped when present): exactly 64 s (`-t 64`; 32 GOPs, 3840 video frames, 3000 AAC frames, so audio and video end together and loop timestamps stay monotonic) of `testsrc2` 1920×1080 at 60 fps with temporal noise (so the bitrate is real, not filler), libx264 `veryfast`, `-b:v 6M -maxrate 6M -bufsize 12M`, `-g 120 -keyint_min 120 -sc_threshold 0` (2 s keyframes), AAC 128 kbps 48 kHz sine. Checked with `ffprobe`: video bitrate 6 Mbps ± 10 %, every keyframe interval 2 s.

### 5.2 Publisher

Per stream one `ffmpeg -re -stream_loop -1 -i sample.flv -c copy -f flv rtmp://127.0.0.1:<port>/live/<key-i>`. The stream must survive the loop boundary without closing (`timestamp_decreasing` would close it; checked in V5). Publishers of a step are started staggered uniformly over 2 s (one segment), so keyframes and part cuts of different streams are not phase-locked.

### 5.3 Viewer (Shield model)

One viewer per stream, many viewers per process (`--viewer-procs`, default 2). Connection ids come from the control API `GET /v1/connections`. Per stream: fetch `llhls.m3u8`; then repeat: read `(msn, index)` from the latest playlist's `#EXT-X-PRELOAD-HINT` URI (`part-<msn>.<index>.m4s`; never computed as index + 1, because a segment boundary moves the hint to `(msn + 1, 0)`), send the blocking reload with `_HLS_msn=msn&_HLS_part=index` and, in parallel, GET the hinted part. Segments are not fetched (a live-edge LL-HLS client fetches parts). A playlist with `#EXT-X-ENDLIST` or any non-2xx response counts as a viewer error.

Part lateness, per viewer: `arrival_k` = time the GET of part k completes. `M_k` = sum of the `EXT-X-PART` durations of all parts of the stream after the viewer's first received part up to and including part k (skipped parts included; read from the playlist). `offset_k = arrival_k − M_k`; `base` = min `offset_j` over warm-up and window; `lateness_k = offset_k − base` (≥ 0 by construction; a delayed first part does not bias it). The step reports p50/p99/max lateness over all viewers' parts in the window, parts received and viewer errors.

### 5.4 Metadata subscriber

One subscription with shard `{k: 0, n: 1}` (all streams). Counts per window: batches/s, messages/s, mean and max messages per batch.

### 5.5 Orchestrator (`run.mjs`)

Starts the example hook server (generated config with keys `key-1 … key-M`), then the engine (`dist/main.js`, generated config, given N/T), the subscriber and the viewers. Each step: add publishers to reach the step's stream count, wait for every connection to be ready, warm up (`--warmup`, default 20 s), measure (`--measure`, default 60 s). The window is bounded by two scrapes of `/metrics` (ELU, CPU, ingest/output Mbps, RSS) and the tools' counters.

Step outcome:
- `invalid` (the tools may be the limit): any Node tool process ELU > 0.8, or the tool CPUs' utilization (from `/proc/stat`) > 0.9 over the window.
- `saturated` (otherwise): engine ELU > 0.8; lateness p99 > 500 ms; any stream failed (a publisher exited, `engine_rtmp_connections` ≠ the step's stream count at window start or end, or any viewer error); or engine ingest < 90 % of streams × the sample bitrate measured by `ffprobe` (the engine stopped reading).
- `ok` otherwise.

Modes:
- `capacity`: steps `--steps` (default 10,25,50,75,100,150,200,300); stops at the first `saturated` step; an `invalid` step stops the run with an error. Capacity = the last `ok` step. If the first step saturates or the last does not, the run reports it and the steps are refined.
- `nt`: `--streams` is the exact stream count (T3 passes max(1, floor(0.8 × capacity))); one engine run per T in `--t-values` (default 1,5,20,50,100) with N = 10000.
- `profile`: one step at `--streams` (T3 passes the first saturated step) with the engine started with `--cpu-prof --cpu-prof-dir=<run dir>`; the profile is summarized as the top 20 functions by self time.

Shutdown of every engine run: stop all publishers first, then SIGTERM, and wait for exit code 0 (the generated config sets `shutdown.maxDrainWaitMs` as a bound); the profile is written only on a clean exit. The generated config points `events.url` to the hook server's `/events` with its `controlSecret`. The tool raises or checks `ulimit -n` (about 4 file descriptors per stream).
- `smoke`: 2 streams, warm-up 5 s, measure 10 s, T = 20.

Output: `.tmp/loadtest/<timestamp>-<mode>/results.json` (per step: inputs, engine metrics, viewer and subscriber statistics, tool ELUs, validity) and `summary.md`.

### 5.6 N/T rule (R10.5)

- T = the smallest T whose ELU − ELU(T = 100) ≤ 0.05.
- N = 2 × the largest batch observed at that T, rounded up to a multiple of 100, at most 10000. The factor 2 covers the gap between 0.8 × capacity and capacity and bursts.

## 6. Report

`docs/media-engine-core_P4-observability-loadtest_report.md`, written by the main agent from the result files: machine (CPU, cores, RAM, OS, Node, FFmpeg), stream specification, capacity table per step, N/T table, the chosen defaults with the rule, the profile summary, limits (tools on the same host, loopback, consumers not measured) and the rerun commands.

## 7. Verification

| # | Check | Requirement | Why it is kept | Where |
|---|---|---|---|---|
| V1 | `metrics` config: defaults, bounds, non-empty host, unknown keys | R10.4 | Fail-fast config is the P1–P3 convention | unit |
| V2 | Exposition: counter, gauge, histogram (cumulative buckets, `+Inf`, `_sum`, `_count`), label escaping; output parses with a strict line parser | R10.1, R10.4 | A format error makes every metric unusable; V3 does not exercise escaping or bucket edges | unit |
| V3 | On `dist/main.js` with an FFmpeg publish: 200 and content type; 404/405; `engine_rtmp_connections` 1 → 0; ingest bytes increase between scrapes; output bytes increase by at least the fetched body size; histogram counts per `kind` and none for the subscribe route; all 5 `engine_memory_bytes` types; draining one-hot follows the control API and signal draining; the metrics listener answers while signal draining; subscription series appear with the id of the subscribe log line and disappear after it ends; ELU and CPU counters increase. With `enabled: false`: no `metrics listening` line and the port is not bound | R10.1, R10.4 | The only proof that the executing process exposes correct values | process |
| V4 | Slow-reader subscription: backlog bytes above the threshold, coalescing 1, queued messages > 0, pending age > 0 and increasing; after the reader resumes, coalescing 0, queued messages 0, pending age 0 | R10.1 lag | Lag is the only metric with non-trivial state | in-process |
| V5 | `npm run loadtest -- --mode smoke` exits 0 with outcome `ok`; ingest ≈ 2 × sample bitrate ± 20 %; output > 0; viewer parts ≥ 90 % of expected; viewer errors 0; lateness p99 < 150 ms (a sanity bound that catches a wrong lateness formula); subscriber batches > 0. One stream kept for 75 s (past the 64 s loop boundary) keeps the same connection id, with no `timestamp_decreasing` close | R10.2 | Proves the tool chain, the lateness formula and the loop continuity before long runs | manual (evidence: results.json) |
| V6 | `capacity`, `nt` (at max(1, floor(0.8 × capacity))) and `profile` (at the first saturated step) complete; no step is `invalid`; a `.cpuprofile` and its summary exist | R10.3, R10.5 | Source of the report | manual (evidence: results files) |
| V7 | New N/T defaults in config, example, operations doc and tests; "provisional" removed | §14 P4 | Finalizes the defaults | unit |

## 8. Non-functional scope

- No performance work on the engine in P4; the profile is recorded for later decisions (workers or processes, R10.3).
- Hot-path cost: one counter addition per socket `data` event and per response; histogram observation per request.
- The tools are not part of `npm test` (they need FFmpeg, minutes of runtime and CPU pinning).

## 9. Review log

Round 1 (independent read-only review): findings 1–12 accepted. Changes: lateness formula (offset against cumulative media time, min baseline, skipped parts included) and preload-hint driven requests (§5.3); explicit metrics port in process tests (§4); profile at the first saturated step with a clean shutdown and `--cpu-prof-dir` (§5.5); 64 s sample for loop continuity and staggered publishers (§5.1, §5.2); step outcome `ok`/`saturated`/`invalid`, where failed streams and an ingest shortfall count as saturation and tool CPU limits as invalid (§5.5); hub metric definitions (§3); cpulist parsing (§5); route-based `kind`, `sendOk`-only output bytes, the `metrics listening` log line (§3, §4); `--streams` semantics and run-level notes (§5.5); non-empty host (§2). Removed: `engine_metadata_subscriptions` and `HEAD /metrics` (not required). V1–V6 adjusted; T4 and T5 merged.
