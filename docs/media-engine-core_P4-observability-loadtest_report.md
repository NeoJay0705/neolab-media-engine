# P4 observability-loadtest — Measurement report

Requirements: `media-engine-core_requirements.md` R10.3, R10.5. Design: `media-engine-core_P4-observability-loadtest_design.md` §5. All numbers are copied from the `results.json` files of the runs listed in §7.

## 1. Summary

| Item | Result |
|---|---|
| Capacity of one engine process on one core | **100 streams** (1080p60, 6.17 Mbps total each): engine ELU 0.76–0.77, ingest 617 Mbps, output 628 Mbps. 110 streams saturate (ELU 0.81–0.82 in three runs) |
| Latency at capacity | Viewer part lateness p99 45–50 ms (saturation threshold 500 ms). ELU is the limit, not lateness |
| Memory | Bounded. About 55–60 MB per stream at steady state with the default `hls.maxSegmentDurationSec` = 12 (§5) |
| N/T defaults | **N = 100, T = 1 ms** (previously provisional 100 / 20 ms) |
| Main CPU cost | Garbage collection 39 % and Buffer allocation/copy about 24 % of busy time (§6) |

## 2. Machine and setup

- AMD Ryzen 7 3700X (8 cores, 16 threads), 62 GiB RAM, Ubuntu 24.04.2 LTS, kernel 7.0.0, Node.js v22.23.4, FFmpeg 6.1.1.
- Engine pinned to CPU 2 (`taskset`, whole process, no worker pool). Its SMT sibling (CPU 10) is left idle; all load tools run on CPUs 0–1, 3–9, 11–15.
- Per stream: one FFmpeg publisher looping a 64 s sample with stream copy (H.264 1920×1080 60 fps, 2 s keyframes, video 6.03 Mbps; AAC 128 kbps 48 kHz; total 6.17 Mbps), started staggered over 2 s; one Shield-like viewer (blocking reload + preload-hint part, no segments); one metadata subscriber for all streams.
- Engine config: part target 500 ms, segment target 2 s, `maxSegmentDurationSec` 12 (defaults).
- Step: warm-up 20 s, measure 60 s. Outcome `ok` / `saturated` (ELU > 0.8, lateness p99 > 500 ms, failed stream, ingest < 90 %) / `invalid` (tool limited). No step was `invalid`; tool Node ELU ≤ 0.093, tool CPU utilization ≤ 0.105.

## 3. Capacity

Default steps, N = 100, T = 20 ms:

| Streams | Outcome | Engine ELU | Engine CPU | Ingest Mbps (expected) | Output Mbps | RSS end MB | Lateness p50 / p99 / max ms |
|---|---|---|---|---|---|---|---|
| 10 | ok | 0.094 | 0.102 | 61.7 (61.7) | 62.8 | 764 | 10.1 / 45.0 / 56.9 |
| 25 | ok | 0.223 | 0.236 | 154.2 (154.4) | 157.1 | 1715 | 10.1 / 32.0 / 58.2 |
| 50 | ok | 0.398 | 0.417 | 308.5 (308.7) | 314.1 | 3262 | 10.9 / 31.5 / 63.1 |
| 75 | ok | 0.632 | 0.648 | 462.9 (463.1) | 471.6 | 4800 | 13.2 / 37.6 / 77.6 |
| 100 | ok | 0.774 | 0.785 | 617.2 (617.4) | 628.8 | 6307 | 15.9 / 49.7 / 78.2 |
| 150 | saturated (ELU) | 0.977 | 0.979 | 926.4 (926.1) | 943.9 | 9385 | 24.0 / 76.5 / 109.3 |

Refinement: 110 saturated in its own run (ELU 0.806) and in a 100,110 run (100: ok, ELU 0.764; 110: saturated, ELU 0.822). Capacity = 100 streams, known within 10 %. ELU grows roughly linearly at about 0.0077 per stream. Viewer errors were 0 in every step.

## 4. N/T

80 streams (0.8 × capacity), N = 10000 so that only T sends a batch:

| T ms | Engine ELU | Engine CPU | Batches/s | Messages/s | Mean batch | Max batch | Lateness p99 ms |
|---|---|---|---|---|---|---|---|
| 1 | 0.649 | 0.665 | 155.2 | 480.1 | 3.1 | 16 | 37.3 |
| 5 | 0.663 | 0.679 | 94.4 | 480.0 | 5.1 | 20 | 37.2 |
| 20 | 0.658 | 0.674 | 39.1 | 480.1 | 12.3 | 28 | 37.2 |
| 50 | 0.649 | 0.665 | 18.0 | 480.0 | 26.6 | 42 | 36.8 |
| 100 | 0.661 | 0.676 | 9.5 | 479.6 | 50.6 | 66 | 37.1 |

- The engine cost does not depend on T: ELU stays within 0.649–0.663 (measurement noise). The message rate (about 6 messages/s per stream) is fixed by the media; T only changes how many batches carry it.
- Rule (R10.5): T = the smallest T with ELU − ELU(T = 100) ≤ 0.05 → **T = 1 ms** (0.649 − 0.661 = −0.012).
- N = 2 × the largest batch at T = 1 (16) = 32, rounded up to a multiple of 100 → **N = 100**.
- Consumer side (not measured, R10.5): at T = 1 a playlist server subscribed to 80 streams receives about 155 batches/s, versus 39/s at T = 20. If a playlist server cannot keep up, raise T; the cost is up to T ms of added metadata latency, not engine CPU.

## 5. Memory

A 5-minute diagnostic run with 2 streams showed `array_buffers` growing at the ingest rate for about 80–90 s, then flat at 107–138 MB (55–60 MB per stream); a forced full GC did not reduce it, and heap snapshots at 2 and 4 minutes held the same 111 MB, all in part buffers of the HLS store (window and retired segments). This is the designed retention, not a leak:

- `EXT-X-TARGETDURATION` = `hls.maxSegmentDurationSec` (12 s, chosen to accept the OBS default GOP).
- The window keeps ≥ 3 × TARGETDURATION = 36 s of segments (HLS spec minimum), and evicted segments stay downloadable for another 3 × TARGETDURATION = 36 s.
- Memory per stream ≈ 72 s × bitrate ≈ 55 MB at 6.17 Mbps; at capacity (100 streams) about 6 GB RSS.

The 60 s measurement windows end before a newly added stream's retention fills, which is why RSS rose within each step. Operators who require a 2 s keyframe interval can lower `hls.maxSegmentDurationSec` (memory scales with it), at the cost of closing encoders with a longer GOP.

## 6. CPU profile at saturation

110 streams, ELU 0.817, whole engine run (82.7 s; busy 41.9 s). Top self time as a share of busy time:

| Function | Share |
|---|---|
| (garbage collector) | 38.6 % |
| `_copyActual` (Buffer copy) | 12.2 % |
| (program) | 9.3 % |
| `FastBuffer` | 5.7 % |
| `createUnsafeBuffer` | 5.4 % |
| `writev` | 4.6 % |
| `step` (`rtmp/chunk.js`) | 1.8 % |
| `dispatch` (`rtmp/connection.js`) | 1.3 % |
| playlist rendering (`hls/playlist.js`) | about 2.5 % |

Packaging copies each part's bytes about three times (`media/fmp4.ts` box and part assembly) and allocates large unpooled Buffers, which drives the GC share. Reducing these copies is the first candidate if more capacity per core is needed; sharding across processes (R10.3) needs no code change, since streams are independent.

## 7. Limits and rerun

- Load tools share the host with the engine (on other cores) and traffic uses loopback, so network limits are not measured. Consumers (playlist server, backend) are not measured.
- One stream specification and one machine; capacity scales with bitrate and frame rate.
- Rerun (`tools/loadtest/README.md`):

```
npm run build
npm run loadtest -- --mode capacity
npm run loadtest -- --mode nt --streams <floor(0.8 × capacity)>
npm run loadtest -- --mode profile --streams <first saturated step>
```

Runs used (under `.tmp/loadtest/`, not committed): `2026-11-29T08-19-19-857Z-capacity`, `2026-11-29T08-28-09-523Z-capacity`, `2026-11-29T08-30-08-969Z-capacity`, `2026-11-29T08-33-26-594Z-nt`, `2026-11-29T08-40-55-091Z-profile`.
