import type { HlsStore, RenditionState } from "./store.js";

/*
 * Held-request registry (design §6.3). Spec: draft-pantos-hls-rfc8216bis-22 §6.2.5.2 (Blocking Playlist Reload) and
 * §6.2.6 (Preload Hints). Requests are held per rendition (P9 D12). A removed rendition is ended: its playlist requests
 * are answered with the ENDLIST playlist, its part requests are "gone" (R5.3). A part that became a gap part has no
 * media: "gone" (P9 D13).
 */

export type Verdict = "wait" | "ready" | "gone";
export type Check = (state: RenditionState | undefined) => Verdict;
export type Outcome = "ready" | "gone" | "timeout";

/**
 * Blocking playlist reload (§6.2.5.2). _HLS_msn alone: the playlist must contain a Media Segment with a Media Sequence
 * Number of M or later (complete here, since a Media Segment has an EXTINF only when complete). With _HLS_part N: the
 * playlist must contain the Partial Segment (M, N) or a later one in (msn, index) order. A request for a Part Index
 * beyond the final part of segment M is therefore "Part 0 of the following Parent Segment" ("the Server MUST treat
 * the request as one for Part Index 0 of the following Parent Segment"). With EXT-X-ENDLIST the directives are ignored.
 */
export function playlistCheck(msn: number, part: number | undefined): Check {
  return (s) => {
    if (!s) return "gone";
    if (s.ended) return "ready";
    if (part === undefined) return s.lastCompleteMsn >= msn ? "ready" : "wait";
    const lp = s.lastPart;
    return lp !== null && (lp.msn > msn || (lp.msn === msn && lp.index >= part)) ? "ready" : "wait";
  };
}

/** A request for a part that is the current preload hint waits until produced; any other missing part (and a gap part) is "gone". */
export function partCheck(msn: number, index: number): Check {
  return (s) => {
    if (!s) return "gone";
    if (s.getPart(msn, index)) return "ready";
    const h = s.hint;
    return !s.ended && h !== null && h.msn === msn && h.index === index ? "wait" : "gone";
  };
}

interface Waiter {
  connectionId: string;
  rendition: string;
  check: Check;
  settle: (o: Outcome) => void;
  timer: NodeJS.Timeout;
}

export interface Held {
  cancel(): void;
}

export class Waiters {
  private readonly held = new Set<Waiter>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly store: HlsStore,
    private readonly holdTimeoutMs: number,
  ) {
    this.unsubscribe = store.subscribe((id) => this.evaluate(id));
  }

  get size(): number {
    return this.held.size;
  }

  /** Holds a request until `check` stops saying "wait", the hold timeout fires or `cancel()` is called. */
  hold(connectionId: string, rendition: string, check: Check, settle: (o: Outcome) => void): Held {
    const w: Waiter = {
      connectionId,
      rendition,
      check,
      settle,
      timer: setTimeout(() => this.finish(w, "timeout"), this.holdTimeoutMs),
    };
    this.held.add(w);
    return {
      cancel: () => {
        if (!this.held.delete(w)) return;
        clearTimeout(w.timer);
      },
    };
  }

  /** Releases everything (shutdown). */
  close(): void {
    this.unsubscribe();
    for (const w of [...this.held]) this.finish(w, "gone");
  }

  private evaluate(connectionId: string): void {
    for (const w of [...this.held]) {
      if (w.connectionId !== connectionId) continue;
      const v = w.check(this.store.getRendition(connectionId, w.rendition));
      if (v !== "wait") this.finish(w, v);
    }
  }

  private finish(w: Waiter, o: Outcome): void {
    if (!this.held.delete(w)) return;
    clearTimeout(w.timer);
    w.settle(o);
  }
}
