import { initUri, partUri, segmentUri } from "../hls/playlist.js";
import type { RenditionSnapshot, StoreChange, StoreSnapshot } from "../hls/store.js";

/** One metadata-stream message (design P3 §4.3). */
export type Message = { type: string } & Record<string, unknown>;

/** The connection directory relative to the media origin root (R5.4). */
export const baseOf = (connectionId: string): string => `live/${connectionId}/`;

/** A rendition's directory relative to the media origin root: the connection directory for "0", else `r<id>/` below it (P9 D12). */
export const renditionBaseOf = (connectionId: string, rendition: string): string => (rendition === "0" ? baseOf(connectionId) : `${baseOf(connectionId)}r${rendition}/`);

/** Metadata protocol version (design P5 §4.3); changes only for incompatible changes. 2 = renditions (P9 D14). */
export const PROTOCOL_VERSION = 2;

export function helloMessage(nodeId: string, bootId: string, heartbeatIntervalMs: number): Message {
  return { type: "hello", protocolVersion: PROTOCOL_VERSION, nodeId, bootId, heartbeatIntervalMs };
}

export function snapshotEndMessage(): Message {
  return { type: "snapshot_end" };
}

export function closedMessage(connectionId: string, ver: number): Message {
  return { type: "closed", ver, connectionId };
}

function renditionEntry(connectionId: string, r: RenditionSnapshot): Record<string, unknown> {
  const v = r.view;
  return {
    rendition: r.id,
    base: renditionBaseOf(connectionId, r.id),
    role: r.role,
    ...(r.track !== undefined ? { track: r.track } : {}),
    ...(r.targetBitrate !== undefined ? { targetBitrate: r.targetBitrate } : {}),
    ended: r.ended,
    ...(r.removed ? { removed: true } : {}),
    mediaSequence: v.mediaSequence,
    discontinuitySequence: v.discontinuitySequence,
    inits: r.inits.map((i) => ({ version: i.version, uri: initUri(i.version), codecs: i.info.codecs, width: i.info.width, height: i.info.height, channels: i.info.channels, sampleRate: i.info.sampleRate })),
    segments: v.segments.map((s) => ({
      msn: s.msn,
      initVersion: s.initVersion,
      discontinuity: s.discontinuity,
      programDateTime: s.programDateTime,
      complete: s.complete,
      durationSec: s.durationSec,
      ...(s.complete ? { bitrate: s.bitrate ?? 0, frameRate: s.frameRate ?? 0, uri: segmentUri(s.msn) } : {}),
      parts: s.parts.map((p) => ({ index: p.index, durationSec: p.durationSec, independent: p.independent, bytes: p.bytes, ...(p.gap ? { gap: true } : {}), uri: partUri(s.msn, p.index) })),
    })),
    hint: v.hint === null ? null : { msn: v.hint.msn, index: v.hint.index, uri: partUri(v.hint.msn, v.hint.index) },
  };
}

/** The full state of one connection (`stream`): the connection fields and every rendition that has output (P9 D14). */
export function streamMessage(connectionId: string, snap: StoreSnapshot): Message {
  const primary = snap.renditions[0]!.view; // the connection is visible only with its primary
  return {
    type: "stream",
    ver: snap.ver,
    connectionId,
    streamId: snap.streamId,
    base: baseOf(connectionId),
    targetDuration: primary.targetDuration,
    partTarget: primary.partTargetSec,
    ended: snap.ended,
    renditions: snap.renditions.map((r) => renditionEntry(connectionId, r)),
  };
}

/** The incremental message of a store change; `ended` becomes `closed`. */
export function changeMessage(connectionId: string, ver: number, c: StoreChange): Message {
  switch (c.type) {
    case "rendition_added":
      return {
        type: "rendition_added",
        ver,
        connectionId,
        rendition: c.rendition,
        base: renditionBaseOf(connectionId, c.rendition),
        role: c.role,
        ...(c.track !== undefined ? { track: c.track } : {}),
        ...(c.targetBitrate !== undefined ? { targetBitrate: c.targetBitrate } : {}),
        discontinuitySequence: c.discontinuitySequence,
      };
    case "rendition_removed":
      return { type: "rendition_removed", ver, connectionId, rendition: c.rendition };
    case "init":
      return { type: "init", ver, connectionId, rendition: c.rendition, version: c.version, uri: initUri(c.version), codecs: c.info.codecs, width: c.info.width, height: c.info.height, channels: c.info.channels, sampleRate: c.info.sampleRate };
    case "segmentStart":
      return { type: "segment_start", ver, connectionId, rendition: c.rendition, msn: c.msn, initVersion: c.initVersion, discontinuity: c.discontinuity, programDateTime: c.programDateTime };
    case "part":
      return { type: "part", ver, connectionId, rendition: c.rendition, msn: c.msn, index: c.index, durationSec: c.durationSec, independent: c.independent, bytes: c.bytes, ...(c.gap ? { gap: true } : {}), uri: partUri(c.msn, c.index) };
    case "hint":
      return { type: "hint", ver, connectionId, rendition: c.rendition, msn: c.msn, index: c.index, uri: partUri(c.msn, c.index) };
    case "segmentEnd":
      return {
        type: "segment_end",
        ver,
        connectionId,
        rendition: c.rendition,
        msn: c.msn,
        durationSec: c.durationSec,
        bitrate: c.bitrate,
        frameRate: c.frameRate,
        ...(c.gap ? { gap: true } : {}),
        uri: segmentUri(c.msn),
        mediaSequence: c.mediaSequence,
        discontinuitySequence: c.discontinuitySequence,
      };
    case "ended":
      return closedMessage(connectionId, ver);
  }
}
