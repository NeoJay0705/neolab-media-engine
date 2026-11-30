# P8 part-target — Design and tasks

Status: CONFIRMED (requirement agreed by the user); revised after read-only review round 1 (F1/F2 resolved by keeping the requirement's scope, F3/F4 adopted). Requirement: R5.1 (P8 part duration) in `media-engine-core_requirements.md`. Scope: a defect fix of the P1 cutting rule (P1 design §6.1: "under normal frame cadence, parts satisfy the HLS spec Part Target rules").

## 1. Problem

`src/media/cutter.ts` decides a cut when a video frame `f` arrives. The held previous frame `p` gets `duration = f.dts − p.dts` and is added to the open part. The part is then closed at `f.dts` when the prediction `f.dts + lastVideoDuration + 1 ms − part.startDts > PART-TARGET`. The prediction at `p`'s arrival assumed the next gap is at most `lastVideoDuration + 1 ms`. A variable-frame-rate encoder breaks this: when the `p → f` gap is larger, the closed part ends at `f.dts > part.startDts + PART-TARGET`. Observed on iOS (PRISM): a 501 ms non-independent, non-final part with a 500 ms target. rfc8216bis §4.4.4.9: a part MUST last at most the Part Target Duration and, except `INDEPENDENT=YES` parts and the final part of a segment, at least 85 % of it.

## 2. Design

| # | Item | Decision |
|---|---|---|
| D1 | Split before `p` | In `pushVideo`, after the `segment_too_long` check and before `p` is added to the open part: if the part already holds at least one video frame, `gap = f.dts − p.dts ≤ PART-TARGET` (normal cadence), and `f.dts − part.startDts > PART-TARGET`, then the open part is closed at `p.dts` (audio with DTS before `p.dts` stays, the rest is carried, as for any cut), provided that `p.dts − part.startDts ≥ 0.85 × PART-TARGET` or the part is `INDEPENDENT`. A new part starts at `p` (`independent = p.keyframe`) and its hint is emitted. Processing of `f` then continues unchanged against the new part (segment close, or the normal cut prediction) |
| D2 | No split possible | Otherwise (the split part would be under 85 % and not independent) the behavior is unchanged: the part exceeds `PART-TARGET` and `part_exceeds_target` is logged. A gap above `PART-TARGET` keeps the P1 exception |
| D3 | Unchanged | The cut prediction and its 1 ms margin, the segment close rule, the maximum segment check, `flush` (the final held frame uses `lastVideoDuration`, which the prediction already bounded), playlists, metadata and hints (a hint is emitted after every closed non-final part, as today) |

Why D1 holds the bounds: `p` was not cut at its own arrival, so `p.dts − part.startDts ≤ PART-TARGET − lastVideoDuration − 1 ms` (the closed part is within the target). The 85 % check is explicit. The new part starts at `p.dts` and ends at `f.dts` or later, cut by the same rules.

Scope bound (review round 1, F1/F2): with every gap ≤ 15 % of `PART-TARGET` − 1 ms the split part is `> PART-TARGET − gap ≥ 85 %`, the normal prediction cut gives `> PART-TARGET − lastVideoDuration − 1 ms ≥ 85 %`, and the final held frame on `flush` stays within the prediction bound, so both MUST rules hold. With larger gaps (low frame rate, dropped frames) the normal prediction can still cut a part under 85 %; this is the unchanged P1 behavior, outside the requirement, and is not changed here (guarding it would trade it for parts above the target).

## 3. Verification

| # | Check | Why it is kept |
|---|---|---|
| V1 | `test/cutter.test.ts`: a 30 fps stream whose gaps are 33/34 ms with occasional 35–40 ms gaps, audio pushed up to each video frame's time before that frame (as the pipeline interleaves), over several segments including a split immediately followed by a closing keyframe → every part ≤ `PART-TARGET`; every part that is not independent and not the last of its segment ≥ 85 %; every audio sample lies in the part covering its DTS; each hint names the next emitted part; the sequence that produces a part above the target fails on the code before the change | Proves the requirement's two MUST bounds, the audio carry at `p.dts` and hint order after a split; the negative check proves the test reproduces the device defect |
| V2 | `test/cutter.test.ts`: one 100 ms gap after a part reached 410 ms: a non-independent part exceeds the target and `part_exceeds_target` is logged (no part under 85 %); an independent part is split at `p.dts` without the log | Proves the requirement's larger-gap clause in both branches; without it an always-split or never-independent implementation would pass V1 |

`npm test` and `npm run test:e2e` stay green (existing cutter, pipeline and end-to-end behavior).

## 4. Tasks

| Task | Owner | Content | Acceptance |
|---|---|---|---|
| T1 | subagent | D1–D2 in `src/media/cutter.ts`, V1–V2 | V1 (including the negative check), V2, full suites green |
| T2 | main agent | P1 design §6.1 note pointing to this fix; one read-only whole-phase review; pre-commit check; commit (no push) with the P6 device-test notes in `docs/media-engine-core_operations.md` §7 after the user agrees | — |
