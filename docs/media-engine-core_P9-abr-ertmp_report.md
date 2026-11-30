# P9 abr-ertmp — Measurement report

Requirements: `media-engine-core_requirements.md` R4.8, R5.13, R10.8. Design: `media-engine-core_P9-abr-ertmp_design.md` D15, D20, D22, §6 V13. Numbers are copied from the load-tool results of the runs in §5 (raw results were not committed).

## 1. Summary

| Item | Result |
|---|---|
| R5.13 latency (p95 ≤ 0.5 s) | Met at every admitted step below capacity: worst p95 173 ms (GPU), 145 ms (CPU) |
| GPU capacity (RTX 5060 Ti, GeForce) | Limited by the 8 concurrent NVENC sessions, not by GPU throughput (NVENC utilization 17–22 % at 8 sessions): 2 streams for H.264 + 3 renditions (6 encoders) or HEVC + 3 renditions + compat (8 encoders). **`maxEncoders` = 8** |
| CPU capacity (6 cores / 12 threads for engine + FFmpeg) | H.264 1080p30 + 3 renditions: 8 streams (about 1.26 cores each); 1080p60: 7 streams; HEVC 1080p30 + 3 renditions + compat: 3 streams (about 2.15 cores each) |
| Over capacity | GPU: a 9th NVENC session fails (`OpenEncodeSessionEx failed: incompatible client key (21)`) and the affected stream's transcoder session restarts in a loop with gaps on its transcoded renditions; other streams are unaffected. CPU: input backlog failures, restarts and p95 above 1 s; output fps stays at target |
| Passthrough (P4 step, 100 streams) | Unchanged within run-to-run noise: engine ELU 0.780–0.781 (P4: 0.764–0.774), output 628.4 Mbps (P4: 628.8), lateness p99 47.1 ms (P4: 49.7), no viewer errors |

## 2. Machine and setup

- Development machine of the P4 report (Ryzen 7 3700X, 16 threads), GeForce RTX 5060 Ti with driver 580, FFmpeg 6.1.1.
- Load tools on CPUs 0, 1, 8, 9; the engine and its FFmpeg children share the other 12 threads (FFmpeg inherits the engine's affinity).
- Source per stream: stream-copy loop of 1080p30 (or 1080p60) at 6 Mbps, 2 s keyframes, AAC 128 kbit/s; HEVC published with E-RTMP (`-rtmp_enhanced_codecs hvc1`).
- Ladder from the hook: 720 / 480 / 360 at 2.5 / 1.2 / 0.7 Mbit/s, `maxFrameRate` 30; HEVC sources also get the compatibility rendition.
- One stream is added per step; 15 s warm-up, 60 s measurement window.
- Latency (D22): local receive time of a transcoded rendition's metadata `part` minus that of the source rendition's `part` with the same msn and the same start offset in the segment (±2 ms; gap parts excluded); one subscriber, batch wait 1 ms. At 30 fps only parts 0 and 1 of each segment coincide, so there are about 60 samples per stream and rendition per window.
- Stop at the first of: admission failure, p95 > 500 ms, fps < 95 % of target, transcoder failures.

## 3. Results

Latency p50 / p95 / max in ms. Output fps was 29.995 (target 30) in every step.

GPU, H.264 1080p30, `maxEncoders` 8 (3 encoders per stream):

| Streams | Admitted | Latency | Failures | NVENC util / GPU memory |
|---|---|---|---|---|
| 1 | yes | 149 / 171 / 173 | 0 | 3.8 % / 354 MB |
| 2 | yes | 149 / 171 / 211 | 0 | 7.6 % / 599 MB |
| 3 | rejected at T1 (`transcode_capacity`) | – | – | – |

GPU, H.264, `maxEncoders` 9 (to show the session limit): stream 3 was admitted (9/9 in use); its third encoder session failed on every restart (7 failures, 6 restarts, gap parts); streams 1 and 2 were unaffected.

GPU, HEVC 1080p30 + compat, `maxEncoders` 8 (4 encoders per stream):

| Streams | Admitted | Latency | Failures | NVENC util / GPU memory |
|---|---|---|---|---|
| 1 | yes | 151 / 173 / 174 | 0 | 8.8 % / 402 MB |
| 2 | yes | 151 / 173 / 173 | 0 | 16.8 % / 696 MB |
| 3 | rejected at T1 | – | – | – |

CPU, H.264 1080p30 (`maxEncoders` high so that CPU limits):

| Streams | Latency | Failures | FFmpeg CPU (% of one core) | CPU set utilization |
|---|---|---|---|---|
| 1 | 94 / 117 / 120 | 0 | 109 | 9 % |
| 4 | 97 / 121 / 127 | 0 | 452 | 39 % |
| 8 | 120 / 143 / 273 | 0 | 1008 | 87 % |
| 9 | 811 / 1277 / 1576 | 21 (input backlog) | 1003 | 89 % |

CPU, HEVC 1080p30 + compat:

| Streams | Latency | Failures | FFmpeg CPU | CPU set utilization |
|---|---|---|---|---|
| 1 | 100 / 128 / 168 | 0 | 214 | 19 % |
| 3 | 104 / 133 / 138 | 0 | 647 | 55 % |
| 4 | 365 / 1164 / 1306 | 4 (input backlog, new stream only) | 886 | 77 % (repeat run: same) |

1080p60 sources (R10.5): GPU 2 streams admitted, latency 85 / 86 / 87 ms; CPU 7 streams (p95 48 ms at 7, the 8th fails with input backlog).

## 4. Findings

- **`transcode.maxEncoders`.** GPU (GeForce): 8, the NVENC session limit; a higher value causes restart loops on the extra sessions. Data-center GPUs have no session limit; measure them with the load tool. CPU: the cost per encoder depends on the source codec (decoding HEVC costs more), so set the limit from the most expensive expected source; on this machine 12 (3 HEVC streams with compat) is safe for every source, 24 only for H.264 sources. CPU transcoding is meant for development and testing.
- **Spike (V11).** The planned FFmpeg options were corrected before implementation: `-flags low_delay` (without it, frame threads add about 0.5 s on CPU), NVDEC instead of `*_cuvid` (cuvid adds keyframes), a `select` filter instead of `-fpsmax` (which breaks keyframe alignment), `-enc_time_base 1/1000` (exact PTS), and a rate hint per output (`-x264-params fps`, or a scaled NVENC bitrate). Frame latency at 1 stream: CPU 8–10 ms, GPU 35–69 ms.

## 5. Runs

| Run | Command |
|---|---|
| GPU H.264 | `npm run loadtest -- --mode transcode --encoder gpu --max-encoders 8 --source h264 --source-fps 30` (and `--max-encoders 9`) |
| GPU HEVC | `… --encoder gpu --max-encoders 8 --source hevc --source-fps 30` |
| CPU H.264 / HEVC | `… --encoder cpu --max-encoders 60 --source h264\|hevc --source-fps 30` |
| 1080p60 | the GPU and CPU H.264 runs with `--source-fps 60` |
| Passthrough | `npm run loadtest -- --mode capacity --steps 100`, twice |
