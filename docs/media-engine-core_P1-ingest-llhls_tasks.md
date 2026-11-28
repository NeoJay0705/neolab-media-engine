# P1 ingest-llhls — Tasks

Status: CONFIRMED after read-only review (round 1); open choices decided from requirement first principles at the user's delegation. Design: `media-engine-core_P1-ingest-llhls_design.md`.

Implementation: T1–T5 done and accepted; phase review fixes applied. `npm test` 150 tests and `npm run test:e2e` pass. Manual OBS check: `media-engine-core_P1-ingest-llhls_runbook.md` (Run 1 passed, recorded there).

Execution: tasks are implemented one at a time. Each task is accepted against its evidence before the next one starts. When all tasks of the phase are accepted, one independent read-only review and the public-repo pre-commit check are run over the whole phase; then the phase is committed (no push). T1 was committed separately before this rule was adopted.

| Task | Content | Acceptance (evidence) |
|---|---|---|
| T1 | Scaffold: package.json (ESM, engines), tsconfig (strict), vitest, LICENSE (Apache-2.0), .gitignore, config loader with validation (design §2) + `config.example.json`, logger, identity | `npm run build` and `npm test` pass; an invalid config fails at start; `bootId` differs per start (test output) |
| T2 | RTMP core (design §3, §4): handshake, chunks (fmt 0–3, extended timestamps, size caps), AMF0, command state machine, hook client with read pause, example hook server, timeouts, close classification. Media messages go to a sink interface | V2; V7; V10 at the RTMP level (handshake version, command order, oversized message); V6 at the T2 level (pre-publish idle, no-media via SIGSTOP, startup timeout with a stub sink) |
| T3 | Media pipeline (design §5, §6.1): FLV parsing, SPS/AAC config parsing, fMP4 writer, part/segment cutter, codec config change, maximum segment duration | Cutter unit tests (part bounds, keyframe segmentation, preload-hint target); ffprobe decodes init + part and init + segment from FFmpeg-generated FLV input; V4 at the pipeline level; V5; V10 at the media level |
| T4 | LL-HLS output (design §6.2–§6.6): playlist model and rendering, in-memory store with window and retention, held-request registry, HTTP layer, and `main.ts` wiring T2 + T3 | V1; V3; V4 over RTMP; full V6 (real ready, video-only `-an`); V8; V10 over RTMP |
| T5 | E2E with playwright-core, the system Chrome and hls.js | V9 automated part passes; a manual OBS runbook is written |
