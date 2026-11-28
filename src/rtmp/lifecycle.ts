import type { CloseReason } from "./sink.js";

/** Public view of a registered connection (design §3.1). All times are epoch ms. */
export interface Snapshot {
  connectionId: string;
  streamId: string | null;
  /** admitting: hook pending; publishing: admitted, not ready; ready: sink reported ready. */
  state: "admitting" | "publishing" | "ready";
  stalled: boolean;
  /** When the connectionId was assigned. */
  startedAt: number;
  /** Date.now() at the last audio/video message; null before the first one. */
  lastMediaAt: number | null;
}

/** Lifecycle notifications of the RTMP layer (design §3.4). Callbacks must not throw; if they do, the error is logged. */
export interface LifecycleObserver {
  /** At most once per connection, never after close. */
  ready(s: Snapshot): void;
  stalled(s: Snapshot): void;
  recovered(s: Snapshot): void;
  /** Exactly once for every connection that received a connectionId; never for others. */
  closed(s: Snapshot, reason: CloseReason): void;
}

export const NOOP_OBSERVER: LifecycleObserver = {
  ready: () => undefined,
  stalled: () => undefined,
  recovered: () => undefined,
  closed: () => undefined,
};
