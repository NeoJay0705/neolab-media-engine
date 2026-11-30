import type { TranscodeConfig } from "../config/index.js";
import type { Logger } from "../log/index.js";
import type { PipelineDeps } from "../media/pipeline.js";
import type { IngestInfo } from "../rtmp/sink.js";
import { TranscodeCapacity } from "./capacity.js";
import { EncoderProbe, type ProbeRunner } from "./probe.js";
import { createFfmpegTranscoderFactory } from "./transcoder.js";
import type { TranscoderFactory } from "./types.js";

export * from "./capacity.js";
export * from "./plan.js";
export * from "./probe.js";
export { createFfmpegTranscoderFactory, measureFrameRate, RESTART_DELAY_MS, type SessionLike, type TranscoderDeps } from "./transcoder.js";
export type * from "./types.js";

/** Used with `transcode.encoder: none` (capacity 0: the factory is never called) and by tests that need no output. */
export const placeholderTranscoderFactory: TranscoderFactory = (host) => {
  host.logger.info("transcoder placeholder: plan accepted, no output", {
    renditions: host.plan.renditions.map((r) => ({ role: r.role, height: r.height, bitrate: r.bitrate })),
    audioTranscode: host.plan.audio.transcode,
  });
  return { close: () => undefined };
};

/** The node's transcoding state: capacity (D20), encoder probe (D21) and the transcoder factory (the FFmpeg transcoder, D15-D19). */
export interface TranscodeRuntime {
  readonly config: TranscodeConfig;
  readonly capacity: TranscodeCapacity;
  readonly probe: EncoderProbe;
  readonly factory: TranscoderFactory;
}

export interface TranscodeRuntimeOptions {
  /** Replaces the transcoder factory (tests). */
  factory?: TranscoderFactory;
  runner?: ProbeRunner;
  /** §5 metrics (`engine_transcoder_failures_total`, `engine_transcoder_restarts_total`). */
  hooks?: { failure(): void; restart(): void };
}

export function createTranscodeRuntime(config: TranscodeConfig, logger: Logger, opts: TranscodeRuntimeOptions = {}): TranscodeRuntime {
  const capacity = new TranscodeCapacity(config.encoder === "none" ? 0 : config.maxEncoders);
  const probe = new EncoderProbe(config, capacity, logger, opts.runner);
  const factory = opts.factory ?? (config.encoder === "none" ? placeholderTranscoderFactory : createFfmpegTranscoderFactory({ probe, ...(opts.hooks === undefined ? {} : { hooks: opts.hooks }) }));
  return { config, capacity, probe, factory };
}

/** The `PipelineDeps.transcode` of a connection (undefined when the connection holds no lease, i.e. no transcoding support is wired). */
export function pipelineTranscode(rt: TranscodeRuntime, info: IngestInfo): PipelineDeps["transcode"] {
  if (info.transcode === undefined) return undefined;
  return { connectionId: info.connectionId, streamId: info.streamId, config: rt.config, ladder: info.transcode.ladder, lease: info.transcode.lease, factory: rt.factory };
}
