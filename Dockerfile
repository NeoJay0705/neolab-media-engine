# neolab-media-engine: live media origin engine. One image for transcode.encoder none, cpu and gpu.
# Build:  docker build -t neolab-media-engine .
# Run:    docker run --network host -v /path/to/config-dir:/etc/neolab-media-engine:ro neolab-media-engine
#         (config-dir holds config.json; mount the directory so SIGHUP sees replaced files; see docs/media-engine-core_operations.md §13)
# GPU:    add --gpus all (NVIDIA Container Toolkit on the host).

ARG NODE_IMAGE=node:22-trixie-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE}
# Debian 13 (trixie) ships FFmpeg 7.1 with libx264, h264_nvenc, the *_cuvid decoders and scale_cuda.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /build/dist ./dist
COPY --from=build /build/package.json ./package.json
# D13: the GPU start check compiles FFmpeg's CUDA filter once (about 7 s) and caches it here; world-writable so any uid can write it.
# With a read-only root filesystem mount a writable volume at /var/cache/cuda.
RUN mkdir -p /var/cache/cuda && chmod 1777 /var/cache/cuda
ENV CUDA_CACHE_PATH=/var/cache/cuda
USER node
# With --gpus, the container runtime then mounts the NVENC/NVDEC libraries; without a GPU the variable is ignored.
ENV NVIDIA_DRIVER_CAPABILITIES=compute,utility,video
EXPOSE 1935 8080 8090 9464
# Node is PID 1 (exec form, no init): src/main.ts handles SIGTERM, SIGINT and SIGHUP.
ENTRYPOINT ["node", "dist/main.js"]
CMD ["--config", "/etc/neolab-media-engine/config.json"]
