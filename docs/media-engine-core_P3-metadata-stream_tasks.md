# P3 metadata-stream — Tasks

Status: CONFIRMED after read-only review round 1; approval decided from requirement first principles at the user's delegation. Design: `media-engine-core_P3-metadata-stream_design.md`.

Implementation: T1–T4 done and accepted; phase review (review-agent-neon) fixes applied (early 503 while closing, subscription registration order, V5 slow-reader and timing assertions, V6 body-size checks through the control listener, a race-free P2 event test). `npm test` 242 tests and `npm run test:e2e` 2 tests pass.

Execution: tasks run one at a time, in order (they share `dist/` and `npm test`, so none run in parallel). Each task is accepted against its evidence before the next starts. After all tasks pass, one independent read-only review (review-agent-neon) and the public-repo pre-commit check run over the whole phase; then the phase is committed (no push). Every task keeps `npm test` and `npm run test:e2e` green.

Arrangement rule: config and `docs/media-engine-core_operations.md` are each changed in exactly one task. `src/main.ts` wiring and shutdown are changed only in T3; T1 changes only the argument list of the existing `store.output(...)` call.

| Task | Objective and content | Acceptance (evidence) |
|---|---|---|
| T1 | **Config + engine-side data.** `metadata` config section (design §2) in `src/config/index.ts`, `config.example.json`, `metadataSecret` in `src/log/index.ts`, and every test config/helper that builds a full config (found by grep; at least `test/helpers/harness.ts`, `test/helpers/e2e.ts`, `test/config.test.ts`, `test/main.test.ts`, `test/p2-process.test.ts`, `test/p2-backend.test.ts`, `test/p2-tls.test.ts`). Init info in `PipelineOutput.init` (§3.1, `src/media/pipeline.ts`). `store.output(cid, streamId)`, per-connection `ver`, the observer and `store.snapshot` (§3.2, `src/hls/store.ts`); `src/main.ts` passes `info.streamId` | V8. Unit tests: observer call sequence and `ver` (+1 per change) for a synthetic stream including eviction (window fields in `segmentEnd`), a codec change, `end()` completing the open segment, `removed` after retention; no observer call for a connection closed before its first segment |
| T2 | **Metadata hub** `src/metadata/` (§4, §5, §6.2 `close`): request validation, FNV-1a filter, snapshot, `known`/`closed`, incrementals, batching, coalescing, no-progress disconnect, `close(timeoutMs)`. Plus `examples/playlist-builder/state.mjs` (reducer + render, §7), used by the tests. Tested with a local HTTP server hosting the hub handler; not wired to the control listener | V2, V3, V4, V5 |
| T3 | **Control listener + wiring + exit flush** (§2 `node_up`, §6): `src/control/server.ts` (route, credential selection, body limits), `src/events/index.ts` (`endpoints.metadata`) with `test/events.test.ts` and `test/p2-process.test.ts` expectations, `src/main.ts` (observer → hub, step 4a before listener close), operations notes (listener and secrets tables, grace formula) | V6, V7 on `dist/main.js` |
| T4 | **Example playlist builder server** `examples/playlist-builder/server.mjs` + `config.example.json` (§7) and the e2e test | V1 (`npm run test:e2e`) |
