import type { IngestTranscode } from "../transcode/types.js";

export type CloseReason =
  | "unpublished"
  | "disconnected"
  | "timeout"
  | "rejected"
  | "protocol_error"
  | "terminated"
  | "max_duration"
  | "shutdown"
  | "limit_exceeded";

export interface IngestInfo {
  connectionId: string;
  streamId: string;
  app: string;
  /** P9: the hook ladder and the capacity lease (T1). Absent when the node wires no transcoding capacity (the ladder was empty then). */
  transcode?: IngestTranscode;
  /** P10: the hook asked for recording (R4.9); present only when true. The sink factory then calls `recorder.track`. */
  record?: boolean;
}

export interface SinkControl {
  /** The stream is ready: stops the startup timeout. */
  ready(): void;
  /** Closes the connection with reason `protocol_error`. */
  fail(detail: string): void;
  /** Closes the connection with reason `limit_exceeded` and `detail` (P9 D20: `transcode_capacity` at T2). */
  limitExceeded(detail: string): void;
}

export interface MediaSink {
  onAudio(ts: number, payload: Buffer): void;
  onVideo(ts: number, payload: Buffer): void;
  /** Called exactly once when the connection closes (after admission). */
  close(reason: CloseReason): void;
}

export type SinkFactory = (info: IngestInfo, ctl: SinkControl) => MediaSink;
