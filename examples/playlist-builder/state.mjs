// Example for tests and demos (Apache-2.0): reduces the engine's metadata-stream messages (design P3 §4.3) to one
// playlist state per connection and renders the LL-HLS media playlist from it. `render` follows the engine's playlist
// rules (src/hls/playlist.ts, renderPlaylist) exactly; with an empty prefix the output is byte-identical to the engine's.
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

function fromStream(m) {
  return {
    connectionId: m.connectionId,
    streamId: m.streamId,
    base: m.base,
    lastVer: m.ver,
    targetDuration: m.targetDuration,
    partTarget: m.partTarget,
    mediaSequence: m.mediaSequence,
    discontinuitySequence: m.discontinuitySequence,
    inits: m.inits.map((i) => ({ ...i })),
    segments: m.segments.map((s) => ({ ...s, parts: s.parts.map((p) => ({ ...p })) })),
    hint: m.hint === null ? null : { ...m.hint },
    ended: m.ended,
  };
}

const mapSegment = (conn, msn, fn) => {
  const i = conn.segments.findIndex((s) => s.msn === msn);
  if (i < 0) throw new Error(`connection ${conn.connectionId}: segment ${msn} is not in the window`);
  const segments = conn.segments.slice();
  segments[i] = fn(conn.segments[i]);
  return segments;
};

/** Applies one incremental message (ver = lastVer + 1) to a connection. */
function applyIncremental(conn, m) {
  switch (m.type) {
    case "init":
      return {
        ...conn,
        inits: [...conn.inits.filter((i) => i.version !== m.version), { version: m.version, uri: m.uri, codecs: m.codecs, width: m.width, height: m.height, channels: m.channels, sampleRate: m.sampleRate }].sort(
          (a, b) => a.version - b.version,
        ),
      };
    case "segment_start": {
      const seg = { msn: m.msn, initVersion: m.initVersion, discontinuity: m.discontinuity, programDateTime: m.programDateTime, complete: false, durationSec: 0, parts: [] };
      return { ...conn, mediaSequence: conn.segments.length === 0 ? m.msn : conn.mediaSequence, segments: [...conn.segments, seg] };
    }
    case "part": {
      const segments = mapSegment(conn, m.msn, (s) => ({
        ...s,
        parts: [...s.parts, { index: m.index, durationSec: m.durationSec, independent: m.independent, bytes: m.bytes, uri: m.uri }],
      }));
      const hint = conn.hint && conn.hint.msn === m.msn && conn.hint.index === m.index ? null : conn.hint;
      return { ...conn, segments, hint };
    }
    case "hint":
      return { ...conn, hint: { msn: m.msn, index: m.index, uri: m.uri } };
    case "segment_end": {
      const done = mapSegment(conn, m.msn, (s) => ({ ...s, complete: true, durationSec: m.durationSec, bitrate: m.bitrate, frameRate: m.frameRate, uri: m.uri }));
      return {
        ...conn,
        segments: done.filter((s) => s.msn >= m.mediaSequence), // eviction
        mediaSequence: m.mediaSequence,
        discontinuitySequence: m.discontinuitySequence,
      };
    }
    default:
      throw new Error(`unknown message type ${m.type}`);
  }
}

const KNOWN_TYPES = new Set(["hello", "snapshot_end", "stream", "init", "segment_start", "part", "hint", "segment_end", "closed"]);

/**
 * Reducer: returns the next state. Consumer rule (design §4.3): `stream` replaces the connection and sets lastVer;
 * another message with ver <= lastVer is already contained and ignored; ver = lastVer + 1 is applied; a larger ver
 * throws VerGapError. `closed` is the exception to the gap rule: it only marks the connection ended (ENDLIST, no
 * hint), since after coalescing the engine may send it for a connection whose state was already removed, i.e. without
 * a newer `stream` before it.
 */
export function apply(state, m) {
  // Compatibility rule (design P5 §4.3): `heartbeat` and any type this reducer does not know are ignored, before
  // anything looks at a connection.
  if (!KNOWN_TYPES.has(m.type)) return state;
  switch (m.type) {
    case "hello":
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
  if (m.type === "closed") return withConn(state, { ...conn, ended: true, hint: null, lastVer: m.ver });
  if (m.ver > conn.lastVer + 1) throw new VerGapError(m.connectionId, conn.lastVer, m.ver, m.type);
  return withConn(state, { ...applyIncremental(conn, m), lastVer: m.ver });
}

const num = (n) => n.toFixed(5);
const segmentDuration = (s) => (s.complete ? s.durationSec : s.parts.reduce((n, p) => n + p.durationSec, 0));

/** The media playlist of one connection's state (`state.connections.get(cid)`); every URI is prefixed with `uriPrefix`. */
export function render(conn, uriPrefix = "") {
  const initUri = (version) => {
    const i = conn.inits.find((x) => x.version === version);
    if (!i) throw new Error(`connection ${conn.connectionId}: init version ${version} is unknown`);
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
        out.push(`#EXT-X-PART:DURATION=${num(p.durationSec)},URI="${uriPrefix}${p.uri}"${p.independent ? ",INDEPENDENT=YES" : ""}`);
      }
    }
    if (s.complete) {
      out.push(`#EXTINF:${num(s.durationSec)},`);
      out.push(uriPrefix + s.uri);
    }
  });

  if (conn.ended) out.push("#EXT-X-ENDLIST");
  else if (conn.hint) out.push(`#EXT-X-PRELOAD-HINT:TYPE=PART,URI="${uriPrefix}${conn.hint.uri}"`);
  return out.join("\n") + "\n";
}
