# P6 ingest-compat — Tasks

Status: CONFIRMED by the user after read-only review rounds 1–3. Design: `media-engine-core_P6-ingest-compat_design.md`.

Execution: tasks run one at a time, in order (they share `dist/`, `npm test` and test helpers). Each task is accepted against its evidence before the next starts. Every task keeps `npm test` and `npm run test:e2e` green. After all tasks pass: one read-only review (review-agent-neon) of the whole phase, the public-repo pre-commit check, then a commit (no push) after the user agrees. Then the user publishes from PRISM and Streamlabs on iOS.

Arrangement rule: `src/media/bits.ts`, `src/media/aac.ts`, `src/media/fmp4.ts` and `src/media/cutter.ts` change only in T1. `src/config/index.ts`, `config.example.json`, `test/config.test.ts`, `src/media/timeline.ts`, `src/main.ts` and `test/helpers/e2e.ts` change only in T2. `src/media/pipeline.ts` changes in T1 (AAC) and then T2 (timeline). `src/rtmp/` and the protocol methods of `test/helpers/rtmp-client.ts` change only in T3; media replay helpers are added only in T4.

| Task | Owner | Objective and content | Acceptance (evidence) |
|---|---|---|---|
| T1 | subagent | **AAC (R3.15):** full `parseAudioSpecificConfig` (D11, D12), `samplesPerFrame` in the pipeline and in both `closePart()` paths, `mp4a` channels, `InitInfo` output rate and channels (D13) | V4 |
| T2 | subagent | **Config + timeline (R3.11–R3.14, D9):** the two config keys (design §2), `src/media/timeline.ts` (D1–D7, D10), pipeline integration and `PipelineDeps` (§3.2, D8, D9), wiring in `src/main.ts` and `test/helpers/e2e.ts`; replace the `timestamp_decreasing` tests | V1, V2, V3 |
| T3 | subagent | **RTMP (R3.16):** digest handshake (D14), aggregate (D15), AMF3 (D16); digest handshake, AMF3 command/data and aggregate sending in `test/helpers/rtmp-client.ts`; update `test/rtmp-protocol.test.ts` (types 17 and 22 are no longer rejected) | V5 |
| T4 | subagent | **E2E:** FLV tag replay with timestamp rewriting and configuration replacement, and the combined playback test against the `dist/main.js` process | V6 |
| T5 | main agent | **Documents:** `docs/metadata-protocol.md` (design §5); `docs/media-engine-core_operations.md` (new config keys and defaults, Android untested risk) | Protocol wording matches V3 output; both keys documented with their defaults |
