import type { Config } from "../config/index.js";
import type { Logger } from "../log/index.js";
import type { CloseReason, MediaSink, SinkControl } from "../rtmp/sink.js";
import { type AacConfig } from "./aac.js";
import { type VideoConfig } from "./avc.js";
import { Cutter } from "./cutter.js";
import { MediaError } from "./errors.js";
import { buildInit, buildPart, VIDEO_TIMESCALE } from "./fmp4.js";
import { parseAudioTag, parseVideoTag } from "./flv.js";
import { Timeline } from "./timeline.js";

/** Init segment description for the metadata stream (design P3 §3.1). */
export interface InitInfo {
  /** RFC 6381 codecs string, "<avc>,<aac>", e.g. "avc1.64001f,mp4a.40.2". */
  codecs: string;
  width: number;
  height: number;
  /** AAC channel count (from the AudioSpecificConfig). */
  channels: number;
  /** AAC sample rate in Hz. */
  sampleRate: number;
}

/**
 * "<video codec string>,mp4a.40.<objectType>". The video part is the configuration's `codecString`; without one (an
 * avcC only) it is "avc1.PPCCLL" (profile, compatibility, level from the avcC, two lowercase hex digits each).
 */
export function codecString(video: Pick<VideoConfig, "raw"> & Partial<Pick<VideoConfig, "codecString">>, aac: Pick<AacConfig, "objectType" | "sbr" | "ps">): string {
  const audioType = aac.ps ? 29 : aac.sbr ? 5 : aac.objectType;
  return `${video.codecString ?? `avc1.${video.raw.subarray(1, 4).toString("hex")}`},mp4a.40.${audioType}`;
}

export interface PipelineOutput {
  /** Before any segmentStart that uses it. */
  init(version: number, bytes: Buffer, info: InitInfo): void;
  segmentStart(s: { msn: number; initVersion: number; discontinuity: boolean; programDateTime: number }): void;
  part(p: { msn: number; index: number; durationSec: number; independent: boolean; bytes: Buffer }): void;
  /** After each part except the final one. */
  hint(next: { msn: number; index: number }): void;
  /** `frameRate`: measured frames per second of the segment's video (design P5 D4); 0 = unknown. */
  segmentEnd(s: { msn: number; durationSec: number; frameRate: number }): void;
  /** Exactly once, after close(). */
  end(): void;
}

export interface PipelineDeps {
  hls: Config["hls"];
  logger: Logger;
  output: PipelineOutput;
  /** Wall clock in epoch ms (for EXT-X-PROGRAM-DATE-TIME). */
  now?: () => number;
  /** R3.12: a backward step up to this is corrected. Default 100 (config `rtmp.timestampToleranceMs`). */
  timestampToleranceMs?: number;
  /** R3.13: a larger step starts a new discontinuity range. Default min(5000, maxSegmentDurationSec * 500). */
  timestampJumpMs?: number;
}

interface PendingSegment {
  msn: number;
  initVersion: number;
  discontinuity: boolean;
  programDateTime: number;
  initBytes: Buffer;
  initInfo: InitInfo;
}

/**
 * Design P5 D4: (n - 1) / (lastDts - firstDts) in frames per second, rounded to 3 decimals; 0 (unknown) when n < 2 or
 * the span is below 1 s (ms-resolution timestamps make shorter spans too coarse).
 */
export function measuredFrameRate(s: { videoFrames: number; firstVideoDts: number; lastVideoDts: number }): number {
  if (s.videoFrames < 2) return 0;
  const spanSec = (s.lastVideoDts - s.firstVideoDts) / VIDEO_TIMESCALE;
  if (!(spanSec >= 1)) return 0;
  return Math.round(((s.videoFrames - 1) / spanSec) * 1000) / 1000;
}

/** FLV tags -> fMP4 init / parts / segments (design §5, §6.1, §6.4). */
export function createMediaPipeline(deps: PipelineDeps, ctl: SinkControl): MediaSink {
  const { logger, output } = deps;
  const now = deps.now ?? Date.now;
  const cutter = new Cutter(
    {
      partTargetTicks: deps.hls.partTargetMs * 90,
      segmentTargetTicks: deps.hls.segmentTargetMs * 90,
      maxSegmentTicks: deps.hls.maxSegmentDurationSec * VIDEO_TIMESCALE,
    },
    {
      segmentStart: (s) => onSegmentStart(s),
      part: (p) => onPart(p),
      hint: (h) => output.hint(h),
      segmentEnd: (s) => output.segmentEnd({ msn: s.msn, durationSec: s.durationTicks / VIDEO_TIMESCALE, frameRate: measuredFrameRate(s) }),
    },
    logger,
  );

  const timeline = new Timeline({
    toleranceMs: deps.timestampToleranceMs ?? 100,
    jumpMs: deps.timestampJumpMs ?? Math.min(5000, deps.hls.maxSegmentDurationSec * 500),
    rangeGapMs: deps.hls.partTargetMs,
  });
  const maxSegmentMs = deps.hls.maxSegmentDurationSec * 1000;

  let dead = false; // fail() was called: ignore further input
  let ended = false;
  let ready = false;
  /** True after a config change or a timestamp jump post-ready, until the next keyframe starts a new segment. */
  let pending = false;
  /** A codec configuration changed since the last segment start (post-ready, also while pending): the next init version. */
  let configChanged = false;
  /** A timestamp jump happened: re-anchor PROGRAM-DATE-TIME at the next keyframe (D8). */
  let rebase = false;
  /** First segment after a jump: drop stale audio (design §3.2). */
  let dropStale = false;
  let segmentStartMs = 0;
  /** Output time of the last video frame given to the cutter, and (kept while pending) of the last flushed one (D9). */
  let lastPushedVideoOutMs = 0;
  let lastFlushedVideoOutMs = 0;
  let video: VideoConfig | null = null;
  let audio: AacConfig | null = null;
  let initVersion = 0;
  let moofSequence = 0;
  let anchor: { wall: number; dts: number } | null = null;
  /** First segment is announced together with its first part, so a pre-ready config change can discard it silently. */
  let unannounced: PendingSegment | null = null;
  let activeRate = 0;
  let activeFrameSamples = 1024;
  let audioNextDts: number | null = null;

  const fail = (detail: string): void => {
    if (dead) return;
    dead = true;
    logger.warn("media_pipeline_fail", { detail });
    ctl.fail(detail);
  };

  let emittedInit = -1;
  let builtInit: { version: number; bytes: Buffer; info: InitInfo } | null = null;

  const announce = (s: PendingSegment): void => {
    // A new init version is only ever created by a segment start, so init is emitted exactly when it first appears.
    if (s.initVersion !== emittedInit) {
      output.init(s.initVersion, s.initBytes, s.initInfo);
      emittedInit = s.initVersion;
    }
    output.segmentStart({ msn: s.msn, initVersion: s.initVersion, discontinuity: s.discontinuity, programDateTime: s.programDateTime });
  };

  function onSegmentStart(s: { msn: number; startDts: number; discontinuity: boolean }): void {
    dropStale = false; // a later segment of the cutter; the first segment after a jump sets it again after begin()
    if (builtInit?.version !== initVersion) {
      builtInit = {
        version: initVersion,
        bytes: buildInit(video!, audio!),
        info: { codecs: codecString(video!, audio!), width: video!.width, height: video!.height, channels: audio!.channels, sampleRate: audio!.outputSampleRate },
      };
    }
    const seg: PendingSegment = {
      msn: s.msn,
      initVersion,
      discontinuity: s.discontinuity,
      programDateTime: Math.round(anchor!.wall + (s.startDts - anchor!.dts) / 90),
      initBytes: builtInit.bytes,
      initInfo: builtInit.info,
    };
    if (ready) announce(seg);
    else unannounced = seg;
  }

  function onPart(p: { msn: number; index: number; durationTicks: number; independent: boolean; video: Parameters<typeof buildPart>[1]; audio: Parameters<typeof buildPart>[2] }): void {
    if (unannounced) {
      announce(unannounced);
      unannounced = null;
    }
    output.part({
      msn: p.msn,
      index: p.index,
      durationSec: p.durationTicks / VIDEO_TIMESCALE,
      independent: p.independent,
      bytes: buildPart(++moofSequence, p.video, p.audio),
    });
    if (!ready) {
      ready = true;
      ctl.ready();
    }
  }

  /** Post-ready: closes the open segment (if any) so that the next keyframe starts a new one (design §5.4, D8). */
  const flushForDiscontinuity = (): void => {
    if (!cutter.open) return; // already pending: lastFlushedVideoOutMs is kept
    // The hint announces part 0 of the segment the next keyframe starts, so the live playlist always has a hint.
    cutter.flush({ hintNext: true });
    lastFlushedVideoOutMs = lastPushedVideoOutMs;
    pending = true;
  };

  /** Pre-ready: nothing of the open segment was published; restart from the next keyframe. */
  const discardUnpublished = (): void => {
    cutter.reset();
    unannounced = null;
    anchor = null;
    builtInit = null; // built for configs that may since have changed (R3.4)
  };

  /** A differing config arrived (design §5.4). */
  const onConfigChanged = (): void => {
    if (!ready) {
      builtInit = null; // also when the cutter is closed after a pre-ready jump: the next segment must rebuild init
      if (cutter.open) discardUnpublished();
      return;
    }
    configChanged = true;
    flushForDiscontinuity();
  };

  /** The timeline reported a jump (R3.13, D8). */
  const onJump = (): void => {
    if (!ready) {
      if (cutter.open) discardUnpublished();
      return;
    }
    rebase = true;
    flushForDiscontinuity();
  };

  const sameBytes = (a: Buffer | null, b: Buffer): boolean => a !== null && a.equals(b);

  const handle = (fn: () => void): void => {
    try {
      fn();
    } catch (e) {
      if (e instanceof MediaError) fail(e.detail);
      else throw e;
    }
  };

  const onVideoTag = (ts: number, payload: Buffer): void => {
    const tag = parseVideoTag(payload, video ?? undefined);
    if (tag.kind === "ignore") return; // config and ignored tags never reach the timeline (R3.11)
    if (tag.kind === "config") {
      const changed = video?.codec !== tag.config.codec || !sameBytes(video?.raw ?? null, tag.config.raw);
      if (!changed) return;
      video = tag.config;
      onConfigChanged();
      return;
    }
    // frame
    const t = timeline.map("video", ts);
    if (t.kind === "jump") onJump();
    // D9: R5.1 also bounds the wait for the first keyframe after a discontinuity.
    if (pending && t.outMs - lastFlushedVideoOutMs > maxSegmentMs) {
      fail("segment_too_long");
      return;
    }
    const sample = { dts: t.outMs * 90, cts: (tag.cts - t.shiftMs) * 90, duration: 0, data: tag.data, keyframe: tag.keyframe };
    if (cutter.open) {
      lastPushedVideoOutMs = t.outMs;
      if (cutter.pushVideo(sample) === "segment_too_long") fail("segment_too_long");
      return;
    }
    // No open segment: stream start (§5.5) or pending discontinuity (§5.4, R3.13). Wait for a keyframe with both configs.
    if (!tag.keyframe || !video || !audio) return;
    let discontinuity = false;
    if (pending) {
      pending = false;
      if (configChanged) {
        initVersion++;
        configChanged = false;
      }
      discontinuity = true;
    }
    const afterJump = rebase;
    if (rebase) {
      anchor = { wall: now(), dts: sample.dts };
      rebase = false;
    } else {
      anchor ??= { wall: now(), dts: sample.dts };
    }
    // The audio clock only restarts when its tick unit changed; otherwise it continues from the last flushed frame.
    if (audio.sampleRate !== activeRate) audioNextDts = null;
    activeRate = audio.sampleRate;
    activeFrameSamples = audio.samplesPerFrame;
    segmentStartMs = t.outMs;
    lastPushedVideoOutMs = t.outMs;
    cutter.begin(sample, { discontinuity, audioRate: activeRate, audioFrameSamples: activeFrameSamples });
    dropStale = afterJump; // after begin(): its segment start clears the flag
  };

  const onAudioTag = (ts: number, payload: Buffer): void => {
    const tag = parseAudioTag(payload);
    if (tag.kind === "config") {
      if (!sameBytes(audio?.raw ?? null, tag.config.raw)) {
        audio = tag.config;
        onConfigChanged();
      }
      return;
    }
    if (tag.kind === "ignore") return; // enhanced SequenceEnd / MultichannelConfig: never reaches the timeline
    const t = timeline.map("audio", ts);
    if (t.kind === "jump") onJump();
    if (!cutter.open) return; // before the first segment, or pending
    if (dropStale) {
      // Frames of the old clock (and new-clock frames they would push late) in the first segment after a jump.
      const frameMs = (activeFrameSamples * 1000) / activeRate;
      const unclampedMs = t.outMs - t.shiftMs;
      if (unclampedMs < segmentStartMs - frameMs) return;
      if (audioNextDts !== null && (unclampedMs * activeRate) / 1000 + activeFrameSamples < audioNextDts) return;
    }
    const tsTicks = Math.round((t.outMs * activeRate) / 1000);
    let dts = audioNextDts ?? tsTicks;
    // RTMP clock ran ahead by more than one frame: move forward, never backward.
    if (audioNextDts !== null && tsTicks - audioNextDts > activeFrameSamples) dts = tsTicks;
    audioNextDts = dts + activeFrameSamples;
    cutter.pushAudio({ dts, duration: activeFrameSamples, data: tag.data });
  };

  return {
    onVideo(ts, payload) {
      if (dead || ended) return;
      handle(() => onVideoTag(ts, payload));
    },
    onAudio(ts, payload) {
      if (dead || ended) return;
      handle(() => onAudioTag(ts, payload));
    },
    close(_reason: CloseReason) {
      if (ended) return;
      ended = true;
      if (ready) cutter.flush();
      else cutter.reset();
      output.end();
    },
  };
}
