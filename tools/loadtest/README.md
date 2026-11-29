# Load tools (P4)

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
- `saturated`: engine ELU > 0.8; lateness p99 > 500 ms; a failed stream (publisher exit, `engine_rtmp_connections` or connection ids changed, viewer error, metadata subscription ended); ingest < 90 % of streams x sample bitrate.
- `ok` otherwise.

Exit code: 1 on an `invalid` step, an unclean engine exit or any error; in `smoke` also when a V5 check fails (outcome `ok`, ingest within 20 %, output > 0, parts >= 90 %, no viewer errors, lateness p99 < 150 ms, batches > 0, same connection ids, no `timestamp_decreasing`).

## Outputs

`.tmp/loadtest/<timestamp>-<mode>/`: `results.json` (per step: inputs, engine metrics, viewer and subscriber statistics, tool ELUs, CPU sets, connection ids at window start and end, outcome and reasons), `summary.md`, `engine[-t<T>].log` (engine stdout/stderr), `engine-config*.json`, `hook-config*.json`, `publishers.log` (FFmpeg stderr) and, in `profile` mode, the `.cpuprofile` (top 20 functions by self time in the results).

## Notes

- `parts_expected` = measure seconds / part target x streams. The engine currently cuts a short extra part at the end of each 2 s segment (about 5 parts per segment for the sample), so `parts_received` is about 1.25 x expected.
- Lateness: per viewer, `offset = arrival - media time since the first received part`; lateness = offset - the minimum offset over warm-up and window.
