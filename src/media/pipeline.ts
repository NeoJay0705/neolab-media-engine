import type { Config } from "../config/index.js";
import type { Logger } from "../log/index.js";
import type { CloseReason, MediaSink, SinkControl } from "../rtmp/sink.js";
import { channelCount, type AacConfig } from "./aac.js";
import { type AvcConfig } from "./avc.js";
import { AAC_FRAME_SAMPLES, Cutter } from "./cutter.js";
import { MediaError } from "./errors.js";
import { buildInit, buildPart, VIDEO_TIMESCALE } from "./fmp4.js";
import { parseAudioTag, parseVideoTag } from "./flv.js";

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

/** "avc1.PPCCLL" (profile, compatibility, level from the avcC, two lowercase hex digits each) + "mp4a.40.<objectType>". */
export function codecString(avc: Pick<AvcConfig, "raw">, aac: Pick<AacConfig, "objectType">): string {
  return `avc1.${avc.raw.subarray(1, 4).toString("hex")},mp4a.40.${aac.objectType}`;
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

  let dead = false; // fail() was called: ignore further input
  let ended = false;
  let ready = false;
  /** True after a config change post-ready, until the next keyframe starts a new segment. */
  let pending = false;
  let video: AvcConfig | null = null;
  let audio: AacConfig | null = null;
  let initVersion = 0;
  let moofSequence = 0;
  let lastVideoTs = -1;
  let lastAudioTs = -1;
  let anchor: { wall: number; dts: number } | null = null;
  /** First segment is announced together with its first part, so a pre-ready config change can discard it silently. */
  let unannounced: PendingSegment | null = null;
  let activeRate = 0;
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
    if (builtInit?.version !== initVersion) {
      builtInit = {
        version: initVersion,
        bytes: buildInit(video!, audio!),
        info: { codecs: codecString(video!, audio!), width: video!.width, height: video!.height, channels: channelCount(audio!), sampleRate: audio!.sampleRate },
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

  /** A differing config arrived (design §5.4). */
  const onConfigChanged = (): void => {
    if (!cutter.open) return;
    if (!ready) {
      // Nothing of the open segment was published: restart from the next keyframe with the new config.
      cutter.reset();
      unannounced = null;
      builtInit = null;
      anchor = null;
      return;
    }
    // The hint announces part 0 of the segment the next keyframe starts, so the live playlist always has a hint.
    cutter.flush({ hintNext: true });
    pending = true;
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
    if (ts < lastVideoTs) {
      fail("timestamp_decreasing");
      return;
    }
    lastVideoTs = ts;
    const tag = parseVideoTag(payload, video?.nalLengthSize);
    if (tag.kind === "ignore") return;
    if (tag.kind === "config") {
      const changed = !sameBytes(video?.raw ?? null, tag.config.raw);
      if (!changed) return;
      video = tag.config;
      onConfigChanged();
      return;
    }
    // frame
    const sample = { dts: ts * 90, cts: tag.cts * 90, duration: 0, data: tag.data, keyframe: tag.keyframe };
    if (cutter.open) {
      if (cutter.pushVideo(sample) === "segment_too_long") fail("segment_too_long");
      return;
    }
    // No open segment: stream start (§5.5) or pending reconfiguration (§5.4). Wait for a keyframe with both configs.
    if (!tag.keyframe || !video || !audio) return;
    let discontinuity = false;
    if (pending) {
      pending = false;
      initVersion++;
      discontinuity = true;
    }
    anchor ??= { wall: now(), dts: sample.dts };
    activeRate = audio.sampleRate;
    audioNextDts = null;
    cutter.begin(sample, { discontinuity, audioRate: activeRate });
  };

  const onAudioTag = (ts: number, payload: Buffer): void => {
    if (ts < lastAudioTs) {
      fail("timestamp_decreasing");
      return;
    }
    lastAudioTs = ts;
    const tag = parseAudioTag(payload);
    if (tag.kind === "config") {
      if (!sameBytes(audio?.raw ?? null, tag.config.raw)) {
        audio = tag.config;
        onConfigChanged();
      }
      return;
    }
    if (!cutter.open) return; // before the first segment, or pending
    const tsTicks = Math.round((ts * activeRate) / 1000);
    let dts = audioNextDts ?? tsTicks;
    // RTMP clock ran ahead by more than one frame: move forward, never backward.
    if (audioNextDts !== null && tsTicks - audioNextDts > AAC_FRAME_SAMPLES) dts = tsTicks;
    audioNextDts = dts + AAC_FRAME_SAMPLES;
    cutter.pushAudio({ dts, duration: AAC_FRAME_SAMPLES, data: tag.data });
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
