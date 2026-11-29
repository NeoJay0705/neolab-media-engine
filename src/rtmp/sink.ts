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
}

export interface SinkControl {
  /** The stream is ready: stops the startup timeout. */
  ready(): void;
  /** Closes the connection with reason `protocol_error`. */
  fail(detail: string): void;
}

export interface MediaSink {
  onAudio(ts: number, payload: Buffer): void;
  onVideo(ts: number, payload: Buffer): void;
  /** Called exactly once when the connection closes (after admission). */
  close(reason: CloseReason): void;
}

export type SinkFactory = (info: IngestInfo, ctl: SinkControl) => MediaSink;
