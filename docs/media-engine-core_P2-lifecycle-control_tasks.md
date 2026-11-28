# P2 lifecycle-control — Tasks

Status: CONFIRMED after read-only review (rounds 1–2); approval decided from requirement first principles at the user's delegation. Design: `media-engine-core_P2-lifecycle-control_design.md`.

Implementation: T1–T5 done and accepted; phase review (review-agent-neon) fixes applied. `npm test` 196 tests and `npm run test:e2e` pass.

Execution: tasks run one at a time, in order (they share `dist/` and `npm test`, so none run in parallel). Each task is accepted against its evidence before the next starts. After all tasks pass, one independent read-only review and the public-repo pre-commit check run over the whole phase; then the phase is committed (no push). Every task keeps `npm test` and `npm run test:e2e` green.

Arrangement rule: every file that more than one concern touches (config, `main.ts` shutdown, `test/main.test.ts`) is changed in exactly one task.

| Task | Objective and content | Acceptance (evidence) |
|---|---|---|
| T1 | **Config + RTMP lifecycle core.** All P2 config keys at once (design §2), `config.example.json`, and the P1 tests and helpers the new rules break (`test/config.test.ts`, `test/rtmp-timeouts.test.ts`, `test/helpers/harness.ts`, `hls.ts`, `e2e.ts`, `test/main.test.ts` config only). RTMP layer (design §3): registry and snapshot, new close reasons (P1 shutdown → `shutdown`), terminate, max duration, stall/recover, draining flag with pre-hook rejection, observer. Nothing is wired to `main.ts` yet | V10 except the certificate exit (config unit tests). In-process tests: observer sequence ready → stalled → recovered → closed; `closed` exactly once per `connectionId`, including a hook denial and a draining rejection, with zero hook requests for the latter; terminate while `admitting` (hook aborted) and while `ready`; V7; snapshot fields with `lastMediaAt` advancing |
| T2 | **Event module** `src/events/` (design §4.2): sequencer, bounded buffer, sender (batch ≤ 100, one in flight, backoff, bearer, `redirect: "manual"`), deferred start, `flush(timeoutMs)`. Not wired yet | V2 unit part against a local HTTP server |
| T3 | **Control listener + wiring + both drain modes** (design §4.1, §5, §6): health and control API, `main.ts` wiring (observer → events, `node_up`, startup order), API drain, SIGTERM/SIGINT drain, listener close sequence. The P1 SIGTERM test in `test/main.test.ts` is updated here, once | V1, V3, V5, V6 on `dist/main.js` |
| T4 | **Transport security** (design §7, §8): Shield credential check, HTTPS media listener, RTMPS listener with raw-socket tracking, certificate load failure → exit 1 | V8 and V9 in one process on `dist/main.js`; V10 certificate exit |
| T5 | **Example backend + cross-node tests + operations notes** (design §9): `/events`, gap reconcile, takeover policy; `docs/media-engine-core_operations.md` (ports, secrets, termination grace period ≥ `maxDrainWaitMs` + `flushTimeoutMs` + 1 s) | V2 process part and V4 with two `dist/main.js` processes |
