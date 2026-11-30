# P9 abr-ertmp — Tasks

Status: DONE (P9a 24c2679, P9b 446e11f, P9c this commit; whole-phase review round 1 findings 1–8 fixed). Confirmed by the user after read-only review round 1. Design: `media-engine-core_P9-abr-ertmp_design.md`.

Execution: tasks run one at a time, in order (they share `dist/`, `npm test` and test helpers). Each task is accepted against its evidence before the next starts. Every task keeps `npm test` and `npm run test:e2e` green, updating existing tests only where the design changes behavior. A commit (no push) closes each step (P9a, P9b, P9c) after the public-repo pre-commit check and the user's agreement. After P9c: one read-only review (review-agent-neon) of the whole phase against the requirements.

Arrangement rule: `src/media/flv.ts`, `avc.ts`, `hevc.ts`, `av1.ts`, `fmp4.ts` change in T1, T5 (multitrack split) and T8 (audio codecs). `cutter.ts`, `scheduler.ts`, `rendition.ts` change in T3 only; `pipeline.ts` in T1 (`VideoConfig`), T3, T5 and T8 (wiring). `src/hls/`, `src/http/`, `src/metadata/` change in T4 only. `src/transcode/` is created in T7 (capacity, probe, interfaces) and T8 (session).

| Task | Step | Owner | Objective and content | Acceptance (evidence) |
|---|---|---|---|---|
| T1 | P9a | subagent | **E-RTMP single track:** D1–D6 (video and audio enhanced headers with `mp4a`, `hevc.ts`, `av1.ts`, VUI transfer, fMP4 `hvc1`/`av01`, `ftyp`, codec strings, HDR rejection, `_result` with `capsEx 0x04`); `VideoConfig` in `pipeline.ts`; a multitrack packet stays `protocol_error` until T5 | V1, V2 |
| T2 | P9a | subagent | **E2E:** FFmpeg 6.1 E-RTMP HEVC and AV1 publish | V3 |
| — | P9a | main agent | Commit P9a (pre-commit check) | — |
| T3 | P9b | subagent | **Scheduler and followers:** first record the V5 golden hashes on the unchanged code; then D7–D10 and the follower side of D13 behind the existing single-output store interface (renditions beyond the primary only in unit tests); update `test/cutter.test.ts` for follow mode | V5; V6 follower part (unit) |
| T4 | P9b | subagent | **Output and metadata:** D12 store / HTTP (`r<id>/`, `master.m3u8`, removal, `discBefore`), D13 rendering, 404 and held-request release, D14 metadata v2 in `messages.ts`/`hub.ts` and `examples/playlist-builder`; migrate the v1 metadata/store tests | V6 HTTP part, V7 |
| T5 | P9b | subagent | **Multitrack:** D11 (video and audio multitrack split, track renditions, removal), `capsEx 0x06` | V4 |
| — | P9b | main agent | `docs/metadata-protocol.md` v2 (D14); commit P9b (pre-commit check) | Document matches V7 messages |
| T6 | P9c | subagent | **Spike:** V11 only, scripts and raw results under `/tmp`; stop and report if any item fails | V11 |
| T7 | P9c | subagent | **Admission and capacity:** §3 config, D21 probe, D19 ladder parsing and T2 selection, D20 accounting with `SinkControl.limitExceeded`, a transcoder interface with a fake implementation, §5 metrics, example hook ladder; e2e configs that publish HEVC/AV1 set `encoder: cpu` with enough `maxEncoders` | V8, V9 (the failure and restart metrics in T8), V12 |
| T8 | P9c | subagent | **Transcoder:** D15–D18 and D22 (`mkv.ts`, `flvreader.ts`, `command.ts`, `session.ts`), enhanced audio `Opus`/`fLaC`/`ac-3`, wiring into the followers, replacing the fake | V10; V9 failure and restart metrics |
| T9 | P9c | subagent | **Load tool:** R10.8 `--transcode` mode; runs for `gpu` and `cpu` on the development machine; raw results | V13 data |
| T10 | P9c | main agent | Report, `docs/media-engine-core_operations.md` (§3 keys, FFmpeg/driver, container `NVIDIA_DRIVER_CAPABILITIES` with `video`, cloud mapping, HEVC patent note); whole-phase review; commit P9c (pre-commit check) | Report numbers match T9 data; R5.13 met or reported as failed |
