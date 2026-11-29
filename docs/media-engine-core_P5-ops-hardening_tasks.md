# P5 ops-hardening — Tasks

Status: CONFIRMED by the user after read-only review round 1. Design: `media-engine-core_P5-ops-hardening_design.md`.

Implementation: T1–T5 done and accepted (`npm test` 345 tests, `npm run test:e2e` 2 tests). Measured `frameRate`: 29.995 (30 fps input) and 59.95 (60000/1001 input).

Execution: tasks run one at a time, in order (they share `dist/`, `npm test` and test helpers, so none run in parallel). Each task is accepted against its evidence before the next starts. Every task keeps `npm test` green; T2, T3 and T4 (which touch the ingest or output path) also keep `npm run test:e2e` green. Existing tests whose exact expected output changes (e.g. playlist text, metadata messages, metric exposition, log levels) are updated in the task that changes that output. After all tasks pass, one independent read-only review (review-agent-neon) and the public-repo pre-commit check run over the whole phase; then the phase is committed (no push).

Arrangement rule: config files (`src/config/index.ts`, `config.example.json`, `test/config.test.ts`) change only in T1. `src/main.ts` changes only in T4. `src/rtmp/` changes only in T2. Media, store and metadata files change only in T3.

| Task | Owner | Objective and content | Acceptance (evidence) |
|---|---|---|---|
| T1 | subagent | **Config + logging core.** All P5 keys (design §2) in `src/config/index.ts`, `config.example.json`, `test/config.test.ts`. `src/log/index.ts`: level filter with function default `debug` and `child(fields)` (D8) | V1; V2 unit part |
| T2 | subagent | **RTMP layer** (design §3): both listeners as `net.Server` with TCP accounting, `src/rtmp/proxy.ts`, TLSSocket wrapping (D6), publish checks and hook concurrency (D2), bitrate cap (D3), `limit_exceeded`, close log line, `isFull()` / `maxStreams()`, optional metric callbacks (`onTcpRejected`, `onAdmission(result, seconds?)`). Not wired to metrics yet | V3, V4 (RTMP part), V5, V6, V7, V2 close-line part — all in-process; existing RTMPS tests (`test/p2-tls.test.ts`) pass |
| T3 | subagent | **Output + metadata** (design §4.1–§4.3): playlist tag, `channels`/`sampleRate`, `videoFrames` → `frameRate`, `hello` fields, heartbeat (D7), `examples/playlist-builder/state.mjs` tag and unknown-type handling | V8 |
| T4 | subagent | **Metrics + wiring** (design §5, §6): `src/metrics/engine.ts` new metrics, `EventSender` callbacks, HTTP response counting on media and control listeners, readiness `full`, `src/main.ts` wiring (logger with `config.log.level`, pipeline `logger.child({ connectionId, streamId })`, all P5 callbacks) | V9; V4 readiness part and V2 process part on `dist/main.js` |
| T5 | main agent | **Documents:** `docs/metadata-protocol.md` (design §4.4); `docs/media-engine-core_operations.md` (new config keys, PROXY, readiness `full`, metric → alert → action table, log level) | Protocol document matches the messages produced in V8 output and `src/metadata/messages.ts`; every R10.6 metric appears in the operations table |
