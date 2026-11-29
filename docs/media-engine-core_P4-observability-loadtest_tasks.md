# P4 observability-loadtest — Tasks

Status: CONFIRMED by the user after read-only review round 1. Design: `media-engine-core_P4-observability-loadtest_design.md`.

Implementation: T1 done and accepted (`npm test` 254 tests, `npm run test:e2e` 2 tests). T2 done and accepted (V5: smoke `ok`, lateness p99 23.7 ms; 75 s loop run keeps the connection id, no `timestamp_decreasing`). T3 done and accepted (capacity 100, saturation 110, nt at 80, profile at 110); a follow-up diagnostic showed memory is bounded (designed 72 s retention per stream). T4 done: report written, defaults N = 100, T = 1 ms applied; `npm test` 254 and `npm run test:e2e` 2 pass. Phase review (review-agent-neon): no blocker or major; minor fixes applied (stalled log carries the subscription id, `--streams` check order, hook start timer, RSS column in MB, dead variables); smoke rerun `ok`.

Execution: tasks run one at a time, in order (shared `dist/`, `npm test` and CPU for measurements). Each task is accepted against its evidence before the next starts. After all tasks, one read-only review (review-agent-neon) and the public-repo pre-commit check run over the whole phase; then the phase is committed (no push). T1, T2 and T4 keep `npm test` and `npm run test:e2e` green.

| Task | Owner | Objective and content | Acceptance (evidence) |
|---|---|---|---|
| T1 | subagent | **Metrics.** `metrics` config (§2) in `src/config/index.ts`, `config.example.json`, `test/config.test.ts`; `metrics: { host: "127.0.0.1", port: 0 }` in the process-test configs `test/helpers/process.ts`, `test/main.test.ts`, `test/p2-backend.test.ts`, `test/p2-tls.test.ts` (and any other found by grep); `src/metrics/` (registry, exposition, listener §4); counters/gauges wired in `src/rtmp/server.ts` + `src/rtmp/connection.ts` (ingest bytes), `src/http/server.ts`, `src/control/server.ts`, `src/metadata/hub.ts` (subscription id, queued messages, pending age), `src/main.ts`; operations doc listener table | V1–V4 |
| T2 | subagent | **Load tools** `tools/loadtest/` (§5) and `npm run loadtest` | V5 |
| T3 | subagent | **Measurements:** `capacity` (refine `--steps` if the first step saturates or the last does not), then `nt` at max(1, floor(0.8 × capacity)), then `profile` at the first saturated step. No code changes; a tool defect is reported first | V6: result directories, `summary.md`, `.cpuprofile` |
| T4 | main agent | **Report and defaults:** report (§6) with the N/T choice by the §5.6 rule; apply the chosen N/T in `src/config/index.ts`, `config.example.json`, `docs/media-engine-core_operations.md`, `test/config.test.ts` (a small, low-risk edit) | Report numbers match `results.json`; V7 |
