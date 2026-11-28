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
