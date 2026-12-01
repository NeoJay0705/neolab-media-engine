# P10 recording-dvr — Tasks

Status: DONE (T1–T5; whole-phase review round 1 findings 1–4 fixed; commit pending the user's agreement). Confirmed by the user after read-only review round 1. Design: `media-engine-core_P10-recording-dvr_design.md`.

Execution: tasks run one at a time, in order (they share `dist/`, `npm test` and test helpers). Each task is accepted against its evidence before the next starts. Every task keeps `npm test` (Docker-free) and `npm run test:e2e` green. One commit (no push) after T5, after the public-repo pre-commit check and the user's agreement.

| Task | Owner | Objective and content | Acceptance (evidence) |
|---|---|---|---|
| T1 | subagent | **Storage and config:** first find a Docker image of an S3-compatible service that validates SigV4 and runs locally (stop and report if none); §2 config in `src/config/index.ts`, `config.example.json`, `test/config.test.ts`; `src/recording/storage/` (`ObjectStore` with `AbortSignal`, `S3Store` D12, `DirStore` D13) with unit tests (`DirStore`; `S3Store` against a local HTTP server: path-style and virtual-hosted URLs, abort and timeout) | V1 (`test/e2e/`), unit and config tests |
| T2 | subagent | **Recorder:** `src/recording/recorder.ts` (D3, D5–D9, D11 `close`, `track`, `closed`) against `ObjectStore`, with a notification callback and metric callbacks; unit tests with a real `HlsStore` and a fake store | V2, V3, V4 |
| T3 | subagent | **Integration:** hook `record` and the D2 admission check; sink info; `hub.recording` (D10); `main.ts` (combined store observer, `recorder.track`, `recorder.closed`, shutdown order D11); metrics §4; example hook option | V5, V6, the §4 metrics in `/metrics` |
| T4 | subagent | **E2E:** V7 | V7 |
| T5 | main agent | `docs/metadata-protocol.md` (§3 messages, index format, `rseq`), `docs/media-engine-core_operations.md` (keys, sizing, GCS settings and a manual GCS check, bucket lifecycle note, grace period); whole-phase review (review-agent-neon); pre-commit check; commit after the user agrees | Documents match the implemented messages and keys |
