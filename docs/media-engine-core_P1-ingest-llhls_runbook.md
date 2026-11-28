# P1 ingest-llhls — Manual OBS Runbook

Purpose: the human part of V9. OBS Studio at **default settings** publishes to the engine, and a browser plays the LL-HLS output with video and audio.
Prerequisites: Node ≥ 22, `npm install` done, OBS Studio, and Google Chrome on the same host.

## 1. Prepare local config (both files are gitignored)

```bash
npm run build
cp config.example.json config.json
cp examples/hook-server/allow.example.json examples/hook-server/allow.json
```

Edit the two files:
- `config.json`: set `hook.secret` to the same value as `secret` in `allow.json`, and set `hook.url` to `http://127.0.0.1:3000/hook`.
- `allow.json`: choose a stream key under `keys`.

Keep the default ports: RTMP 1935 and HTTP 8080.

## 2. Start the processes (one terminal each)

```bash
node examples/hook-server/server.mjs --config examples/hook-server/allow.json --port 3000
node dist/main.js --config config.json
node examples/player/serve.mjs --port 8081
```

## 3. Publish with OBS (default settings)

1. In **Settings → Stream**, set Service to `Custom…`, Server to `rtmp://127.0.0.1:1935/live`, and Stream Key to the key from `allow.json`.
2. Leave the Output settings at their defaults. Do not set a keyframe interval; this check uses OBS's default (250 frames, see external facts O7).
3. Add any video source (for example, a test pattern or screen capture) and an audio source, then click **Start Streaming**.
4. In the engine log, find `{"msg":"publish accepted","connectionId":"<id>",...}`.

## 4. Play

Open `http://127.0.0.1:8081/?src=http://127.0.0.1:8080/live/<connectionId>/llhls.m3u8` in Chrome. Unmute the player to hear audio.

## 5. Expected results (record them)

| Check | Expected |
|---|---|
| Video | Plays continuously |
| Audio | Audible after unmuting |
| Page errors | No fatal errors on the page |
| Latency | The latency shown on the page is recorded only, not gated. With the OBS default GOP, a viewer may start further from live until the next keyframe |
| OBS **Stop Streaming** | The engine logs `connection closed` with `reason: unpublished` (O1). The player stops at the end of the stream (`ENDLIST`) |
| Engine log | Contains no stream key and no hook secret |

Record: the OBS version, the date, whether each row passed, and the observed latency.

## 6. Record

Run 1 — 2026-11-28, engine `0ff0cdb`, OBS Studio 32.2.0 (Linux):
- **Setup:** OBS ran under Xvfb with a fresh profile; only the custom server and stream key were set. The source was a looping Media Source (test pattern plus a 440 Hz tone). Streaming was stopped through the obs-websocket `StopStream` request, which runs the same stop path as the button. Playback was checked in headless Chrome.
- **OBS defaults observed:** x264, 6000 kbps, keyint 250, 1024x640 at 30 fps; AAC 160 kbps, 48 kHz, stereo.

| Check | Result |
|---|---|
| Publish accepted | PASS |
| Video | PASS: 20.0 s of playback in 20 s; segments 8.333 s (250 frames) |
| Audio | PASS: decoded audio bytes increased; segment mean volume −21.1 dB |
| Page errors | PASS: no fatal errors |
| Latency (recorded) | min 1.63 s, median 1.70 s, max 1.72 s |
| Stop Streaming | PASS: `reason: unpublished`; playlist ends with `ENDLIST` and has no hint; the player reached the end |
| Engine log | PASS: no stream key, no hook secret |

Not covered: listening by ear, and a viewer joining mid-GOP.
