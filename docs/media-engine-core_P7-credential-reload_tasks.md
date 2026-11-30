# P7 credential-reload — Tasks

Status: CONFIRMED by the user after read-only review rounds 1–2. Design: `media-engine-core_P7-credential-reload_design.md`.

Execution: tasks run one at a time, in order. Each task is accepted against its evidence before the next starts. Every task keeps `npm test` and `npm run test:e2e` green. After all tasks pass: one read-only review (review-agent-neon) of the whole phase, the public-repo pre-commit check, then a commit (no push) after the user agrees.

Arrangement rule: `src/` and the unit / in-process tests change only in T1 (the source change is small and cohesive; splitting it would edit `src/main.ts`, `src/http/server.ts` and `src/rtmp/server.ts` in two tasks, and the per-use reading would have no evidence of its own). The process test and its helpers change only in T2. The operations document changes only in T3.

| Task | Owner | Objective and content | Acceptance (evidence) |
|---|---|---|---|
| T1 | subagent | **Config, credentials, reload and wiring:** D2 parsing and the D7 `invalid JSON` message, D3 `bearerCheck`, the D4 secrets holder and per-use reading in the consumers (hook, events, control, metadata subscribe, Shield), the D8 TLS replacement in `src/http/server.ts` and `src/rtmp/server.ts`, `reload(path)` (D5–D9), the D10 metric, the D1 `SIGHUP` handler in `src/main.ts` | V1, V2, V3 |
| T2 | subagent | **Process test:** V4 against `dist/main.js` (`SIGHUP` wiring, certificate swap on the real listeners, open connections kept, old and new inbound values then new only, hook call and retried event with the new `hook.secret`, failed reload keeps the running values, metric) | V4 |
| T3 | main agent | **Documents:** `docs/media-engine-core_operations.md` (design §4) | Procedure matches V4; metric documented |
