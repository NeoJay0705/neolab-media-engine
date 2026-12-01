# Media Engine Core — Verified External Facts

Status: verified for requirements §13. Sources: OBS Studio source at tag `32.2.0` (the version used for verification), and scripts run on Node.js v22.23.4 on Linux. Paths below are relative to the obs-studio repository.

## 1. OBS Studio 32.2.0 (RTMP output)

| # | Fact | Evidence | Impact |
|---|---|---|---|
| O1 | On a normal Stop, OBS sends `FCUnpublish` and then `deleteStream` before it closes the socket | `plugins/obs-outputs/librtmp/rtmp.c` `RTMP_Close` | `closed` reason `unpublished` is reliable for a normal stop (R6.1) |
| O2 | On a send error, OBS sets `SO_LINGER {1,0}`, so the peer receives an RST. It deliberately does **not** send an unpublish | `rtmp.c` `WriteN` (comment: services treat unpublish as a clean shutdown) | An abnormal drop maps to `disconnected`, or to `timeout` if the network is silent |
| O3 | Command sequence: handshake → `connect` → (on `_result`) `releaseStream`, `FCPublish`, `createStream` → `publish(null, <key>, "live")` → `@setDataFrame onMetaData` → AAC sequence header → AVC sequence header → media | `rtmp.c` (connect/createStream result handlers), `rtmp-stream.c` `init_send` / `send_headers` | The hook is called at `publish` (R4.1). Codec config arrives after admission |
| O4 | The stream key is the publish name. `tcUrl` contains only the server URL. `flashVer` is the constant `FMLE/3.0 (compatible; FMSc/1.0)` | `rtmp-stream.c` `RTMP_AddStream`, `RTMP_SetupURL` | The connect fields cannot identify an encoder (R3.6) |
| O5 | Reconnect is enabled by default: first delay 2 s, then ×~1.5 per retry (capped at 15 min), 25 retries | `frontend/widgets/OBSBasic.cpp` defaults; `libobs/obs-output.c` reconnect logic | A denied reconnect publish is retried with backoff. A first publish that is denied is **not** retried (it is only retried while OBS is already reconnecting) |
| O6 | Dead-connection detection: send timeout of 15 s (`TCP_USER_TIMEOUT` on Linux builds, otherwise `SO_SNDTIMEO`). There is no TCP keepalive and no RTMP ping. While the socket stalls, OBS drops B and P frames, but never audio or keyframes | `rtmp.c` timeouts; `rtmp-stream.c` `check_to_drop_frames` | On a silent network loss, OBS reconnects after ~15 s plus 2 s. The engine must detect the dead old connection with its own no-media timeout (R3.5) |
| O7 | Default keyframe interval: `keyint_sec = 0` for x264, NVENC and the others. Simple mode with a custom server does not force a value. With 0, x264 keeps libx264's preset default of 250 frames (verified by T3), and NVENC uses 250 frames. Only the auto-config wizard sets 2 s | `plugins/obs-x264/obs-x264.c`, `plugins/obs-nvenc/nvenc.c`, `frontend/utility/SimpleOutput.cpp`, `frontend/wizards/AutoConfigTestPage.cpp` | The default GOP is about 8.3 s at 30 fps and 10 s at 25 fps. This matters for the R5.1 maximum segment duration: the default must either accept this, or the documentation must require a 2 s keyframe interval |
| O8 | An AAC audio track is always encoded and sent, even with no audio source (silence) | `libobs/obs-output.c` `can_begin_data_capture`; `libobs/media-io/audio-io.c` | Consistent with R3.1 (both tracks required) |

## 2. Node.js v22.23.4 (Linux)

| # | Fact | Result |
|---|---|---|
| N1 | `http2` with cleartext h2c and with TLS. On one session, a response held for 2 s does not block a concurrent request | PASS |
| N2 | A raw TLS TCP server (`tls.createServer`) works for RTMPS-style ingest | PASS |
| N3 | `net` `listen({reusePort: true})` lets two processes share a port (connections split 10/10 over 20 connections). Without it, the second process gets `EADDRINUSE` | PASS |
| N4 | `worker_threads`: a `net.Socket` cannot be posted to a worker, with or without `transferList`. `SharedArrayBuffer` plus `Atomics.waitAsync`/`notify` works. A `MessageChannel` port transferred to workers allows direct worker-to-worker messages | PASS |
| N5 | `http.createServer({ requestTimeout: 1000, headersTimeout: 500 })`: after the request body is complete, a chunked response that keeps writing for 3.5 s ends normally (not cut by `requestTimeout`) | PASS |

## 3. Tooling

| # | Fact | Result |
|---|---|---|
| T1 | The project requires `ffmpeg` on PATH (system package). Docker is not required | Decided |
| T3 | FFmpeg 6.1.1 is installed from apt and provides the `libx264` and `aac` encoders. libx264 with preset `veryfast` and no GOP setting writes `keyint=250 keyint_min=25` (read from the encoder SEI) | PASS |
| T2 | hls.js 1.7.4, license Apache-2.0. `lowLatencyMode` exists in `HlsConfig` (`dist/hls.d.ts`) | PASS |
| T4 | (P11) Debian FFmpeg in the official Node.js 22 images: `node:22-bookworm-slim` (Debian 12) offers 5.1.9, below the required 6.1; `node:22-trixie-slim` (Debian 13, Node v22.23.5) offers 7.1.5 with `h264_nvenc`, `libx264`, `h264_cuvid`, `hevc_cuvid`, `av1_cuvid` and `scale_cuda` (the components the engine uses) | PASS (trixie) |
| T5 | (P11) In a `node:22-trixie-slim` container with Debian FFmpeg 7.1.5, `--gpus all` and `NVIDIA_DRIVER_CAPABILITIES=compute,utility,video` (NVIDIA Container Toolkit, driver 580, RTX 5060 Ti), an `h264_nvenc` encode succeeds | PASS |
| T6 | (P11) Of the `npm test` files, only `test/transcode-process.test.ts` ("gpu with the real ffmpeg on this machine starts") needs a real NVENC GPU; the other `gpu` cases use fake runners or only build arguments | PASS |
| T7 | (P11) The distribution FFmpeg's `scale_cuda` is compiled for the GPU (PTX JIT) at first use and cached in the CUDA compute cache (`$HOME/.nv/ComputeCache` or `CUDA_CACHE_PATH`). Host FFmpeg 6.1.1, RTX 5060 Ti, 1280x720 `hwupload_cuda,scale_cuda` + `h264_nvenc`, 30 frames: 0.90 s with the cache, 6.60 s with `CUDA_CACHE_DISABLE=1`; in a new `node:22-trixie-slim` container (FFmpeg 7.1.5) about 6.7 s, 0.9 s with a warm mounted cache. Every engine GPU session in a new container failed with `input_backlog` (limit 2000 ms) before the compilation ended | PASS (measured) |
| T8 | (P11) The P9 golden hashes of `npm test` differ on a GitHub-hosted `ubuntu-24.04` runner with the same packages as the development machine (`ffmpeg`/`libavcodec60` 7:6.1.1-3ubuntu5, `libx264-164` 2:0.164.3108+git31e19f9-1): the test inputs are FFmpeg-encoded at test time and the output bytes depend on the CPU (development machine: AMD Ryzen 7 3700X) | PASS (CI run of 4b5ff2f) |
