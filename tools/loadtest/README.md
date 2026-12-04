# Load tools (P4, P9)

Measure the engine on one host: N RTMP publishers (FFmpeg, `-c copy` of a 6 Mbps 1080p60 sample, looped), Shield-like LL-HLS viewers, one metadata subscriber, and the engine's `/metrics`. Design: `docs/media-engine-core_P4-observability-loadtest_design.md` §5.

## Prerequisites

- Linux with `taskset`, FFmpeg and ffprobe on `PATH`, Node.js >= 22.
- `npm run build` (the tool fails clearly when `dist/main.js` is missing; it does not build).
- At least 4 online CPUs: the engine is pinned to `--engine-cpu`; every tool (hook server, publishers, viewers, subscriber, the orchestrator itself) to the other online CPUs minus the engine CPU's SMT siblings.
- Open files: about 4 per stream. The tool raises the soft limit of its children up to the hard limit when needed and fails when the hard limit is too low.

## Usage

```
npm run build
npm run loadtest -- --mode smoke
npm run loadtest -- --mode capacity [--steps 10,25,50] [--n 100] [--t 20]
npm run loadtest -- --mode nt --streams 40 [--t-values 1,5,20,50,100]    # N = 10000
npm run loadtest -- --mode profile --streams 150 [--n 100] [--t 20]
```

| Option | Default | Meaning |
|---|---|---|
| `--mode` | `smoke` | `smoke`, `capacity`, `nt`, `profile` |
| `--streams` | smoke 2 | Stream count (`nt` and `profile`: required) |
| `--steps` | `10,25,50,75,100,150,200,300` | Capacity steps; stops at the first non-`ok` step |
| `--t-values` | `1,5,20,50,100` | `nt`: one engine run per `metadata.batchMaxWaitMs` |
| `--t`, `--n` | 20, 100 | `metadata.batchMaxWaitMs` / `batchMaxMessages` (`nt` always uses N = 10000) |
| `--warmup`, `--measure` | 20, 60 (smoke 5, 10) | Seconds |
| `--viewer-procs` | 2 | Viewer processes |
| `--engine-cpu` | 2 | CPU of the engine |

The sample `.tmp/loadtest/sample-1080p60.flv` (64 s) is generated on first use and validated with ffprobe (`node tools/loadtest/sample.mjs` does only that); `sample-1080p60.json` holds its measured bitrates.

## Outcome of a step

- `invalid`: a Node tool process ELU > 0.8, or tool-CPU utilization > 0.9 (the tools may be the limit).
- `saturated`: engine CPU utilization > 0.8 (delta `engine_process_cpu_seconds_total` / delta t between the two window scrapes; the same rule for every engine); lateness p99 > 500 ms; a failed stream (publisher exit, `engine_rtmp_connections` or connection ids changed, viewer error, metadata subscription ended); ingest < 90 % of streams x sample bitrate. The engine ELU stays in the results (null when the engine does not export the event-loop metrics) but decides nothing.
- `ok` otherwise.

`ENGINE_BIN=/path/to/engine npm run loadtest -- ...` starts that executable as `ENGINE_BIN --config <cfg>` (pinned to the engine CPU) instead of `node dist/main.js`; it must exist and be executable, `--mode profile` is not available with it, and `dist/main.js` is not needed. The engine command used is recorded as `engine_command` in `results.json`. (`--mode transcode` only starts the executable the same way; its scrape still needs the Node-only event-loop metrics.)

Exit code: 1 on an `invalid` step, an unclean engine exit or any error; in `smoke` also when a V5 check fails (outcome `ok`, ingest within 20 %, output > 0, parts >= 90 %, no viewer errors, lateness p99 < 150 ms, batches > 0, same connection ids, no `timestamp_decreasing`).

## Outputs

`.tmp/loadtest/<timestamp>-<mode>/`: `results.json` (per step: inputs, engine metrics, viewer and subscriber statistics, tool ELUs, CPU sets, connection ids at window start and end, outcome and reasons), `summary.md`, `engine[-t<T>].log` (engine stdout/stderr), `engine-config*.json`, `hook-config*.json`, `publishers.log` (FFmpeg stderr) and, in `profile` mode, the `.cpuprofile` (top 20 functions by self time in the results).

## Notes

- `parts_expected` = measure seconds / part target x streams. The engine currently cuts a short extra part at the end of each 2 s segment (about 5 parts per segment for the sample), so `parts_received` is about 1.25 x expected.
- Lateness: per viewer, `offset = arrival - media time since the first received part`; lateness = offset - the minimum offset over warm-up and window.

## Transcoding mode (P9, V13, R10.8)

```
npm run build
npm run loadtest -- --mode transcode --encoder gpu --max-encoders 8 --source h264 --source-fps 30
npm run loadtest -- --mode transcode --encoder cpu --max-encoders 30 --source hevc --source-fps 30 --counts 1,2,4,6,8
```

`--transcode` alone is accepted for `--mode transcode`. Needs FFmpeg with `libx264`/`libx265` (sample generation and publishing); `--encoder gpu` needs an NVIDIA GPU and `nvidia-smi`.

One engine run per invocation (`transcode.encoder`, `transcode.maxEncoders` as given). The example hook server returns the ladder for every key (`--ladder`); the stream count is stepped (1, 2, 3, ... or `--counts`); each step starts one more FFmpeg publisher (`-re -stream_loop -1`, `-c copy` of a 64 s 1080p sample), waits for its admission and a warm-up, then measures a window.

| Option | Default | Meaning |
|---|---|---|
| `--encoder` | `gpu` | `gpu` or `cpu` |
| `--max-encoders` | 8 | `transcode.maxEncoders` (GeForce: at most 8 NVENC sessions) |
| `--source`, `--source-fps` | `h264`, 60 | Source codec (`hevc` = E-RTMP, `-rtmp_enhanced_codecs hvc1`, adds the compatibility rendition) and frame rate. 60 = R10.5 / P4 sample; the P9 runs use 30. Samples are generated on first use into `.tmp/loadtest/` (`transcode-sample.mjs`) |
| `--ladder` | `720:2500000:30,480:1200000:30,360:700000:30` | Hook ladder `height:bitrate:maxFps`, or `none` |
| `--counts`, `--max-streams` | 1,2,3,... , 40 | Stream counts: strictly increasing positive integers; each step starts publishers until there are `count` of them and waits until all new ones are ready (`--counts 1,3` adds two at step 2) |
| `--warmup`, `--hold` | 15, 60 | Seconds after admission / measurement window per step |
| `--latency-limit-ms`, `--fps-ratio` | 500, 0.95 | Stop thresholds |
| `--t` | 1 | `metadata.batchMaxWaitMs`; also the resolution of the latency measurement |
| `--tool-cpus`, `--engine-cpus` | `0,1,8,9`, the other online CPUs | The engine and its FFmpeg children share `--engine-cpus` (FFmpeg inherits the engine's affinity, so it is not pinned to one core as in P4) |
| `--out` | `/tmp/neolab-p9-load/<timestamp>-...` | Output directory |
| `--dump-metadata yes` | off | Raw metadata stream with receive timestamps (`metadata.ndjson`) |

Stop conditions (the first step where one holds ends the run): `admission_failed` (publisher ended or connection closed `rejected` / `limit_exceeded`, with the `engine_admissions_total` and `engine_connections_closed_total` deltas), `latency` (overall D22 p95 > limit), `fps` (a rendition's lowest per-stream mean fps < ratio x target), `encoder_errors` (`engine_transcoder_failures_total` / `_restarts_total` deltas or `transcoder session failed` log lines since the step began), `stream_failed`, `no_output`, `subscription_ended`.

**Latency (D22), as measured.** One metadata subscriber (protocol v2, all streams) stamps each chunk with a local monotonic time on arrival. A `part` message is sent when the part is complete and fetchable. For every non-gap part of a transcoded rendition that has a source (rendition `0`) part of the same connection with the same `msn` and the same start offset inside the segment (equal within 2 ms; every segment's part 0 and any other coincident start), latency = receive time of the transcoded part's message - receive time of the source part's message. Resolution: the batch wait `--t`. Parts that start at no source part start are not measured (D22).

**Output fps**: mean of `segment_end.frameRate` (frames / duration, measured by the engine) of the complete segments of the window, per stream and rendition; the target is `min(maxFrameRate, source fps)` (compat: the source fps). Also reported: media seconds per second (1.0 = real time) and gap parts.

**Resources per step**: `engine_transcoder_failures_total`, `engine_transcoder_restarts_total`, `engine_transcode_encoders_in_use` / `_limit`; CPU seconds of the engine process and of all its descendants (FFmpeg) from `/proc/<pid>/stat` (sampled every second, shown as percent of one core), `/proc/stat` utilization of the engine CPU set; GPU utilization, encoder utilization, decoder utilization and framebuffer memory from `nvidia-smi dmon -s um -d 1` (mean/max over the window) and the NVENC session count from `nvidia-smi --query-gpu=encoder.stats.sessionCount`.

Outputs in `--out`: `results.json` (options, sample, every step with all numbers, stop condition, engine log statistics), `summary.txt`, `engine.log`, `engine-config.json`, `hook-config.json`, `publishers.log`.
