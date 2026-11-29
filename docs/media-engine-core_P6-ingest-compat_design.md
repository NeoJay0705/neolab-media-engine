# P6 ingest-compat — Design

Status: CONFIRMED by the user after read-only review rounds 1–3.
Requirements: `media-engine-core_requirements.md` items marked "(P6)": R3.10–R3.16 (R3.15 also in R7.3 metadata; R3.13 also updates the metadata protocol document, R7.8). Builds on the P1–P5 designs; their behavior is unchanged unless stated here.

## 1. Decisions

| # | Item | Decision | Reason |
|---|---|---|---|
| D1 | Where timestamps are normalized | A new pure module `src/media/timeline.ts` maps each **frame** tag's raw 32-bit RTMP timestamp to an output time in ms. The pipeline parses the tag first and calls the timeline only for frames; configuration and ignored tags never reach it (R3.11) | One place for R3.11–R3.14; deterministic unit tests without RTMP or fMP4 |
| D2 | 32-bit wrap (R3.14) | Per track, `ext = lastExt + int32(raw − lastRaw)` (serial-number arithmetic); the first frame of a track uses `ext = raw` | RTMP defines the wrap; a step of up to ±2^31 ms is unambiguous |
| D3 | Output time | Per track `out = ext + offset[track]`. Offsets start at 0, so a normal stream keeps its input timestamps (P1–P5 output unchanged) | Large initial values already work (64-bit `tfdt`); no rebasing is needed |
| D4 | Normal / small step / jump | Per frame, `d = (out − pendingShift[track]) − lastOut[track]` (then `pendingShift[track] = 0`). `−tolerance ≤ d ≤ jump` is normal. Otherwise, if the other track has a position in a different range (`range[other] ≠ range[track]`), the frame is retried with the other track's offset: if then `out ≥ 0`, `out ≥ lastOut[track] − jump` and `|out − lastOut[other]| ≤ jump`, the track adopts that offset and range (no discontinuity; D5 applies). Otherwise it is a **jump** | The retry compares with the other track's position, so a jump that appears on both tracks (one source clock) produces one discontinuity whichever track shows it first, independent of `partTargetMs` (R3.13) |
| D5 | Small backward step (R3.12) | Video: when `out ≤ lastOut`, `out = lastOut + 1` and the composition offset is reduced by the same shift (`shiftMs`), so the presentation time is unchanged (signed CTS is already supported). Audio: when `out < lastOut`, `out = lastOut` and `shiftMs = lastOut − out` (reported only; audio has no composition offset); the audio clock (`audioNextDts`) then never moves backward. So `lastOut` never decreases and `outMs` is never negative | Strictly increasing video DTS avoids zero-duration samples; PTS stays exact; a series of small steps cannot walk backward without becoming a jump |
| D6 | Jump (R3.13) | New range start `S = max(lastOut over tracks) + hls.partTargetMs`; `offset[track] = S − ext`; `range[track]` gets a new number. The other track, if it has a position, keeps its range; `Δ = S − (lastOut[track] + step[track])` (the time the jumping frame would have had on the old clock; `step` is the track's last forward step, capped at `partTargetMs`, 0 if none) is added to its offset and to its `pendingShift`, so its next step check `d` excludes `Δ`, so the relative interleave of both tracks is kept. If the other track later shows the same jump (one source clock), D4 makes it adopt the new offset and range; if it does not (its own clock), it stays aligned through `Δ`. Output times never decrease | `partTargetMs` is at least the duration the cutter gives a flushed last frame (it caps frame durations at PART-TARGET), so the new range never overlaps the old one; advancing the other track by the same `Δ` keeps A/V aligned for a jump on one track only |
| D7 | Track start | The first frame of a track when the other track already has a position: use the other track's offset if the result is ≥ 0 and within `[−jump, jump]` of the other track's `lastOut`; otherwise align by arrival (`offset = lastOut[other] − ext`). Without another position, offset 0 | Same-clock tracks may start hundreds of ms apart (normal interleaving), so the window is symmetric; non-negative output keeps `tfdt` valid |
| D8 | Jump effect on output | Before `ready`: like a pre-ready config change (discard the unpublished segment, wait for a keyframe). After `ready`: flush with the hint for the next segment (as R3.4), wait for the next keyframe, start the segment with `discontinuity: true`. The init version increases only if a codec configuration changed meanwhile; `PROGRAM-DATE-TIME` is re-anchored to the wall clock at that keyframe | R3.13; a config-change-only discontinuity keeps its P1 behavior (no re-anchor) |
| D9 | Waiting bound (R3.13, R5.1) | While waiting for the first keyframe after a discontinuity (jump or config change), a video frame whose output time is more than `hls.maxSegmentDurationSec` after the last flushed video frame closes the connection with `protocol_error`, detail `segment_too_long` | R5.1 bounds the keyframe interval; this closes the existing gap where waiting was unbounded |
| D10 | Thresholds | `rtmp.timestampToleranceMs` (default 100) and `rtmp.timestampJumpMs` (default `min(5000, maxSegmentDurationSec × 500)`) | 100 ms is far above the 1 ms jitter reported and far below a frame-drop gap. 5 s is above normal frame gaps and leaves room below the 12 s maximum segment; the derived default keeps existing configs with a small maximum valid |
| D11 | AAC parsing (R3.15) | `parseAudioSpecificConfig` reads the object type (with escape), core rate and channel configuration; hierarchical SBR/PS (types 5/29: extension rate, then the core object type); for GA object types (1–4, 6, 7, 17, 19–23) `GASpecificConfig` (`frameLengthFlag`; `dependsOnCoreCoder` with `coreCoderDelay` and `extensionFlag` are consumed). Then, only when the core object type is 2 (AAC-LC), SBR was not signalled hierarchically and the channel configuration is not 0: with ≥ 16 bits left, sync extension `0x2b7` (extension type 5, `sbrPresentFlag`, extension rate); when SBR is present and ≥ 12 bits are left, `0x548` (`psPresentFlag`). With channel configuration 0 (program config element) the channel count keeps the P5 fallback (2) | ISO/IEC 14496-3 §1.6.2.1, §4.4.1. HE-AAC is AAC-LC plus SBR (and PS); PCE streams are rare and outside R3.15 |
| D12 | AAC fields | `sampleRate` (core, used for timing), `outputSampleRate` (extension rate when SBR, else core), `channels` (2 when PS, else from the configuration), `samplesPerFrame` (1024, or 960 when `frameLengthFlag` = 1), `sbr`, `ps`. Codec string `mp4a.40.29` when PS, `mp4a.40.5` when SBR, else `mp4a.40.<object type>` | RFC 6381 / HLS authoring practice for HE-AAC |
| D13 | AAC timing | fMP4 audio timescale stays the **core** rate; each sample lasts `samplesPerFrame` ticks; the cutter receives `samplesPerFrame` (replacing the constant 1024). Metadata `sampleRate` = `outputSampleRate`, `channels` = `channels`; the `mp4a` sample entry uses `channels` | One access unit = `samplesPerFrame` core samples at the core rate, so dual-rate HE-AAC keeps real-time speed |
| D14 | Digest handshake (R3.16) | If C1 bytes 4–7 are zero: simple handshake (as now). Otherwise look for the C1 digest with the Flash Player key (30-byte prefix), scheme base 772 then 8: digest offset = (sum of the 4 bytes at base) mod 728 + base + 4; digest = HMAC-SHA256 over C1 without the 32 digest bytes. Found: S1 = time, non-zero version, random, with its digest written by the Flash Media Server key (36-byte prefix) in the same scheme; S2 = 1504 random bytes + HMAC-SHA256(key = HMAC-SHA256(68-byte server key, C1 digest), S2[0..1504]). Not found: simple handshake. C2 is not validated | Public algorithm as implemented by nginx-rtmp-module (BSD-2-Clause), SRS (MIT) and MediaMTX (MIT); the key constants are taken from nginx-rtmp-module with attribution. Falling back to simple keeps every current client working |
| D15 | Aggregate (type 22) | The payload is a sequence of FLV tags: type (1), data size (3), timestamp (3) + extension (1), stream id (3), data, previous-tag size (4). Each sub-message is dispatched as a message with the aggregate's message stream id and timestamp `(aggregateTs + subTs − firstSubTs) >>> 0` (RTMP §7.1.7). Allowed sub-types: 8, 9, 18 (and 15, ignored). A truncated tag, another type (including 22) closes with `protocol_error` | R3.16; `rtmp.maxMessageBytes` still bounds the whole message |
| D16 | AMF3 messages | Type 17: when the first byte is 0, the rest is handled as an AMF0 command; otherwise `protocol_error`. Type 15: ignored like type 18 | What nginx-rtmp and SRS do; full AMF3 values remain unsupported (R3.3) |

## 2. Configuration (additions)

Validated at start (fail fast). `config.example.json` gains both keys with their defaults.

| Key | Default | Rule |
|---|---|---|
| `rtmp.timestampToleranceMs` | `100` | integer 0 … 1000 |
| `rtmp.timestampJumpMs` | `min(5000, hls.maxSegmentDurationSec × 500)` | integer ≥ 1; greater than `timestampToleranceMs`; less than `hls.maxSegmentDurationSec × 1000` |

## 3. Media (`src/media/`)

### 3.1 Timeline (`timeline.ts`, new)

```ts
type Track = "video" | "audio";
interface TimelineResult { kind: "ok" | "jump"; outMs: number; shiftMs: number } // shiftMs > 0 only for D5 video
class Timeline {
  constructor(cfg: { toleranceMs: number; jumpMs: number; rangeGapMs: number });
  map(track: Track, raw: number): TimelineResult;
}
```

State per track: `lastRaw`, `lastExt`, `lastOut` (undefined until the first frame), `offset`, `range` (a number; D7 and D4 copy it with the offset, D6 assigns a new one), `pendingShift` (0 except after D6), `step` (last forward step in ms, updated on `ok` results with `d > 0`). `map` applies D2, then D7 or D4/D5/D6, and updates the state. A `jump` result already carries the new range's output time.

### 3.2 Pipeline (`pipeline.ts`)

- Video and audio tags are parsed first. `config` and `ignore` tags are handled as now and do not call the timeline (R3.11). A differing configuration that arrives after `ready` sets `configChanged`, also while `pending` (the cutter is closed then); if a segment is open it flushes (`hintNext: true`), records `lastFlushedVideoOutMs` and sets `pending` (as now). While `pending`, `lastFlushedVideoOutMs` is kept.
- Frames: `outMs` replaces the raw timestamp. Video `dts = outMs × 90`, `cts = (tag.cts − shiftMs) × 90`. Audio ticks use `outMs` and the core rate; the "moved forward by more than one frame" rule uses `samplesPerFrame`.
- A `jump` result: before `ready`, the pre-ready config-change path (discard the unpublished segment, clear `anchor`); the timeline keeps its positions. After `ready`: if a segment is open, `cutter.flush({ hintNext: true })` and record `lastFlushedVideoOutMs` (the last video frame pushed to the cutter; not overwritten while `pending`); set `pending = true`, `rebase = true`. A video frame that caused the jump then continues on the no-open-segment path, so a jumping keyframe starts the new segment at once.
- On the keyframe that ends `pending`: `initVersion++` only if `configChanged` (then cleared); `discontinuity = true`; if `rebase`, `anchor = { wall: now(), dts }`, the stale-audio drop below is enabled for this segment only, and `rebase` is cleared. `audioNextDts` is reset only when the audio sample rate changed; in the first segment after a jump, audio frames whose unclamped time (`outMs − shiftMs`) is more than one audio frame before the segment start or before `audioNextDts` are dropped (stale frames of the old clock, and new-clock frames they would otherwise push late).
- D9: while `pending`, every video frame checks `outMs − lastFlushedVideoOutMs > maxSegmentDurationSec × 1000` → `fail("segment_too_long")`.
- `PipelineDeps` gains `timestampToleranceMs` and `timestampJumpMs` (optional; the §2 defaults when omitted). `src/main.ts` and `test/helpers/e2e.ts` pass `config.rtmp.timestampToleranceMs` and `config.rtmp.timestampJumpMs`.
- `codecString` and `InitInfo` follow D12; `measuredFrameRate` is unchanged.

### 3.3 Cutter (`cutter.ts`) and fMP4 (`fmp4.ts`)

- `begin()` takes `audioFrameSamples`; `closePart()` uses it instead of `AAC_FRAME_SAMPLES` for both the final and the non-final held-audio flush.
- `mp4a` channel count uses `AacConfig.channels`; the audio `mdhd` timescale and `mp4a` rate stay `sampleRate` (core).

## 4. RTMP (`src/rtmp/`)

- `handshake.ts`: D14. The HMAC keys are module constants with a comment naming their public source.
- `connection.ts` `dispatch`: type 22 → D15 (each sub-message goes through `dispatch`, stopping when the connection closes); type 17 → D16; type 15 → ignored.

## 5. Metadata protocol document

`docs/metadata-protocol.md`: `discontinuity` now means "follows a codec or parameter change or a timestamp jump; `initVersion` is new only when the codec configuration changed". `protocolVersion` stays 1: no field or message changes, and the reference builder (`examples/playlist-builder/state.mjs`) already writes `EXT-X-MAP` at every discontinuity. Written by the main agent.

## 6. Verification (acceptance)

| # | Requirement | Check | Why it is needed | Level |
|---|---|---|---|---|
| V1 | §2 | Defaults (including the derived jump default for `maxSegmentDurationSec` 4 and 12), bounds, jump ≤ tolerance and jump ≥ max segment rejected | Fail-fast config is the P1–P5 convention; the derived default protects existing configs | unit |
| V2 | R3.12–R3.14 | `Timeline`: wrap across 2^32 continuous; small video step → `out = lastOut + 1` with `shiftMs`; small audio step clamped (non-decreasing, never negative, also just after a start near 0); repeated small steps cannot walk backward; forward and backward jump → `jump`, output never decreases, new start = max + gap; jump on both tracks (video first, audio first, old-clock audio interleaved, with `partTargetMs` ≥ `jumpMs`) → exactly one `jump`; jump on one track only → one `jump`, the other track continues advanced by `Δ` (A/V aligned); a forward jump beyond `jumpMs` while the other track is ahead in the same range → still `jump`; same-clock start with the second track several hundred ms earlier → shared offset; different start clocks aligned by arrival | Only deterministic coverage of every timeline branch. The review walk-throughs are test cases: (1) both tracks jump +60 s, video first, 2–3 old-clock audio frames interleaved; (2) both jump, audio first; (3) both jump back to 0, video first, old-clock audio interleaved; (4) only video jumps; (5) only audio jumps; (6) video jumps 5.1 s (`jumpMs` 5000) while audio is 200 ms ahead in the same range; (7) a second video jump while pending; each also with `partTargetMs` ≥ `jumpMs` where it applies. Expected: exactly one `jump` per event, per-track output non-decreasing and ≥ 0, no false jump | unit |
| V3 | R3.11, R3.12, R3.13, D9 | Pipeline with a fake clock and non-default thresholds: configuration and ignored tags re-sent with timestamp 0 mid-stream (unchanged → no new init or segment; also after a timestamp > 2^31, no false wrap); a small video step keeps PTS (`trun` DTS + CTS); jump after `ready` → one segment with `discontinuity`, same `initVersion`, `programDateTime` = fake now, the jumping keyframe starts it; `tfdt` of both tracks non-decreasing and aligned within one audio frame at the new range, also for a video-only jump (part 0 of the new segment has audio) and for a both-track jump with interleaved old-clock audio; a later config-change-only discontinuity does not re-anchor `programDateTime`; jump then a changed configuration while pending → new `initVersion`; jump before `ready` → no discontinuity; waiting longer than the maximum after a discontinuity → `segment_too_long`. Existing `timestamp_decreasing` tests are replaced by these | Checks the wiring and the R3.13 output contract that unit tests of the timeline cannot | in-process |
| V4 | R3.15 | ASC vectors built per ISO/IEC 14496-3: AAC-LC; type 5 (24 → 48 kHz); type 29 (channels 2); backward-compatible `0x2b7` SBR and `0x548` PS (also with only 12–15 bits left for `0x548`); `frameLengthFlag` 960; `dependsOnCoreCoder` set; channel configuration 0; escaped non-GA object type; malformed. Expected codec string, `sampleRate`, `outputSampleRate`, `channels`, `samplesPerFrame`. `buildInit`: `mp4a` channel count and audio `mdhd` timescale (core rate). Pipeline: 960-sample frames give 960-tick durations at part cuts and at the final flush; `InitInfo` carries output rate and channels | Playback cannot show the codec string, init fields or metadata; 960-sample playback is not required (§14) | unit |
| V5 | R3.16 | Handshake: the test client builds C1 with a digest (both schemes) and verifies S1 and S2 digests with its own HMAC code; C1 with version 0 and C1 with a non-zero version but no valid digest get the simple echo. Aggregate: audio, video and data sub-messages reach the sink with D15 timestamps; truncated and nested aggregates → `protocol_error`. AMF3: `connect`/`createStream`/`publish` as type 17 → admitted; type 17 with a non-zero first byte or empty → `protocol_error`; type 15 ignored | Only check of R3.16 | in-process |
| V6 | R3.10–R3.16 | Engine process + hls.js: one publish by the test RTMP client with the digest handshake, AMF3 commands and aggregate-wrapped media; FFmpeg-generated H.264 + AAC-LC 24 kHz tags sent with a type-5 HE-AAC configuration; timestamps starting 5 s before 2^32 (wrap), one small backward video step, a re-sent configuration with timestamp 0, a +60 s jump and a jump back to 0. No close; the playlist has two `EXT-X-DISCONTINUITY` with one init version; hls.js plays past both discontinuities | Acceptance requires playback through the new paths; one combined run keeps the e2e suite short. Limitation: the audio payload has no SBR data, so real SBR decoding is not exercised | process + browser |

`npm test` and `npm run test:e2e` stay green. After implementation the user publishes from PRISM and Streamlabs on iOS (connect, play, camera switch); Android stays an untested risk (requirements §11.3).

## 7. Verified facts

| # | Fact | Evidence |
|---|---|---|
| F1 | The playlist and the reference builder write `EXT-X-MAP` at every discontinuity, so a discontinuity with an unchanged `initVersion` is valid output | `src/hls/playlist.ts:58-60`, `examples/playlist-builder/state.mjs:149-151` |
| F2 | The digest handshake: offset rule, schemes 772 / 8, server key prefix lengths | `nginx-rtmp-module@6c7719d:ngx_rtmp_handshake.c:144-181, 309-311` |
| F3 | No local encoder produces HE-AAC (FFmpeg `aac` is LC only, no `libfdk_aac`, no GStreamer AAC encoder), hence the V6 limitation | `ffmpeg -encoders`, `gst-inspect-1.0` on the development machine |
| F4 | `tfdt` is written as 64-bit | `src/media/fmp4.ts:185` |

## 8. Non-functional notes

- Cost: O(1) more work per frame; two HMAC computations per digest handshake. No measurable effect on the P4 capacity is expected, so no new load test.
- Security: aggregate parsing is bounds-checked inside a message already capped by `rtmp.maxMessageBytes`; any inconsistency closes with `protocol_error`.
- Out of scope: real SBR payload decoding tests, PCE channel layouts, AAC-LD frame lengths (512/480; type 23 is treated like the other GA types), E-RTMP / HEVC (D2), stall detection (D5).
