// Example for tests and demos (Apache-2.0): reduces the engine's metadata-stream messages (protocol v2, design P3 §4.3 and
// P9 D14) to one state per connection (a set of renditions, each with its playlist state) and renders the LL-HLS media
// playlist of each rendition and the connection's master playlist from it. `render` and `renderMaster` follow the engine's
// rules (src/hls/playlist.ts: renderPlaylist, renderMaster) exactly; with an empty prefix the output is byte-identical to the engine's.
// Plain ESM, no dependencies. `apply` is pure: it never mutates its arguments.

/** The empty reducer state: no hello, no snapshot_end, no connections. */
export function createState() {
  return { hello: null, snapshotEnd: false, connections: new Map() };
}

/** Thrown when a message of a connection skips versions (ver > lastVer + 1); the consumer should re-subscribe. */
export class VerGapError extends Error {
  constructor(connectionId, lastVer, ver, type) {
    super(`ver gap on connection ${connectionId}: ${type} has ver ${ver}, expected ${lastVer + 1}`);
    this.name = "VerGapError";
    this.connectionId = connectionId;
    this.lastVer = lastVer;
    this.ver = ver;
  }
}

const withConn = (state, conn) => ({ ...state, connections: new Map(state.connections).set(conn.connectionId, conn) });

// Protocol v2 (P9 D14): a connection has renditions, each with the P8 playlist state. `targetDuration` / `partTarget`
// are connection fields, copied into every rendition so that `render(rendition)` is self-contained. The primary
// rendition "0" has no `rendition_added`: it comes with the `stream` message that introduces the connection.
const byId = (a, b) => Number(a) - Number(b);

function fromRendition(conn, r) {
  return {
    connectionId: conn.connectionId,
    rendition: r.rendition,
    base: r.base,
    role: r.role,
    ...(r.track !== undefined ? { track: r.track } : {}),
    ...(r.targetBitrate !== undefined ? { targetBitrate: r.targetBitrate } : {}),
    targetDuration: conn.targetDuration,
    partTarget: conn.partTarget,
    ended: r.ended,
    removed: r.removed === true,
    mediaSequence: r.mediaSequence,
    discontinuitySequence: r.discontinuitySequence,
    inits: r.inits.map((i) => ({ ...i })),
    segments: r.segments.map((s) => ({ ...s, parts: s.parts.map((p) => ({ ...p })) })),
    hint: r.hint === null ? null : { ...r.hint },
  };
}

function fromStream(m) {
  const conn = { connectionId: m.connectionId, streamId: m.streamId, base: m.base, lastVer: m.ver, targetDuration: m.targetDuration, partTarget: m.partTarget, ended: m.ended, renditions: new Map() };
  for (const r of m.renditions) conn.renditions.set(r.rendition, fromRendition(conn, r));
  return conn;
}

const mapSegment = (r, msn, fn) => {
  const i = r.segments.findIndex((s) => s.msn === msn);
  if (i < 0) throw new Error(`connection ${r.connectionId} rendition ${r.rendition}: segment ${msn} is not in the window`);
  const segments = r.segments.slice();
  segments[i] = fn(r.segments[i]);
  return segments;
};

/** Applies one message of a rendition to it (the rendition exists). */
function applyRendition(r, m) {
  switch (m.type) {
    case "init":
      return {
        ...r,
        inits: [...r.inits.filter((i) => i.version !== m.version), { version: m.version, uri: m.uri, codecs: m.codecs, width: m.width, height: m.height, channels: m.channels, sampleRate: m.sampleRate }].sort(
          (a, b) => a.version - b.version,
        ),
      };
    case "segment_start": {
      const seg = { msn: m.msn, initVersion: m.initVersion, discontinuity: m.discontinuity, programDateTime: m.programDateTime, complete: false, durationSec: 0, parts: [] };
      return { ...r, mediaSequence: r.segments.length === 0 ? m.msn : r.mediaSequence, segments: [...r.segments, seg] };
    }
    case "part": {
      const segments = mapSegment(r, m.msn, (s) => ({
        ...s,
        parts: [...s.parts, { index: m.index, durationSec: m.durationSec, independent: m.independent, bytes: m.bytes, ...(m.gap === true ? { gap: true } : {}), uri: m.uri }],
      }));
      const hint = r.hint && r.hint.msn === m.msn && r.hint.index === m.index ? null : r.hint;
      return { ...r, segments, hint };
    }
    case "hint":
      return { ...r, hint: { msn: m.msn, index: m.index, uri: m.uri } };
    case "segment_end": {
      const done = mapSegment(r, m.msn, (s) => ({ ...s, complete: true, durationSec: m.durationSec, bitrate: m.bitrate, frameRate: m.frameRate, uri: m.uri }));
      return {
        ...r,
        segments: done.filter((s) => s.msn >= m.mediaSequence), // eviction
        mediaSequence: m.mediaSequence,
        discontinuitySequence: m.discontinuitySequence,
      };
    }
    case "rendition_removed":
      return { ...r, ended: true, removed: true, hint: null };
    default:
      throw new Error(`unknown message type ${m.type}`);
  }
}

/** Applies one incremental message (ver = lastVer + 1) to a connection. */
function applyIncremental(conn, m) {
  if (m.type === "rendition_added") {
    if (conn.renditions.has(m.rendition)) throw new Error(`connection ${conn.connectionId}: rendition ${m.rendition} added twice`);
    const r = fromRendition(conn, { rendition: m.rendition, base: m.base, role: m.role, track: m.track, targetBitrate: m.targetBitrate, ended: false, mediaSequence: 0, discontinuitySequence: m.discontinuitySequence, inits: [], segments: [], hint: null });
    return { ...conn, renditions: new Map(conn.renditions).set(m.rendition, r) };
  }
  const r = conn.renditions.get(m.rendition);
  if (!r) throw new Error(`${m.type} for unknown rendition ${m.rendition} of connection ${conn.connectionId}`);
  return { ...conn, renditions: new Map(conn.renditions).set(m.rendition, applyRendition(r, m)) };
}

const KNOWN_TYPES = new Set(["hello", "snapshot_end", "stream", "rendition_added", "rendition_removed", "init", "segment_start", "part", "hint", "segment_end", "closed"]);

/**
 * Reducer: returns the next state. Consumer rule (design §4.3): `stream` replaces the connection and sets lastVer;
 * another message with ver <= lastVer is already contained and ignored; ver = lastVer + 1 is applied; a larger ver
 * throws VerGapError. `closed` is the exception to the gap rule: it only marks the connection (and every rendition)
 * ended (ENDLIST, no hint), since after coalescing the engine may send it for a connection whose state was already
 * removed, i.e. without a newer `stream` before it. Rendition messages (`init`, `segment_start`, `part`, `hint`,
 * `segment_end`) name their rendition in `rendition`.
 */
export function apply(state, m) {
  // Compatibility rule (design P5 §4.3): `heartbeat` and any type this reducer does not know are ignored, before
  // anything looks at a connection.
  if (!KNOWN_TYPES.has(m.type)) return state;
  switch (m.type) {
    case "hello":
      if (m.protocolVersion !== 2) throw new Error(`unsupported metadata protocol version ${m.protocolVersion}`);
      return { ...state, hello: { protocolVersion: m.protocolVersion, nodeId: m.nodeId, bootId: m.bootId, heartbeatIntervalMs: m.heartbeatIntervalMs } };
    case "snapshot_end":
      return { ...state, snapshotEnd: true };
    case "stream":
      return withConn(state, fromStream(m));
    default:
      break;
  }
  const conn = state.connections.get(m.connectionId);
  if (!conn) throw new Error(`${m.type} for unknown connection ${m.connectionId}`);
  if (m.ver <= conn.lastVer) return state;
  if (m.type === "closed") {
    const renditions = new Map();
    for (const [id, r] of conn.renditions) renditions.set(id, { ...r, ended: true, hint: null });
    return withConn(state, { ...conn, ended: true, renditions, lastVer: m.ver });
  }
  if (m.ver > conn.lastVer + 1) throw new VerGapError(m.connectionId, conn.lastVer, m.ver, m.type);
  return withConn(state, { ...applyIncremental(conn, m), lastVer: m.ver });
}

const num = (n) => n.toFixed(5);
const segmentDuration = (s) => (s.complete ? s.durationSec : s.parts.reduce((n, p) => n + p.durationSec, 0));

/**
 * The media playlist of one rendition (`state.connections.get(cid).renditions.get(id)`); every URI is prefixed with
 * `uriPrefix` (URIs in the messages are relative to the rendition's `base`).
 */
export function render(conn, uriPrefix = "") {
  const initUri = (version) => {
    const i = conn.inits.find((x) => x.version === version);
    if (!i) throw new Error(`connection ${conn.connectionId} rendition ${conn.rendition}: init version ${version} is unknown`);
    return uriPrefix + i.uri;
  };
  const out = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-TARGETDURATION:${conn.targetDuration}`,
    `#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=${num(3 * conn.partTarget)}`,
    `#EXT-X-PART-INF:PART-TARGET=${num(conn.partTarget)}`,
    `#EXT-X-MEDIA-SEQUENCE:${conn.mediaSequence}`,
    `#EXT-X-DISCONTINUITY-SEQUENCE:${conn.discontinuitySequence}`,
  ];

  // Parts are listed for a segment while the playlist after it is at most 3 x TARGETDURATION long.
  const listParts = new Array(conn.segments.length).fill(false);
  let following = 0;
  for (let i = conn.segments.length - 1; i >= 0; i--) {
    listParts[i] = following <= 3 * conn.targetDuration;
    following += segmentDuration(conn.segments[i]);
  }

  conn.segments.forEach((s, i) => {
    const prev = conn.segments[i - 1];
    if (s.discontinuity) out.push("#EXT-X-DISCONTINUITY");
    if (!prev || s.discontinuity || prev.initVersion !== s.initVersion) out.push(`#EXT-X-MAP:URI="${initUri(s.initVersion)}"`);
    if (!prev || s.discontinuity) out.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(s.programDateTime).toISOString()}`);
    if (listParts[i]) {
      for (const p of s.parts) {
        out.push(`#EXT-X-PART:DURATION=${num(p.durationSec)},URI="${uriPrefix}${p.uri}"${p.independent ? ",INDEPENDENT=YES" : ""}${p.gap ? ",GAP=YES" : ""}`);
      }
    }
    if (s.complete) {
      if (s.parts.some((p) => p.gap)) out.push("#EXT-X-GAP"); // a segment with any gap part
      out.push(`#EXTINF:${num(s.durationSec)},`);
      out.push(uriPrefix + s.uri);
    }
  });

  if (conn.ended) out.push("#EXT-X-ENDLIST");
  else if (conn.hint) out.push(`#EXT-X-PRELOAD-HINT:TYPE=PART,URI="${uriPrefix}${conn.hint.uri}"`);
  return out.join("\n") + "\n";
}

/**
 * The master (multivariant) playlist of a connection (P9 D12): the non-removed renditions that have output, in id order,
 * as the engine's `master.m3u8`. URIs are `uriPrefix` + the rendition directory relative to the connection + `llhls.m3u8`
 * (empty prefix: relative to the master playlist, byte-identical to the engine's). Returns null when no variant can be listed.
 *
 * BANDWIDTH = the highest bitrate of the complete segments, else `targetBitrate`, else the bitrate of the non-gap parts
 * (bytes * 8 / duration); CODECS and RESOLUTION from the init of the last segment; FRAME-RATE = the highest non-zero
 * frame rate of the complete segments.
 */
export function renderMaster(conn, uriPrefix = "") {
  const out = ["#EXTM3U", "#EXT-X-VERSION:6", "#EXT-X-INDEPENDENT-SEGMENTS"];
  let variants = 0;
  for (const id of [...conn.renditions.keys()].sort(byId)) {
    const r = conn.renditions.get(id);
    if (r.removed || r.segments.length === 0) continue;
    let bandwidth = 0;
    let frameRate = 0;
    for (const s of r.segments) {
      if (!s.complete) continue;
      bandwidth = Math.max(bandwidth, s.bitrate ?? 0);
      frameRate = Math.max(frameRate, s.frameRate ?? 0);
    }
    if (bandwidth === 0 && r.targetBitrate !== undefined) bandwidth = r.targetBitrate;
    if (bandwidth === 0) {
      let bytes = 0;
      let sec = 0;
      for (const s of r.segments) {
        for (const p of s.parts) {
          if (p.gap) continue;
          bytes += p.bytes;
          sec += p.durationSec;
        }
      }
      if (sec > 0) bandwidth = Math.round((bytes * 8) / sec);
    }
    const init = r.inits.find((i) => i.version === r.segments[r.segments.length - 1].initVersion);
    if (bandwidth <= 0 || !init) continue;
    out.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},CODECS="${init.codecs}",RESOLUTION=${init.width}x${init.height}${frameRate > 0 ? `,FRAME-RATE=${frameRate.toFixed(3)}` : ""}`);
    out.push(`${uriPrefix}${id === "0" ? "" : `r${id}/`}llhls.m3u8`);
    variants++;
  }
  return variants === 0 ? null : out.join("\n") + "\n";
}
