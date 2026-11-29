import { initUri, partUri, segmentUri } from "../hls/playlist.js";
import type { StoreChange, StoreSnapshot } from "../hls/store.js";

/** One metadata-stream message (design P3 §4.3). */
export type Message = { type: string } & Record<string, unknown>;

/** The connection directory relative to the media origin root (R5.4). */
export const baseOf = (connectionId: string): string => `live/${connectionId}/`;

/** Metadata protocol version (design P5 §4.3); changes only for incompatible changes. */
export const PROTOCOL_VERSION = 1;

export function helloMessage(nodeId: string, bootId: string, heartbeatIntervalMs: number): Message {
  return { type: "hello", protocolVersion: PROTOCOL_VERSION, nodeId, bootId, heartbeatIntervalMs };
}

export function snapshotEndMessage(): Message {
  return { type: "snapshot_end" };
}

export function closedMessage(connectionId: string, ver: number): Message {
  return { type: "closed", ver, connectionId };
}

/** The full state of one connection (`stream`). */
export function streamMessage(connectionId: string, snap: StoreSnapshot): Message {
  const v = snap.view;
  return {
    type: "stream",
    ver: snap.ver,
    connectionId,
    streamId: snap.streamId,
    base: baseOf(connectionId),
    targetDuration: v.targetDuration,
    partTarget: v.partTargetSec,
    mediaSequence: v.mediaSequence,
    discontinuitySequence: v.discontinuitySequence,
    inits: snap.inits.map((i) => ({ version: i.version, uri: initUri(i.version), codecs: i.info.codecs, width: i.info.width, height: i.info.height, channels: i.info.channels, sampleRate: i.info.sampleRate })),
    segments: v.segments.map((s) => ({
      msn: s.msn,
      initVersion: s.initVersion,
      discontinuity: s.discontinuity,
      programDateTime: s.programDateTime,
      complete: s.complete,
      durationSec: s.durationSec,
      ...(s.complete ? { bitrate: s.bitrate ?? 0, frameRate: s.frameRate ?? 0, uri: segmentUri(s.msn) } : {}),
      parts: s.parts.map((p) => ({ index: p.index, durationSec: p.durationSec, independent: p.independent, bytes: p.bytes, uri: partUri(s.msn, p.index) })),
    })),
    hint: v.hint === null ? null : { msn: v.hint.msn, index: v.hint.index, uri: partUri(v.hint.msn, v.hint.index) },
    ended: snap.ended,
  };
}

/** The incremental message of a store change; `ended` becomes `closed`. */
export function changeMessage(connectionId: string, ver: number, c: StoreChange): Message {
  switch (c.type) {
    case "init":
      return { type: "init", ver, connectionId, version: c.version, uri: initUri(c.version), codecs: c.info.codecs, width: c.info.width, height: c.info.height, channels: c.info.channels, sampleRate: c.info.sampleRate };
    case "segmentStart":
      return { type: "segment_start", ver, connectionId, msn: c.msn, initVersion: c.initVersion, discontinuity: c.discontinuity, programDateTime: c.programDateTime };
    case "part":
      return { type: "part", ver, connectionId, msn: c.msn, index: c.index, durationSec: c.durationSec, independent: c.independent, bytes: c.bytes, uri: partUri(c.msn, c.index) };
    case "hint":
      return { type: "hint", ver, connectionId, msn: c.msn, index: c.index, uri: partUri(c.msn, c.index) };
    case "segmentEnd":
      return {
        type: "segment_end",
        ver,
        connectionId,
        msn: c.msn,
        durationSec: c.durationSec,
        bitrate: c.bitrate,
        frameRate: c.frameRate,
        uri: segmentUri(c.msn),
        mediaSequence: c.mediaSequence,
        discontinuitySequence: c.discontinuitySequence,
      };
    case "ended":
      return closedMessage(connectionId, ver);
  }
}
