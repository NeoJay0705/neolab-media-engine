import { segmentHasGap, type MasterEntry, type PlaylistView, type SegmentRec } from "./store.js";

/*
 * Media playlist rendering. Spec: Apple HLS draft-pantos-hls-rfc8216bis-22 ("HLS spec"), checked 2026-05.
 *
 * EXT-X-VERSION 6 (§8): EXT-X-MAP in a playlist without EXT-X-I-FRAMES-ONLY requires >= 6; floating-point EXTINF needs
 *   >= 3. §8 names no higher version for EXT-X-PART / PART-INF / SERVER-CONTROL / PRELOAD-HINT, and §6.2.1 says the
 *   version SHOULD NOT exceed what the tags need, so 6.
 * EXT-X-INDEPENDENT-SEGMENTS: every segment is decodable on its own (the cutter only cuts at keyframes).
 * EXT-X-PART-INF is required with parts (§4.4.3.7); PART-HOLD-BACK is required then, MUST be >= 2 x and SHOULD be
 *   >= 3 x PART-TARGET (§4.4.3.8): 3 x is used.
 * EXTINF rounded to an integer MUST be <= TARGETDURATION (§4.4.3.1, §6.2.1); the pipeline guarantees it by closing the
 *   connection when a segment would exceed maxSegmentDurationSec.
 * DISCONTINUITY / MAP / PROGRAM-DATE-TIME of a parent segment MUST precede its first EXT-X-PART (§4.4.4.9).
 * EXT-X-PART tags SHOULD be removed once more than 3 Target Durations from the end of the playlist (§6.2.2): a
 *   segment lists its parts while the media after it, up to the end of the playlist, is at most 3 x TARGETDURATION.
 * A playlist with EXT-X-ENDLIST MUST NOT contain EXT-X-PRELOAD-HINT (§4.4.5.3).
 * Gaps (P9 D13, §6.2.1): a part without media is `GAP=YES`; a segment with any such part is a gap segment and has
 *   `#EXT-X-GAP` immediately before its EXTINF.
 */

export const EXT_X_VERSION = 6;

const num = (n: number): string => n.toFixed(5);

export function initUri(version: number): string {
  return `init-${version}.mp4`;
}
export function segmentUri(msn: number): string {
  return `seg-${msn}.m4s`;
}
export function partUri(msn: number, index: number): string {
  return `part-${msn}.${index}.m4s`;
}

const segmentDuration = (s: SegmentRec): number => (s.complete ? s.durationSec : s.parts.reduce((n, p) => n + p.durationSec, 0));

export function renderPlaylist(v: PlaylistView): string {
  const out: string[] = [
    "#EXTM3U",
    `#EXT-X-VERSION:${EXT_X_VERSION}`,
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-TARGETDURATION:${v.targetDuration}`,
    `#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=${num(3 * v.partTargetSec)}`,
    `#EXT-X-PART-INF:PART-TARGET=${num(v.partTargetSec)}`,
    `#EXT-X-MEDIA-SEQUENCE:${v.mediaSequence}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${v.discontinuitySequence}`,
  ];

  // Parts are listed for a segment while the playlist after it is at most 3 x TARGETDURATION long.
  const listParts = new Array<boolean>(v.segments.length).fill(false);
  let following = 0;
  for (let i = v.segments.length - 1; i >= 0; i--) {
    listParts[i] = following <= 3 * v.targetDuration;
    following += segmentDuration(v.segments[i]!);
  }

  v.segments.forEach((s, i) => {
    const prev = v.segments[i - 1];
    if (s.discontinuity) out.push("#EXT-X-DISCONTINUITY");
    if (!prev || s.discontinuity || prev.initVersion !== s.initVersion) out.push(`#EXT-X-MAP:URI="${initUri(s.initVersion)}"`);
    if (!prev || s.discontinuity) out.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(s.programDateTime).toISOString()}`);
    if (listParts[i]) {
      for (const p of s.parts) {
        out.push(`#EXT-X-PART:DURATION=${num(p.durationSec)},URI="${partUri(s.msn, p.index)}"${p.independent ? ",INDEPENDENT=YES" : ""}${p.gap ? ",GAP=YES" : ""}`);
      }
    }
    if (s.complete) {
      if (segmentHasGap(s)) out.push("#EXT-X-GAP");
      out.push(`#EXTINF:${num(s.durationSec)},`);
      out.push(segmentUri(s.msn));
    }
  });

  if (v.ended) out.push("#EXT-X-ENDLIST");
  else if (v.hint) out.push(`#EXT-X-PRELOAD-HINT:TYPE=PART,URI="${partUri(v.hint.msn, v.hint.index)}"`);
  return out.join("\n") + "\n";
}

/**
 * The multivariant playlist of a connection (P9 D12): one variant per entry, URIs `uriPrefix` + the rendition's
 * directory + `llhls.m3u8` (relative to the master playlist when the prefix is empty).
 */
export function renderMaster(entries: readonly MasterEntry[], uriPrefix = ""): string {
  const out: string[] = ["#EXTM3U", `#EXT-X-VERSION:${EXT_X_VERSION}`, "#EXT-X-INDEPENDENT-SEGMENTS"];
  for (const e of entries) {
    out.push(`#EXT-X-STREAM-INF:BANDWIDTH=${e.bandwidth},CODECS="${e.codecs}",RESOLUTION=${e.width}x${e.height}${e.frameRate > 0 ? `,FRAME-RATE=${e.frameRate.toFixed(3)}` : ""}`);
    out.push(`${uriPrefix}${e.dir}llhls.m3u8`);
  }
  return out.join("\n") + "\n";
}
