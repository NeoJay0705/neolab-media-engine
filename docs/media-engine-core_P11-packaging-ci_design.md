# P11 packaging-ci — Design

Status: CONFIRMED by the user after read-only review round 1. Review round 1: findings F1–F8 accepted (F3 simplified: `docker stop` after the publisher ends is enough to show that `SIGTERM` reaches PID 1). Requirements: `media-engine-core_requirements.md` §15 (R15.1–R15.5). Facts: `media-engine-core_external-facts.md` T4–T6.

## 1. Decisions

| # | Topic | Decision | Reason |
|---|---|---|---|
| D1 | Base image | `node:22-trixie-slim` for both stages (`ARG NODE_IMAGE`), referenced by tag, not digest | Debian 13 FFmpeg 7.1.5 has every component the engine uses; Debian 12 has 5.1 (T4). A tag picks up security updates on rebuild; private services pin the engine release (R15.5), and can pin a digest in their own build |
| D2 | Build stage | Copy `package.json`, `package-lock.json`, `tsconfig.json`, `src/`; `npm ci`; `npm run build` | The build needs only these; tests run in CI, not in the image build |
| D3 | Runtime stage | `apt-get install --no-install-recommends ffmpeg` (apt lists removed); `WORKDIR /app`; copy `dist/` and `package.json` (ESM `type: module`) from the build stage; `USER node` (uid 1000 of the base image); `ENV NVIDIA_DRIVER_CAPABILITIES=compute,utility,video`; `EXPOSE 1935 8080 8090 9464`; `ENTRYPOINT ["node", "dist/main.js"]`, `CMD ["--config", "/etc/neolab-media-engine/config.json"]` | R15.1: no development dependencies (the engine has no runtime npm dependencies), not root, config mounted at run time. The NVIDIA variable makes `--gpus` enough for NVENC (T5) and is ignored without a GPU |
| D4 | Signals | Node is PID 1 with no init process; exec-form `ENTRYPOINT` | PID 1 ignores only signals without a handler; `src/main.ts` handles `SIGTERM`, `SIGINT` and `SIGHUP` (R15.2). FFmpeg children are spawned and reaped by Node and spawn no children of their own. Verified by V5 (exit code 0, not 137) |
| D5 | `.dockerignore` | Allowlist: `*`, then `!package.json`, `!package-lock.json`, `!tsconfig.json`, `!src/` | Nothing else (`config.json`, `.env`, keys, `.tmp/`, `node_modules/`, `dist/`, tests) can enter the build context (R15.1) |
| D6 | Ports in containers | Documented: inside the container, listeners use ports ≥ 1024 (for example RTMPS 1936, HTTPS 8443) and the LB or port mapping exposes 443 | A non-root process cannot bind ports < 1024 where `net.ipv4.ip_unprivileged_port_start` is not lowered (for example Kubernetes defaults) |
| D7 | GPU test skip (R15.4) | `test/helpers/nvenc.ts` exports `hasNvenc`: one synchronous probe at module load with the engine's own `GPU_PROBE_ARGS` and `PROBE_TIMEOUT_MS` (imported from `src/transcode/probe.ts`). In `test/transcode-process.test.ts` the real-GPU case becomes `it.skipIf(!hasNvenc)` with `(requires an NVENC GPU)` in its name, and when skipped the file logs `skipping NVENC GPU test: no usable h264_nvenc encoder` with `console.log` | Only this case needs a real GPU (T6). The default reporter of `npm test` does not print skipped test names in non-TTY runs (Vitest `renderSucceed`), but prints `console.log` output, so the reason is visible in CI; on the development machine the probe succeeds and the case runs |
| D8 | Container acceptance test | `test/e2e/container.test.ts`, a `describe.skipIf(!ENGINE_IMAGE)` block named `(requires ENGINE_IMAGE)`. It runs the image with `docker run --name <unique> --network host`; the generated config is written with mode `0o644` (its directory `0o755`) and mounted read-only at the default `CMD` path `/etc/neolab-media-engine/config.json` (no `--config` override, so `CMD` is verified and uid 1000 can read it where the host user is not uid 1000, e.g. the runner's uid 1001); the test hook server and publisher run on the host (existing helpers). Cases: in the image, `id -u` ≠ 0, `/app` holds only `dist` and `package.json`, `ffmpeg -version` ≥ 6.1; `none` plays in hls.js; `cpu` ladder: `master.m3u8` lists the renditions and hls.js plays each level; `gpu` ladder, named `(requires an NVENC GPU and the nvidia Docker runtime)` and skipped unless `hasNvenc` and `docker info` lists the `nvidia` runtime, run with `--gpus all`; `docker kill -s HUP` logs `config reloaded`; after the publisher ends, `docker stop` and the **container** exit code (`docker wait` / `.State.ExitCode`, not the `docker stop` CLI status) is 0. Cleanup: `docker rm -f <name>` | Verifies the artifact that will run (R15.1, R15.2) and the FFmpeg 7.1 transcoder path, which the host tests (FFmpeg 6.1) do not cover; repeatable for later image changes. A signal without a handler would leave PID 1 running until `docker stop` kills it (137) |
| D9 | CI workflow | `.github/workflows/ci.yml`, on `push` and `pull_request` to `main`, `ubuntu-24.04`, `permissions: contents: read`, `timeout-minutes: 15`: checkout, setup-node 22 with npm cache, `apt-get install ffmpeg`, `npm ci`, `npm test`, `docker build .` | R15.4. Official GitHub actions only, at their current major version |
| D10 | E2E workflow | `.github/workflows/e2e.yml`, `workflow_dispatch` only, `permissions: contents: read`, `timeout-minutes: 30`: the same setup, `npm run build`, `docker build -t neolab-media-engine:e2e .`, then `ENGINE_IMAGE=neolab-media-engine:e2e npm run test:e2e -- --no-file-parallelism` | R15.4. The runner has Chrome and Docker; the GPU cases skip there (D7, D8). Sequential files: the runner has 4 vCPUs and the CPU transcoding tests assert frame rate and bitrate (about 1.9 cores per stream) |
| D11 | Documents | `docs/media-engine-core_operations.md` new §13 Container: build, run (CPU, GPU), mounts (config and TLS files readable by uid 1000; with `SIGHUP` rotation mount the parent directory, not a single file or a Kubernetes `subPath`, whose pinned inode never shows a replaced file; recording directory writable by uid 1000), ports (D6), `docker stop -t` / orchestrator grace period ≥ drain needs + `shutdown` timeouts, FFmpeg GPL note for anyone who distributes a built image, version pinning. `README.md`: Requirements and Tests lines updated, one line pointing to operations §13 | R15.3 |
| D12 | Release | After acceptance: annotated tag `v0.1.0` on the accepted commit, pushed after the user agrees | R15.5 |

## 2. Verification

| # | Requirement | Check | Why kept |
|---|---|---|---|
| V1 | R15.1 | `docker build` succeeds; the D8 image case passes (`id -u` ≠ 0, `/app` lists only `dist` and `package.json`, `ffmpeg -version` ≥ 6.1) | The artifact's contents and user |
| V2 | R15.1 | Container `none`: FFmpeg publish, hls.js plays (D8) | The container serves playable LL-HLS |
| V3 | R15.1 | Container `cpu` ladder: renditions in `master.m3u8`, hls.js plays each level (D8) | FFmpeg 7.1 in the image differs from the tested 6.1 |
| V4 | R15.1 | Container `gpu` ladder on the development machine (D8) | NVENC, NVDEC and `scale_cuda` through the container runtime |
| V5 | R15.2 | `SIGHUP` → `config reloaded`; `docker stop` → container exit code 0 (D8) | PID 1 signal handling; a missing handler gives 137 after the stop timeout |
| V6 | R15.4 | `npm test` on the development machine passes with the GPU case run; the CI workflow passes on GitHub (without D7 the GPU case would fail there) and its log shows the skip reason | The skip works both ways, with a visible reason |
| V7 | R15.4 | The user starts the E2E workflow once; the run conclusion is read from the public GitHub API | The manual workflow works on a runner |
| V8 | R15.3 | Operations §13 covers build, CPU and GPU run (matching the Dockerfile and V2–V5), the termination grace period and the FFmpeg GPL note | The documented steps are the tested ones; every R15.3 item is present |
| V9 | R15.5 | `git ls-remote --tags origin v0.1.0` shows the annotated tag on the accepted commit | The release the private services pin exists |

`npm test` stays green on the development machine; `test/e2e/container.test.ts` without `ENGINE_IMAGE` reports its cases skipped. The other e2e files are unchanged and run in full in V7.

## 3. Non-functional

- Image size: the Debian FFmpeg package and its libraries dominate; accepted for one image serving `none`, `cpu` and `gpu` (R15.1).
- CI time: `npm test` on a hosted runner may expose timing-sensitive tests; a failure there is corrected in the test, not by retrying.
- Out of scope: publishing images, multi-architecture builds, Kubernetes manifests, dependency update automation.
