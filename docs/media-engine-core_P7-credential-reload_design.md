# P7 credential-reload — Design

Status: CONFIRMED by the user after read-only review rounds 1–2. Requirements: R9.7 and the P7 row of R10.6 in `media-engine-core_requirements.md`; delivery row P7 in §14 there. Tasks: `media-engine-core_P7-credential-reload_tasks.md`.

## 1. Decisions

| ID | Decision | Choice | Reason |
|---|---|---|---|
| D1 | Trigger | `SIGHUP` re-reads the config file given by `--config` at start. The handler is installed before the first listener binds. The reload runs synchronously in the handler (file reads included), so two reloads never overlap | Without a handler, Node.js terminates the process on `SIGHUP` (today's behavior). Reloads are rare; a few ms of blocking is acceptable |
| D2 | Config format | `control.secret`, `metadata.secret` and `http.shieldSecret` accept a non-empty string or a non-empty array of non-empty strings; parsed into `readonly string[]`. `hook.secret` stays a single string (outbound) | A single string stays valid (R9.7). An outbound credential has one value at a time |
| D3 | Bearer check | `bearerCheck` takes a list. The SHA-256 of the header is compared with every value's SHA-256 using `timingSafeEqual`, without an early exit | Constant time per value; the number of values is public configuration |
| D4 | Live credentials | One holder object (`src/reload/credentials.ts`) owns the current values: `hookSecret`, `controlSecrets`, `shieldSecrets` (absent when the check is off), `metadataSecrets` (secrets only; TLS is replaced on the servers, D8). Applying a reload replaces its snapshot in one synchronous assignment. Users read it at use time: each admission hook call, each event delivery attempt (retries included), each control and Shield request, each metadata subscribe | Today the values are copied at start (`src/main.ts` `EventSender`, `src/control/server.ts` `bearerCheck`, `src/http/server.ts` `shieldOk`, `callHook(config.hook)`); reading at use time makes later requests use the new values while open connections are untouched |
| D5 | Reloadable keys | `hook.secret`, `control.secret`, `metadata.secret`, `http.shieldSecret` (values only), `http.tls.certPath` / `keyPath` and `rtmps.certPath` / `keyPath` (paths and file contents; files are re-read even when the paths are unchanged). Every other key is not reloadable. Presence changes are not reloadable: adding or removing `rtmps`, `http.tls` or `http.shieldSecret` | R9.7 |
| D6 | Non-reloadable changes | The new config is compared with the running one key by key, excluding the D5 keys. Each differing key path (a name, never a value) is listed in the D9 line, logged at `warn` when the list is not empty. A presence change of `rtmps`, `http.tls` or `http.shieldSecret` is listed under that name only; the running value is kept and the reloadable keys are still applied. The result is still `success` | R9.7: ignored with a warning |
| D7 | Validation (all-or-nothing) | In order: `loadConfig(path)` (full validation as at start); for each listener whose TLS block (`http.tls`, `rtmps`) is present in both the running and the new config: TLS material with the existing `loadTlsMaterial` (readable, parseable, key matches certificate) and `tls.createSecureContext`. The config error for an unparseable file says `invalid JSON` (with the path) without the parser's message, which quotes the file content. Any error → `failure`: nothing applied | R9.7. Building the secure contexts before applying means the apply step cannot fail on TLS input. A TLS block that was added or removed is ignored (D6), so its files are not read. The `JSON.parse` message quotes the input near the error, which can be a secret (§7 F4) |
| D8 | Apply | One synchronous step: replace the holder snapshot (`shieldSecrets` only when `http.shieldSecret` is present in both configs; otherwise the running state is kept); for each listener loaded in D7 only: HTTP output `server.setSecureContext({ cert, key })` on the `https.Server`; RTMPS: replace the secure context that `src/rtmp/server.ts` reads when it creates each `TLSSocket` (after the PROXY header, if any). Existing TLS sockets keep their context | Node.js 22 provides `setSecureContext` on `tls.Server` / `https.Server` (§7 F1) |
| D9 | Log | `config reloaded` with `result: "success"` and `ignored` (key paths, possibly empty), at `info`, or `warn` when `ignored` is not empty; `warn` `config reload failed` with `error` (the `ConfigError` / `TlsError` message: key names, file paths and error codes, never values or file contents). Secret values and key material are never logged | R9.7 |
| D10 | Metric | Counter `engine_config_reloads_total{result="success"\|"failure"}` (only when metrics are enabled) | R10.6 P7 row |

## 2. Configuration (changes)

| Key | Type | Notes |
|---|---|---|
| `control.secret` | string or array of strings (≥ 1, each non-empty) | Parsed as `string[]` |
| `metadata.secret` | same | same |
| `http.shieldSecret` | same; absent = check off | same |
| `hook.secret` | string (unchanged) | An array is rejected |

`config.example.json` keeps single strings.

## 3. Components

- `src/config/index.ts`: D2 parsing; the D7 `invalid JSON` message (also at start); `ControlConfig.secret`, `MetadataConfig.secret`, `HttpConfig.shieldSecret` become `readonly string[]`.
- `src/http/bearer.ts`: D3.
- `src/reload/credentials.ts` (new): the D4 holder. `src/reload/index.ts` (new): `reload(path)` doing D7 → D6 → D8 → D9 → D10, with its dependencies (holder, HTTP server, RTMP server, logger, metric) passed in so it can be tested in process.
- `src/admission/hook.ts`, `src/rtmp/connection.ts` / `server.ts`: the hook secret comes from the holder per call.
- `src/events/index.ts`: `EventSenderOptions.secret` becomes a function read on each attempt.
- `src/control/server.ts`, `src/http/server.ts`: bearer checks read the holder per request; `http/server.ts` exposes the D8 TLS replacement.
- `src/rtmp/server.ts`: exposes the D8 RTMPS context replacement.
- `src/metrics/engine.ts`: D10.
- `src/main.ts`: builds the holder from the start config, installs the D1 handler.

## 4. Operations document

`docs/media-engine-core_operations.md` (main agent):
- §2 Secrets: rotation procedure. Inbound secrets: add the new value next to the old one → `SIGHUP` → move clients to the new value → remove the old value → `SIGHUP`. `hook.secret`: the backend accepts both the old and the new value → change it → `SIGHUP` → the backend drops the old value.
- §10 TLS: a certificate is replaced by updating the files and sending `SIGHUP`; a restart is needed only to enable or disable TLS.
- §8 Alerts: a row for `engine_config_reloads_total{result="failure"}`.

## 5. Out of scope

Reloading any other key (log level, limits, listeners, URLs); file watching or a control API trigger; reloading on a timer.

## 6. Verification (acceptance)

| ID | Requirement | Check | Why it is kept | Level |
|---|---|---|---|---|
| V1 | R9.7 (multiple values) | Config: string and array forms of the three inbound secrets parse to lists; `[]`, `""`, a non-string element and an array `hook.secret` are rejected | The rotation window depends on the format | unit |
| V2 | R9.7 (constant-time, multiple values) | `bearerCheck` with two values accepts either and rejects anything else; one value behaves as before | Old and new values valid together | unit |
| V3 | R9.7 (all-or-nothing, ignore rule, no secrets in logs), R10.6 | In-process `reload` with temporary files: invalid JSON with a secret next to the syntax error, an invalid value, an unreadable certificate and a key that does not match → `failure`, holder and TLS unchanged, failure counted; changed `certPath` / `keyPath` pointing to new files → applied; a non-reloadable change (e.g. `rtmp.port`; adding and removing `http.tls` and `rtmps`; adding and removing `http.shieldSecret`) → its key path in the warning, the running value kept (an added TLS block's files are not read, a removed one keeps serving, the Shield check keeps its state), reloadable keys applied, `success` counted; no captured log line contains any secret value or key material | Every validation and ignore branch, deterministically | unit / in-process |
| V4 | R9.7, R10.6 (end to end) | The `dist/main.js` process with RTMPS, HTTPS, Shield, control, metadata and a hook/event receiver. Before the reload: an RTMPS publish, an HTTPS keep-alive connection and a metadata subscription are open, and the event receiver is failing so an event is queued for retry. Rewrite the config (old + new inbound values, new `hook.secret`) and the certificate files at the same paths, send `SIGHUP`. Expected: new HTTPS and RTMPS handshakes present the new certificate; the three open connections stay open and keep working; old and new inbound values both accepted on control, Shield and metadata; the next admission hook call and the retried queued event carry the new `hook.secret`; success metric 1. Second reload with the old values removed: old → 401, new → 200. Third reload with a corrupt certificate file: failure metric 1, new handshakes still present the second certificate | Only the real process proves the `SIGHUP` wiring and the swap on real listeners | process |

## 7. Verified facts

| ID | Fact | Evidence |
|---|---|---|
| F1 | `tls.Server.prototype.setSecureContext` and `https.Server.prototype.setSecureContext` exist in Node.js 22 | `node -e` on v22.23.4: both `function` |
| F2 | RTMPS creates each `TLSSocket` with a secure context chosen at accept time | `src/rtmp/server.ts` `startTls` |
| F3 | Event delivery builds the `Authorization` header on every attempt | `src/events/index.ts` `attempt()` |
| F4 | Node.js 22 `JSON.parse` errors quote the input: `{"control":{"secret":["OLD_SECRET","NEW_SECRET",]}}` → `Unexpected token ']', ..."W_SECRET",]}}" is not valid JSON`; `loadConfig` copies that message into `ConfigError` | `node -e` on v22.23.4; `src/config/index.ts` `loadConfig` |

