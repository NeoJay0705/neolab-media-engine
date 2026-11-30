// D22 latency tracker of the transcoding load test (P9 V13).
//
// Fed with the metadata stream's messages (protocol v2) and a local receive timestamp (ms, one monotonic clock). For every
// part of a non-source rendition whose start time equals the start time of a part of the source rendition "0" of the same
// connection (same msn; start offset inside the segment equal within TOLERANCE_MS: every segment's part 0 and any other
// coincident start) it records
//   latency = receive time of the transcoded rendition's `part` message - receive time of the source part's `part` message.
// The `part` message is sent when the part is complete and fetchable (the `hint` for it is replaced by it). Gap parts are
// not paired. Messages of one batch share the batch's receive time, so the resolution is the subscriber's batch wait T.
export const TOLERANCE_MS = 2;
const KEEP_SEGMENTS = 12;

export class LatencyTracker {
  /**
   * @param {{ onLatency?: (s: {connectionId:string, rendition:string, label:string, msn:number, index:number, latencyMs:number, at:number}) => void,
   *           onSegmentEnd?: (s: {connectionId:string, rendition:string, label:string, frameRate:number, durationSec:number, bitrate:number, gap:boolean, at:number}) => void,
   *           onPart?: (s: {connectionId:string, rendition:string, label:string, durationSec:number, gap:boolean, at:number}) => void }} [hooks]
   */
  constructor(hooks = {}) {
    this.hooks = hooks;
    /** @type {Map<string, {streamId:string|null, renditions: Map<string, {role:string, height:number|null, segments: Map<number, {parts: Array<{index:number, offMs:number, durationSec:number, gap:boolean, at:number, matched:boolean}>}>}>}>} */
    this.conns = new Map();
  }

  static label(r) {
    return r.role === "source" ? "source" : `${r.role}-${r.height ?? "?"}p`;
  }

  conn(id) {
    let c = this.conns.get(id);
    if (c === undefined) {
      c = { streamId: null, renditions: new Map() };
      this.conns.set(id, c);
    }
    return c;
  }

  rend(connectionId, id, role = "?") {
    const c = this.conn(connectionId);
    let r = c.renditions.get(id);
    if (r === undefined) {
      r = { role: id === "0" ? "source" : role, height: null, segments: new Map() };
      c.renditions.set(id, r);
    }
    return r;
  }

  /** @param {any} m one message of a batch; @param {number} at receive time (ms) */
  handle(m, at) {
    switch (m.type) {
      case "stream": {
        const c = this.conn(m.connectionId);
        c.streamId = m.streamId;
        for (const r of m.renditions ?? []) {
          const rr = this.rend(m.connectionId, r.rendition, r.role);
          rr.role = r.role;
          const last = r.inits?.at(-1);
          if (last) rr.height = last.height;
          for (const s of r.segments ?? []) {
            const seg = this.segment(rr, s.msn);
            if (seg.parts.length === 0) {
              let off = 0;
              for (const p of s.parts ?? []) {
                seg.parts.push({ index: p.index, offMs: off, durationSec: p.durationSec, gap: p.gap === true, at: NaN, matched: true });
                off += p.durationSec * 1000;
              }
            }
          }
        }
        break;
      }
      case "rendition_added":
        this.rend(m.connectionId, m.rendition, m.role);
        break;
      case "init": {
        const r = this.rend(m.connectionId, m.rendition);
        r.height = m.height;
        break;
      }
      case "segment_start":
        this.segment(this.rend(m.connectionId, m.rendition), m.msn);
        break;
      case "part":
        this.onPart(m, at);
        break;
      case "segment_end": {
        const r = this.rend(m.connectionId, m.rendition);
        this.hooks.onSegmentEnd?.({ connectionId: m.connectionId, rendition: m.rendition, label: LatencyTracker.label(r), frameRate: m.frameRate, durationSec: m.durationSec, bitrate: m.bitrate, gap: m.gap === true, at });
        break;
      }
      case "closed":
        this.conns.delete(m.connectionId);
        break;
    }
  }

  segment(r, msn) {
    let s = r.segments.get(msn);
    if (s === undefined) {
      s = { parts: [] };
      r.segments.set(msn, s);
      for (const old of [...r.segments.keys()]) if (old < msn - KEEP_SEGMENTS) r.segments.delete(old);
    }
    return s;
  }

  onPart(m, at) {
    const r = this.rend(m.connectionId, m.rendition);
    const seg = this.segment(r, m.msn);
    if (seg.parts.some((p) => p.index === m.index)) return;
    const last = seg.parts.at(-1);
    const offMs = last === undefined ? 0 : last.offMs + last.durationSec * 1000;
    const part = { index: m.index, offMs, durationSec: m.durationSec, gap: m.gap === true, at, matched: m.gap === true };
    seg.parts.push(part);
    const label = LatencyTracker.label(r);
    this.hooks.onPart?.({ connectionId: m.connectionId, rendition: m.rendition, label, durationSec: m.durationSec, gap: part.gap, at });
    if (part.gap) return;
    const c = this.conn(m.connectionId);
    if (m.rendition === "0") {
      for (const [id, other] of c.renditions) {
        if (id === "0") continue;
        const oseg = other.segments.get(m.msn);
        const q = oseg?.parts.find((x) => !x.matched && Math.abs(x.offMs - offMs) <= TOLERANCE_MS);
        if (q !== undefined) {
          q.matched = true;
          this.hooks.onLatency?.({ connectionId: m.connectionId, rendition: id, label: LatencyTracker.label(other), msn: m.msn, index: q.index, latencyMs: q.at - at, at });
        }
      }
    } else {
      const prim = c.renditions.get("0")?.segments.get(m.msn)?.parts.find((x) => !x.gap && Math.abs(x.offMs - offMs) <= TOLERANCE_MS && Number.isFinite(x.at));
      if (prim !== undefined) {
        part.matched = true;
        this.hooks.onLatency?.({ connectionId: m.connectionId, rendition: m.rendition, label, msn: m.msn, index: m.index, latencyMs: at - prim.at, at });
      }
    }
  }
}
