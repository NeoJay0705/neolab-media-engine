import type { Config } from "../config/index.js";
import type { RenditionFactory, RenditionOutput } from "../hls/store.js";
import type { Logger } from "../log/index.js";
import type { CloseReason, MediaSink, SinkControl } from "../rtmp/sink.js";
import { type AacConfig } from "./aac.js";
import { type VideoConfig } from "./avc.js";
import { MediaError } from "./errors.js";
import { VIDEO_TIMESCALE } from "./fmp4.js";
import { parseAudioMessage, parseVideoMessage, type AudioTag, type VideoTag } from "./flv.js";
import { RenditionPipeline, SharedAudio, type PipelineOutput } from "./rendition.js";
import { Scheduler, type SchedulerCommand } from "./scheduler.js";
import { Timeline } from "./timeline.js";

export { codecString, measuredFrameRate, type InitInfo, type PipelineOutput } from "./rendition.js";

export interface PipelineDeps {
  hls: Config["hls"];
  logger: Logger;
  output: PipelineOutput;
  /**
   * P9 D12: creates the output of an extra rendition of this connection (the store's `ConnectionOutput.addRendition`).
   * Absent (tests with a bare output): `PipelineSink.addRendition` throws and multitrack video tracks other than track 0
   * are not output.
   */
  addRendition?: RenditionFactory;
  /** Wall clock in epoch ms (for EXT-X-PROGRAM-DATE-TIME). */
  now?: () => number;
  /** R3.12: a backward step up to this is corrected. Default 100 (config `rtmp.timestampToleranceMs`). */
  timestampToleranceMs?: number;
  /** R3.13: a larger step starts a new discontinuity range. Default min(5000, maxSegmentDurationSec * 500). */
  timestampJumpMs?: number;
}

/** The pipeline's sink plus the internal hook to add extra renditions' outputs to the connection's store output (P9 D12). */
export interface PipelineSink extends MediaSink {
  /** Adds a rendition to the connection's output; feed the returned output from a follower; its `end()` removes the rendition. */
  addRendition: RenditionFactory;
  /**
   * True once the input sent a Multitrack video packet (E-RTMP, P9 D11, R3.19): the encoder sends its own ABR ladder, so the
   * hook transcode ladder is not used (R5.9). For the transcoding task to read.
   */
  readonly isMultitrack: boolean;
}

/**
 * A track removed at a misalignment is already in outage when it is closed, and the `start` it was waiting for has begun a
 * gap segment of no length. A segment is passed on with its first part only, so such a segment never reaches the output
 * (the playlist of the removed rendition would end with a zero-length segment).
 */
function announceWithFirstPart(out: RenditionOutput): RenditionOutput {
  let held: Parameters<PipelineOutput["segmentStart"]>[0] | null = null;
  const release = (): void => {
    if (held === null) return;
    const s = held;
    held = null;
    out.segmentStart(s);
  };
  return {
    id: out.id,
    init: (version, bytes, info) => out.init(version, bytes, info),
    segmentStart: (s) => {
      release();
      held = s;
    },
    part: (p) => {
      release();
      out.part(p);
    },
    hint: (h) => {
      release();
      out.hint(h);
    },
    segmentEnd: (e) => {
      if (held !== null) held = null; // no part: nothing to end
      else out.segmentEnd(e);
    },
    end: () => {
      held = null;
      out.end();
    },
  };
}

/** An extra video track (P9 D11): a delayed follower fed from the track's own timeline. */
interface TrackState {
  id: number;
  video: VideoConfig | null;
  /** Created at the first scheduler `start` after the configuration. */
  follower: RenditionPipeline | null;
  unsubscribe: (() => void) | null;
  removed: boolean;
  /** R3.14: the track's own 32-bit timestamp unwrapping. */
  lastRaw: number | undefined;
  lastExt: number;
  /** Frames not yet released to the follower (the primary has not reached their DTS yet). `ext` in ms (unwrapped, without the timeline offset). */
  held: { ext: number; cts: number; keyframe: boolean; data: Buffer }[];
}

/** Largest number of frames a track may hold waiting for the primary track. */
const MAX_HELD_FRAMES = 1000;

/**
 * FLV tags -> fMP4 init / parts / segments (design §5, §6.1, §6.4). P9 D7/D8: the segment decisions are the connection's
 * `Scheduler`'s; the primary output is a synchronous `RenditionPipeline` following its commands.
 */
export function createMediaPipeline(deps: PipelineDeps, ctl: SinkControl): PipelineSink {
  const { logger } = deps;
  const now = deps.now ?? Date.now;
  const partTargetTicks = deps.hls.partTargetMs * 90;
  const segmentTargetTicks = deps.hls.segmentTargetMs * 90;
  const maxSegmentTicks = deps.hls.maxSegmentDurationSec * VIDEO_TIMESCALE;

  let video: VideoConfig | null = null;
  let audio: AacConfig | null = null;
  const scheduler = new Scheduler({ partTargetTicks, segmentTargetTicks, maxSegmentTicks, now, canStart: () => video !== null && audio !== null });
  const sharedAudio = new SharedAudio("source");
  /** First segment after a jump: drop stale audio (design §3.2). */
  let dropStale = false;
  const primary = new RenditionPipeline({
    cfg: { partTargetTicks, segmentTargetTicks, maxSegmentTicks },
    logger,
    output: deps.output,
    audio: sharedAudio,
    delayed: false,
    onPublished: () => {
      scheduler.markPublished();
      ctl.ready();
    },
    // every segment start clears it; the first one after a jump sets it again after the frame was given to the rendition
    onSegmentStart: () => {
      dropStale = false;
    },
  });
  scheduler.subscribe((c) => primary.command(c));

  const timeline = new Timeline({
    toleranceMs: deps.timestampToleranceMs ?? 100,
    jumpMs: deps.timestampJumpMs ?? Math.min(5000, deps.hls.maxSegmentDurationSec * 500),
    rangeGapMs: deps.hls.partTargetMs,
  });

  let dead = false; // fail() was called: ignore further input
  let ended = false;
  /** A timestamp jump happened since the last segment start (post-publish): the next segment drops stale audio. */
  let afterJump = false;
  let segmentStartMs = 0;
  let activeRate = 0;
  let activeFrameSamples = 1024;
  let audioNextDts: number | null = null;

  const fail = (detail: string): void => {
    if (dead) return;
    dead = true;
    logger.warn("media_pipeline_fail", { detail });
    ctl.fail(detail);
  };

  /** A differing config arrived (design §5.4): before the first part the open segment is discarded, after it closed and the next keyframe starts a new one. */
  const onConfigChanged = (): void => {
    primary.setConfigs(video, audio);
    for (const st of tracks.values()) st.follower?.setConfigs(st.video, audio);
    scheduler.sourceDiscontinuity("config");
  };

  /** The timeline reported a jump (R3.13, D8). */
  const onJump = (): void => {
    if (scheduler.published) afterJump = true;
    scheduler.sourceDiscontinuity("jump");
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

  // ---- extra video tracks (P9 D11) ----
  let multitrack = false;
  const tracks = new Map<number, TrackState>();
  /**
   * The primary video track's position: its unwrapped timestamp, the timeline offset (out = ext + offset, without the D5
   * shift) and its output DTS. Secondary tracks use the same clock: same 32-bit timeline, the primary's offset.
   */
  let prim: { raw: number; ext: number; offsetMs: number; dtsMs: number } | null = null;
  const maxHeldMs = deps.hls.maxSegmentDurationSec * 1000;

  const removeTrack = (st: TrackState, reason: string, extra: Record<string, unknown> = {}): void => {
    if (st.removed) return;
    st.removed = true;
    st.held = [];
    st.unsubscribe?.();
    logger.warn("track_removed", { track: st.id, reason, ...extra });
    st.follower?.close(); // the rendition ends: the store removes it
  };

  const createFollower = (st: TrackState, start: Extract<SchedulerCommand, { type: "start" }>): void => {
    const follower = new RenditionPipeline({
      cfg: { partTargetTicks, segmentTargetTicks, maxSegmentTicks },
      logger,
      output: announceWithFirstPart(deps.addRendition!({ role: "track", track: st.id })),
      audio: sharedAudio,
      delayed: true,
      reportDiscBefore: true,
      onMisaligned: (m) => removeTrack(st, m.kind, { msn: m.msn, dts: m.dts, pts: m.pts }),
    });
    follower.setConfigs(st.video, audio);
    st.follower = follower;
    st.unsubscribe = scheduler.subscribe((c) => follower.command(c));
    follower.command(start); // the listener list was copied before this command went out
  };

  // A track starts at the first `start` after its configuration (the primary's listener is registered first).
  scheduler.subscribe((c) => {
    if (c.type !== "start" || !deps.addRendition) return;
    for (const st of tracks.values()) if (!st.removed && st.follower === null && st.video !== null) createFollower(st, c);
  });

  /** Releases the track's frames the primary has reached (DTS <= the primary's); without a follower they are dropped (the next `start` is awaited). */
  const drainTrack = (st: TrackState): void => {
    if (prim === null) return;
    while (!st.removed && st.held.length > 0 && st.held[0]!.ext + prim.offsetMs <= prim.dtsMs) {
      const f = st.held.shift()!;
      st.follower?.pushVideo({ dts: (f.ext + prim.offsetMs) * 90, cts: f.cts * 90, duration: 0, data: f.data, keyframe: f.keyframe });
    }
  };

  const onSecondaryTag = (st: TrackState, ts: number, tag: VideoTag): void => {
    if (st.removed || tag.kind === "ignore") return;
    if (tag.kind === "config") {
      if (st.video?.codec === tag.config.codec && st.video.raw.equals(tag.config.raw)) return;
      st.video = tag.config;
      st.follower?.setConfigs(st.video, audio);
      return;
    }
    if (st.video === null) return; // before the first configuration
    // R3.14: own unwrapping; a track's first timestamp is placed next to the primary's
    const ext = st.lastRaw === undefined ? (prim === null ? ts : prim.ext + ((ts - prim.raw) | 0)) : st.lastExt + ((ts - st.lastRaw) | 0);
    st.lastRaw = ts;
    st.lastExt = ext;
    st.held.push({ ext, cts: tag.cts, keyframe: tag.keyframe, data: tag.data });
    if (st.held.length > MAX_HELD_FRAMES || ext - st.held[0]!.ext > maxHeldMs) {
      removeTrack(st, "backlog");
      return;
    }
    drainTrack(st);
  };

  const onVideoTag = (ts: number, payload: Buffer): void => {
    const msg = parseVideoMessage(payload, (id) => (id === 0 ? video : tracks.get(id)?.video) ?? undefined);
    if (msg.multitrack) multitrack = true;
    for (const r of msg.tracks) {
      if (r.trackId === 0) {
        if (r.error) throw r.error;
        onPrimaryTag(ts, r.tag);
        continue;
      }
      let st = tracks.get(r.trackId);
      if (!st) tracks.set(r.trackId, (st = { id: r.trackId, video: null, follower: null, unsubscribe: null, removed: false, lastRaw: undefined, lastExt: 0, held: [] }));
      if (r.error) removeTrack(st, r.error.detail); // one bad track must not end the stream (D11)
      else onSecondaryTag(st, ts, r.tag);
    }
  };

  const onPrimaryTag = (ts: number, tag: VideoTag): void => {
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
    const ext = prim === null ? ts : prim.ext + ((ts - prim.raw) | 0); // the timeline's own unwrapping, repeated
    prim = { raw: ts, ext, offsetMs: t.outMs - t.shiftMs - ext, dtsMs: t.outMs };
    onPrimaryFrame(t, tag);
    for (const st of tracks.values()) drainTrack(st);
  };

  const onPrimaryFrame = (t: ReturnType<Timeline["map"]>, tag: Extract<VideoTag, { kind: "frame" }>): void => {
    if (t.kind === "jump") onJump();
    const sample = { dts: t.outMs * 90, cts: (tag.cts - t.shiftMs) * 90, duration: 0, data: tag.data, keyframe: tag.keyframe };
    const wasOpen = scheduler.open;
    if (scheduler.frame({ dts: sample.dts, pts: sample.dts + sample.cts, keyframe: sample.keyframe }) === "segment_too_long") {
      fail("segment_too_long");
      return;
    }
    if (!scheduler.open) return; // no segment: before the first keyframe with both configs, or pending a discontinuity
    if (!wasOpen) {
      // The scheduler started a segment (stream start §5.5, or after a discontinuity §5.4, R3.13).
      // The audio clock only restarts when its tick unit changed; otherwise it continues from the last flushed frame.
      const a = audio!;
      if (a.sampleRate !== activeRate) audioNextDts = null;
      activeRate = a.sampleRate;
      activeFrameSamples = a.samplesPerFrame;
      sharedAudio.format = { rate: activeRate, frameSamples: activeFrameSamples };
      segmentStartMs = t.outMs;
      const jumped = afterJump;
      afterJump = false;
      primary.pushVideo(sample);
      dropStale = jumped; // after the segment start cleared it
      return;
    }
    primary.pushVideo(sample);
  };

  const onAudioTag = (ts: number, payload: Buffer): void => {
    // Only audio track 0 is used; other tracks are ignored, errors in their packets included (R3.19).
    for (const r of parseAudioMessage(payload).tracks) {
      if (r.trackId !== 0) continue;
      if (r.error) throw r.error;
      onPrimaryAudio(ts, r.tag);
    }
  };

  const onPrimaryAudio = (ts: number, tag: AudioTag): void => {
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
    if (!scheduler.open) return; // before the first segment, or pending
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
    sharedAudio.push({ dts, duration: activeFrameSamples, data: tag.data });
  };

  return {
    get isMultitrack() {
      return multitrack;
    },
    addRendition(spec) {
      if (!deps.addRendition) throw new Error("this pipeline has no rendition factory");
      return deps.addRendition(spec);
    },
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
      scheduler.close(); // the primary completes (ready) or discards (not ready) the open segment
      // The tracks complete their segments while the connection's output is live, then the primary's end() ends it all.
      for (const st of tracks.values()) {
        st.held = [];
        st.follower?.endInput();
      }
      primary.close();
      for (const st of tracks.values()) st.follower?.close();
    },
  };
}
