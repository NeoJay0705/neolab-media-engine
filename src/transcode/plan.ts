import type { VideoCodec } from "../media/avc.js";
import type { LadderEntry } from "./types.js";

/** Source audio codecs (P9 D18). Only `aac` parses until T8 adds the others. */
export type AudioCodec = "aac" | "opus" | "flac" | "ac3";

/** What the plan needs to know about the source at T2 (and again at a source resolution change). */
export interface PlanSource {
  /** Primary video track size (cropping applied) and codec. */
  readonly width: number;
  readonly height: number;
  readonly videoCodec: VideoCodec;
  readonly audioCodec: AudioCodec;
  /** Multitrack video input (R5.9): the hook ladder is ignored. */
  readonly multitrack: boolean;
  /** Sizes of the extra multitrack video tracks that are H.264 (R5.10). */
  readonly h264Tracks: readonly { readonly width: number; readonly height: number }[];
}

export interface PlannedRendition {
  /** Stable id inside the plan: `compat`, or `t<ladder index>`. */
  readonly key: string;
  readonly role: "transcode" | "compat";
  readonly width: number;
  readonly height: number;
  /** bit/s */
  readonly bitrate: number;
  /** Frame rate cap; null = the source frame rate (compat; the rate is measured by the session, D15). */
  readonly maxFrameRate: number | null;
}

export interface TranscodePlan {
  readonly source: PlanSource;
  /** Compat first (top resolution), then the ladder entries in hook order. */
  readonly renditions: readonly PlannedRendition[];
  readonly audio: { readonly transcode: boolean; readonly bitrate: number };
}

export interface PlanOptions {
  readonly compatBitrateKbps: number;
  readonly audioBitrateKbps: number;
}

/** Encoders the plan needs (D20): one per video rendition plus one for the AAC encoder. */
export function planUnits(plan: Pick<TranscodePlan, "renditions" | "audio">): number {
  return plan.renditions.length + (plan.audio.transcode ? 1 : 0);
}

/** True when the plan has anything to run. */
export const planHasWork = (plan: Pick<TranscodePlan, "renditions" | "audio">): boolean => planUnits(plan) > 0;

/** `height × source aspect`, rounded to an even number (D15). */
export function scaledWidth(height: number, source: Pick<PlanSource, "width" | "height">): number {
  return Math.max(2, Math.round((height * source.width) / source.height / 2) * 2);
}

/** R5.10: an H.264 rendition at the top resolution exists when the primary is H.264 or an H.264 track has its size. */
function hasH264Top(s: PlanSource): boolean {
  return s.videoCodec === "avc1" || s.h264Tracks.some((t) => t.width === s.width && t.height === s.height);
}

const compatOf = (s: PlanSource, o: PlanOptions): PlannedRendition => ({ key: "compat", role: "compat", width: s.width, height: s.height, bitrate: o.compatBitrateKbps * 1000, maxFrameRate: null });

/** D19 at T2: filters the ladder by the source height, adds the compatibility rendition, decides the audio. */
export function planTranscode(ladder: readonly LadderEntry[], source: PlanSource, opts: PlanOptions): TranscodePlan {
  const renditions: PlannedRendition[] = [];
  if (!hasH264Top(source)) renditions.push(compatOf(source, opts));
  if (!source.multitrack) {
    ladder.forEach((e, i) => {
      if (e.height >= source.height) return; // R5.9: never at or above the source
      renditions.push({ key: `t${i}`, role: "transcode", width: scaledWidth(e.height, source), height: e.height, bitrate: e.bitrate, maxFrameRate: e.maxFrameRate });
    });
  }
  return { source, renditions, audio: { transcode: source.audioCodec !== "aac", bitrate: opts.audioBitrateKbps * 1000 } };
}

export interface PlanUpdate {
  readonly plan: TranscodePlan;
  /** Renditions of the old plan that are gone (each releases one unit). */
  readonly removed: readonly PlannedRendition[];
  /** The compat rendition with its new size, when it exists. */
  readonly retargeted: PlannedRendition | null;
}

/**
 * D19 on a source resolution change: the compat rendition follows the new resolution, transcode renditions whose height is
 * no longer below the source are removed, none are added. The audio decision is kept.
 */
export function updatePlan(plan: TranscodePlan, source: PlanSource): PlanUpdate {
  const removed: PlannedRendition[] = [];
  const kept: PlannedRendition[] = [];
  let retargeted: PlannedRendition | null = null;
  for (const r of plan.renditions) {
    if (r.role === "compat") {
      retargeted = { ...r, width: source.width, height: source.height };
      kept.push(retargeted);
    } else if (r.height < source.height) {
      kept.push({ ...r, width: scaledWidth(r.height, source) });
    } else removed.push(r);
  }
  return { plan: { source, renditions: kept, audio: plan.audio }, removed, retargeted };
}
