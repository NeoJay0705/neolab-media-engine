# neolab-media-engine

A live media origin written in TypeScript on Node.js. It accepts RTMP / RTMPS / Enhanced RTMP ingest and serves Low-Latency HLS (fMP4), with optional ABR transcoding through an external FFmpeg process and optional recording upload to object storage.

The engine is the **origin only**. Business decisions (admission, stream identity, viewer authorization, playlists for viewers, DVR/VOD playlists, retention) belong to external services that talk to the engine through the interfaces below.

## Features

- RTMP, RTMPS and Enhanced RTMP ingest: H.264, HEVC, AV1 video; AAC (including HE-AAC / HE-AAC v2), Opus, FLAC, AC-3 audio (non-AAC audio is transcoded to AAC); E-RTMP multitrack.
- LL-HLS output: parts, blocking playlist reload, preload hints, keyframe-aligned segments, discontinuities on codec changes and timestamp jumps.
- ABR: lower H.264 renditions transcoded by FFmpeg (GPU NVENC or CPU), keyframe-aligned with the source; multivariant playlist.
- Admission hook (fail closed), lifecycle events, control API (drain, terminate, queries), metadata subscription stream for playlist servers.
- Recording: every rendition uploaded to S3-compatible object storage (AWS S3, Google Cloud Storage XML API) or a local directory, with index objects for DVR and VOD.
- Operations: overload limits, PROXY protocol v1/v2, Prometheus metrics, graceful draining, TLS certificate and secret reload on `SIGHUP`.
- No runtime npm dependencies.

## Out of scope

Backend, playlist server, viewer authorization, CDN / edge shield, service registry and autoscaler are separate services. See `docs/media-engine-core_requirements.md` §12.

## Integration

| Interface | Direction | Document |
|---|---|---|
| Admission hook | engine → backend | `docs/media-engine-core_P1-ingest-llhls_design.md` §4, `docs/media-engine-core_P9-abr-ertmp_design.md` §2 (D19), `docs/media-engine-core_P10-recording-dvr_design.md` §1 (D2), `examples/hook-server/server.mjs` |
| Lifecycle events | engine → backend | `docs/media-engine-core_P2-lifecycle-control_design.md` §4 |
| Control API and health | backend / orchestrator → engine | `docs/media-engine-core_P2-lifecycle-control_design.md` §5, `docs/media-engine-core_operations.md` §3 |
| Metadata subscription | playlist server → engine | `docs/metadata-protocol.md`, `examples/playlist-builder/` |
| LL-HLS media | Shield → engine | `docs/media-engine-core_P1-ingest-llhls_design.md` §6, `docs/media-engine-core_P2-lifecycle-control_design.md` §7, `docs/media-engine-core_P9-abr-ertmp_design.md` §2 (D12) |
| Recording objects and index | engine → object storage → DVR / VOD builder | `docs/metadata-protocol.md` §10, `docs/media-engine-core_P10-recording-dvr_design.md` |
| Metrics | Prometheus → engine | `docs/media-engine-core_operations.md` §1, §8 |

Configuration, listeners, secrets, draining, limits, alerts, transcoding and recording setup: `docs/media-engine-core_operations.md`. Configuration template: `config.example.json`.

## Requirements

- Node.js 22 or later.
- FFmpeg 6.1 or later (with `h264_nvenc` for `gpu` or `libx264` for `cpu`), only for transcoding (`transcode.encoder` `gpu` or `cpu`) and for running the test suites. FFmpeg is run as a separate program and is not distributed with this project.

## Quick start

```bash
npm ci
npm run build
cp config.example.json config.json                                     # set hook.secret to the secret in allow.json
cp examples/hook-server/allow.example.json examples/hook-server/allow.json
node examples/hook-server/server.mjs --config examples/hook-server/allow.json --port 3000
node dist/main.js --config config.json                                 # in a second terminal
```

Publish to `rtmp://127.0.0.1:1935/live` with stream key `example-stream-key-1` (the other keys in `allow.json` require transcoding or recording to be configured), find `connectionId` in the `publish accepted` log line, and play `http://127.0.0.1:8080/live/<connectionId>/llhls.m3u8` (for example with `node examples/player/serve.mjs --port 8081` and `http://127.0.0.1:8081/?src=http://127.0.0.1:8080/live/<connectionId>/llhls.m3u8`). Step-by-step: `docs/media-engine-core_P1-ingest-llhls_runbook.md`.

Container: `docker build -t neolab-media-engine .` builds one image (with FFmpeg) for all transcoding modes; images are not published. Running it: `docs/media-engine-core_operations.md` §13.

## Tests

```bash
npm test            # build, type check, unit and process tests (FFmpeg/ffprobe; the NVENC GPU case is skipped without a GPU)
npm run test:e2e    # end-to-end tests; run `npm run build` first (Chrome, FFmpeg/ffprobe, Docker for the S3-compatible service);
                    # with ENGINE_IMAGE=<image> also the container tests
npm run loadtest    # load tools, see tools/loadtest/README.md
```

## License

Apache License 2.0. See `LICENSE`.
