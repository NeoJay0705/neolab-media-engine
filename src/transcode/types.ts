import type { TranscodeConfig } from "../config/index.js";
import type { RenditionFactory } from "../hls/store.js";
import type { Logger } from "../log/index.js";
import type { AacConfig } from "../media/aac.js";
import type { VideoConfig } from "../media/avc.js";
import type { CutterConfig } from "../media/cutter.js";
import type { VideoSample } from "../media/fmp4.js";
import type { Misalignment, PipelineOutput, RenditionPipeline } from "../media/rendition.js";
import type { SharedAudio } from "../media/rendition.js";
import type { SourceAudioConfig } from "../media/srcaudio.js";
import type { SchedulerCommand } from "../media/scheduler.js";
import type { TranscodeLease } from "./capacity.js";
import type { TranscodePlan } from "./plan.js";

export type { TranscodeLease } from "./capacity.js";
export type { AudioCodec, PlanSource, PlannedRendition, TranscodePlan } from "./plan.js";

/** One validated hook ladder entry (P9 design D19): height in pixels (even), bitrate in bit/s, maximum frame rate. */
export interface LadderEntry {
  readonly height: number;
  readonly bitrate: number;
  readonly maxFrameRate: number;
}

/** What the connection hands the media sink after T1 (the hook ladder and the unit reservation). */
export interface IngestTranscode {
  readonly ladder: readonly LadderEntry[];
  /** Holds the units of this connection (D20); the connection releases it on close. */
  readonly lease: TranscodeLease;
}

/**
 * What the pipeline hands the transcoder at T2 (first primary keyframe, all initial configurations seen). Everything T8
 * needs to run the session and drive the output lives here, so T8 does not need the pipeline's internals.
 */
export interface TranscoderHost {
  readonly connectionId: string;
  readonly streamId: string;
  readonly logger: Logger;
  readonly config: TranscodeConfig;
  /** The T2 plan: the renditions to encode and whether the audio is transcoded. Never empty of work (the factory is not called otherwise). */
  readonly plan: TranscodePlan;
  /**
   * The source configurations at T2: the primary video track and the AAC track. With transcoded audio (`plan.audio.transcode`)
   * there is no source AAC (`audio` is null: the configuration comes from FFmpeg's output) and `audioSource` is the source audio.
   */
  readonly source: { readonly video: VideoConfig; readonly audio: AacConfig | null; readonly audioSource?: SourceAudioConfig };
  /**
   * Transcoded audio (D18, `plan.audio.transcode`): where the session's AAC output goes. `config` makes the AAC configuration
   * exist (segments may start from then on); `frame` is one access unit, `ptsMs` on the source timeline (the session base added back).
   */
  readonly audio?: { config(config: AacConfig): void; frame(f: { ptsMs: number; data: Buffer }): void };
  /** This connection's units. T8 calls `lease.releaseUnits(1)` when a planned rendition is removed (D20) and `updatePlan` (plan.ts) on a source resolution change. */
  readonly lease: TranscodeLease;
  /**
   * The store's per-connection rendition factory (`role: "transcode" | "compat"`, `targetBitrate`). Not called by T7: T8 calls it
   * once a rendition's output exists (the store reports a rendition from its first segment on), wrapping the result as the
   * pipeline does for tracks. Absent when the pipeline has no store.
   */
  readonly addRendition: RenditionFactory | undefined;
  /** The ordered segment commands (D7). T8 feeds delayed followers from it; the listener is registered before the first `start` and is called before every other listener, the primary's included. */
  readonly scheduler: {
    subscribe(listener: (c: SchedulerCommand) => void): () => void;
    /** D17: the next not-yet-emitted `start` is a discontinuity for every rendition. */
    requestDiscontinuity(): void;
  };
  /** The connection's shared audio (D9); its `mode` is "transcoded" when `plan.audio.transcode`. */
  readonly sharedAudio: SharedAudio;
  /**
   * Builds a delayed follower (D8) with the connection's cutter configuration and shared audio, subscribed to `scheduler`.
   * The caller sets its configurations (`setConfigs`), feeds frames, and calls `unsubscribe` when it is done.
   */
  createFollower(opts: { output: PipelineOutput; onMisaligned?: (m: Misalignment) => void }): { follower: RenditionPipeline; unsubscribe: () => void };
  readonly cutter: CutterConfig;
}

/** A running transcoder of one connection. */
export interface Transcoder {
  /** The connection closed: stop every process and output. Idempotent; never throws. */
  close(): void;
  /**
   * A source video frame the primary rendition also gets (after the timeline, while a segment is open): `dts` / `cts` in
   * 90 kHz ticks. The scheduler's `start` of a segment is delivered (through `host.scheduler`) before its keyframe.
   */
  pushVideo?(frame: VideoSample): void;
  /** The primary video or AAC configuration changed (a source discontinuity follows through the scheduler). `audio` is null with transcoded audio. */
  sourceConfig?(video: VideoConfig, audio: AacConfig | null): void;
  /**
   * Transcoded audio (D18): a primary keyframe while no segment can start because the AAC configuration does not exist yet.
   * The session starts here (when none runs and the restart delay has passed); the frame is also fed to it. Later frames until the first
   * segment arrive through `pushVideo`.
   */
  prestart?(frame: VideoSample): void;
  /** Transcoded audio: one source audio frame (`ptsMs` on the source timeline). Dropped while no session can take it. */
  pushAudio?(frame: { ptsMs: number; data: Buffer }): void;
  /** Transcoded audio: the source audio configuration changed (a source discontinuity follows through the scheduler). */
  sourceAudio?(config: SourceAudioConfig): void;
}

/** Called once per connection at T2, after the capacity was settled. The units of `host.lease` already cover `host.plan`. */
export type TranscoderFactory = (host: TranscoderHost) => Transcoder;
