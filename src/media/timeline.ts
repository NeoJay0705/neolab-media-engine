/**
 * Timestamp timeline (P6 design §3.1, D1-D7): maps the raw 32-bit RTMP timestamp of each frame tag to an output time
 * in ms. Handles the 32-bit wrap (R3.14), small backward steps (R3.12) and large jumps (R3.13). Pure and
 * deterministic; the pipeline calls it for frame tags only (R3.11).
 */

export type Track = "video" | "audio";

export interface TimelineResult {
  kind: "ok" | "jump";
  /** Output time in ms; never negative, never decreasing per track. */
  outMs: number;
  /** Video: ms the output time was moved forward (D5), to be subtracted from the composition offset. Audio: ms clamped (reported only). */
  shiftMs: number;
}

export interface TimelineConfig {
  toleranceMs: number;
  jumpMs: number;
  /** Gap inserted between the old and the new range at a jump (hls.partTargetMs, D6). */
  rangeGapMs: number;
}

interface TrackState {
  lastRaw: number;
  lastExt: number;
  /** Undefined until the first frame of the track. */
  lastOut: number | undefined;
  offset: number;
  range: number;
  pendingShift: number;
  /** Last forward step in ms (D6); 0 until the track has one. Kept across a jump: the frame interval does not change. */
  step: number;
}

const other = (t: Track): Track => (t === "video" ? "audio" : "video");

export class Timeline {
  private readonly st: Record<Track, TrackState> = {
    video: { lastRaw: 0, lastExt: 0, lastOut: undefined, offset: 0, range: 0, pendingShift: 0, step: 0 },
    audio: { lastRaw: 0, lastExt: 0, lastOut: undefined, offset: 0, range: 0, pendingShift: 0, step: 0 },
  };
  private rangeCounter = 0;

  constructor(private readonly cfg: TimelineConfig) {}

  map(track: Track, raw: number): TimelineResult {
    const s = this.st[track];
    const o = this.st[other(track)];
    const jump = this.cfg.jumpMs;

    // D2: serial-number arithmetic on the 32-bit timestamp.
    const ext = s.lastOut === undefined ? raw : s.lastExt + ((raw - s.lastRaw) | 0);
    s.lastRaw = raw;
    s.lastExt = ext;

    // D7: track start.
    if (s.lastOut === undefined) {
      if (o.lastOut === undefined) {
        s.offset = 0;
        s.range = this.rangeCounter++;
      } else {
        const out = ext + o.offset;
        if (out >= 0 && Math.abs(out - o.lastOut) <= jump) s.offset = o.offset;
        else s.offset = o.lastOut - ext;
        s.range = o.range;
      }
      s.pendingShift = 0;
      s.step = 0;
      s.lastOut = ext + s.offset;
      return { kind: "ok", outMs: s.lastOut, shiftMs: 0 };
    }

    const lastOut = s.lastOut;
    let out = ext + s.offset;
    const d = out - s.pendingShift - lastOut; // D4: the step check excludes the pending shift
    s.pendingShift = 0;

    let forward = d; // forward step for D6 (before D5)
    if (!(d >= -this.cfg.toleranceMs && d <= jump)) {
      let adopted = false;
      if (o.lastOut !== undefined && o.range !== s.range) {
        const retry = ext + o.offset;
        if (retry >= 0 && retry >= lastOut - jump && Math.abs(retry - o.lastOut) <= jump) {
          s.offset = o.offset;
          s.range = o.range;
          out = retry;
          forward = retry - lastOut;
          adopted = true;
        }
      }
      if (!adopted) return this.jump(track, ext);
    }

    // D5: small backward step (or equal video DTS).
    let shiftMs = 0;
    if (track === "video") {
      if (out <= lastOut) {
        shiftMs = lastOut + 1 - out;
        out = lastOut + 1;
      }
    } else if (out < lastOut) {
      shiftMs = lastOut - out;
      out = lastOut;
    }
    if (forward > 0) s.step = forward;
    s.lastOut = out;
    return { kind: "ok", outMs: out, shiftMs };
  }

  /** D6: starts a new range for `track`; the other track (if it has a position) is advanced by the distance from where the frame would have been on the old clock (lastOut + step). */
  private jump(track: Track, ext: number): TimelineResult {
    const s = this.st[track];
    const o = this.st[other(track)];
    const prev = s.lastOut!;
    const start = Math.max(prev, o.lastOut ?? 0) + this.cfg.rangeGapMs;
    s.offset = start - ext;
    s.range = ++this.rangeCounter;
    s.lastOut = start;
    if (o.lastOut !== undefined) {
      // The jumping frame would have been one frame interval after `prev` on the old clock.
      const delta = start - (prev + Math.min(s.step, this.cfg.rangeGapMs));
      o.offset += delta;
      o.pendingShift += delta;
    }
    return { kind: "jump", outMs: start, shiftMs: 0 };
  }
}
