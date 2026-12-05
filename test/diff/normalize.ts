import { createHash } from "node:crypto";
import type { Collector, Msg } from "./collect.js";
import type { Ev } from "./engine.js";
import { normalizeRecording, type RecordingNormalized, type RecordingRaw } from "./recording.js";

/**
 * Normalization of the collected outputs before the comparison (design §6.3).
 *
 * Identifiers   connectionId, bootId (events, hello, connection list): format asserted (UUID v4), replaced by per-side placeholders
 *               C1, C2 … (order of first appearance: events, metadata, close log lines, connection list) and B1; the connection ids are
 *               also replaced inside every string (bases, playlists). Afterwards no UUID may remain anywhere (else: error).
 * Times         metadata: programDateTime (stream.renditions[].segments[], segment_start) -> "<time>" (epoch ms integer asserted);
 *               playlists: EXT-X-PROGRAM-DATE-TIME value -> <PDT> (ISO-8601 asserted); events: ts dropped (integer asserted);
 *               connection list: startedAt, lastMediaAt -> "<time>" (null stays null); close log line: ts dropped, durationMs -> "<duration>",
 *               remoteAddress port removed (and any other ":port" suffix).
 * Batching      metadata: messages flattened per connection, heartbeat dropped (hello / snapshot_end kept under "_global");
 *               events: batches flattened (seq asserted to be 1,2,3 … in arrival order, then dropped), per connection ("_node" for node_up),
 *               stalled / recovered dropped.
 * Recording     (recording scenarios only, recording.ts) the recording messages leave the metadata sequence; objects, index union and messages
 *               are compared separately.
 * Media         bytes and HTTP status unchanged. JSON values are compared parsed (key order irrelevant).
 */

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const ISO_PDT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

export interface Raw {
  collector: Collector;
  events: Ev[];
  /** `connection closed` stdout lines. */
  closeLogs: Array<Record<string, unknown>>;
  /** Wall-clock window of the scenario run (ms), for the time sanity checks. */
  window: { from: number; to: number };
  /** Recording scenarios: the objects read back from this side's store directory. */
  recording?: RecordingRaw;
}

export interface Normalized {
  metadata: Record<string, unknown[]>;
  /** `text`: `bytes` is a text description of the object (transcoded scenarios, transcoded.ts), not the object. */
  media: Record<string, { status: number; bytes: Buffer; text?: boolean }>;
  playlists: Record<string, { status: number; text: string }>;
  events: Record<string, unknown[]>;
  connections: unknown;
  logs: Record<string, unknown[]>;
  counts: Record<string, number>;
  /** Recording scenarios only. */
  recording?: RecordingNormalized;
}

function fail(msg: string): never {
  throw new Error(`normalization: ${msg}`);
}

export function normalize(raw: Raw): Normalized {
  const { collector: c } = raw;
  const ids = new Map<string, string>();
  const addCid = (v: unknown): void => {
    if (typeof v !== "string") return;
    if (!UUID_V4.test(v)) fail(`connectionId is not a UUID v4: ${v}`);
    if (!ids.has(v)) ids.set(v, `C${ids.size + 1}`);
  };
  const boots = new Map<string, string>();
  const bootPh = (v: unknown): string => {
    if (typeof v !== "string" || !UUID_V4.test(v)) fail(`bootId is not a UUID v4: ${String(v)}`);
    if (!boots.has(v)) boots.set(v, `B${boots.size + 1}`);
    return boots.get(v)!;
  };
  const timeOk = (v: unknown, what: string): void => {
    if (typeof v !== "number" || !Number.isInteger(v)) fail(`${what} is not an integer: ${String(v)}`);
    if (v < raw.window.from - 60000 || v > raw.window.to + 60000) fail(`${what} outside the run window: ${v}`);
  };

  // Identifier order: events, metadata, close log lines, connection list.
  for (const e of raw.events) addCid(e.connectionId);
  for (const cid of c.metaCids) addCid(cid);
  for (const l of raw.closeLogs) addCid(l.connectionId);
  for (const x of ((c.connections?.connections as Msg[] | undefined) ?? [])) addCid(x.connectionId);
  for (const o of c.media.values()) addCid(o.cid);
  const ph = (cid: string): string => ids.get(cid) ?? fail(`unknown connection id ${cid}`);
  const scrub = (s: string): string => {
    let out = s;
    for (const [id, p] of ids) out = out.split(id).join(p);
    return out;
  };

  /** Deep copy with connection ids replaced inside strings, booleans / numbers kept; `time` names are replaced by the callback. */
  const walk = (v: unknown, onKey: (k: string, val: unknown) => unknown): unknown => {
    if (typeof v === "string") return scrub(v);
    if (Array.isArray(v)) return v.map((x) => walk(x, onKey));
    if (typeof v === "object" && v !== null) {
      const o: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v)) {
        const r = onKey(k, val);
        o[k] = r !== undefined ? r : walk(val, onKey);
      }
      return o;
    }
    return v;
  };

  const noUuid = (v: unknown, what: string): void => {
    if (UUID_ANY.test(JSON.stringify(v))) fail(`an identifier is left in ${what}: ${JSON.stringify(v).match(UUID_ANY)![0]}`);
  };

  // ---- metadata
  const metadata: Record<string, unknown[]> = {};
  const push = (rec: Record<string, unknown[]>, key: string, v: unknown): void => void (rec[key] ??= []).push(v);
  let messages = 0;
  for (const m of c.messages) {
    if (m.type === "heartbeat") continue;
    // Their position in the sequence depends on upload timing: compared as a set (recording.ts).
    if (raw.recording !== undefined && (m.type === "recording_init" || m.type === "recording_segment")) continue;
    const norm = walk(m, (k, val) => {
      if (k === "programDateTime") {
        timeOk(val, "programDateTime");
        return "<time>";
      }
      if (k === "bootId") return bootPh(val);
      if (k === "connectionId") return ph(val as string);
      return undefined;
    });
    noUuid(norm, "metadata");
    if (m.connectionId === undefined) push(metadata, "_global", norm);
    else {
      push(metadata, ph(m.connectionId as string), norm);
      messages++;
    }
  }

  // ---- media
  const media: Normalized["media"] = {};
  const counts: Record<string, number> = { inits: 0, parts: 0, segments: 0, messages, events: 0, connections: 0, playlists: 0, closeLogs: raw.closeLogs.length };
  for (const o of c.media.values()) {
    media[`${ph(o.cid)}/r${o.rendition}/${o.kind}/${o.id}`] = { status: o.status, bytes: o.bytes };
    if (o.status === 200) counts[o.kind === "init" ? "inits" : o.kind === "part" ? "parts" : "segments"]!++;
  }

  // ---- playlists
  const playlists: Normalized["playlists"] = {};
  for (const p of c.playlists) {
    const text = scrub(p.text)
      .split("\n")
      .map((l) => {
        const m = /^#EXT-X-PROGRAM-DATE-TIME:(.*)$/.exec(l);
        if (!m) return l;
        if (!ISO_PDT.test(m[1]!)) fail(`PROGRAM-DATE-TIME is not ISO-8601: ${m[1]}`);
        return "#EXT-X-PROGRAM-DATE-TIME:<PDT>";
      })
      .join("\n");
    noUuid(text, "playlist");
    playlists[`${ph(p.cid)}/${p.name === "master" ? "master" : `r${p.name}`}`] = { status: p.status, text };
    counts.playlists!++;
  }

  // ---- events
  const events: Record<string, unknown[]> = {};
  raw.events.forEach((e, i) => {
    if (e.seq !== i + 1) fail(`event seq ${e.seq} at arrival index ${i} (expected ${i + 1})`);
    timeOk(e.ts, "event ts");
  });
  for (const e of raw.events) {
    if (e.type === "stalled" || e.type === "recovered") continue;
    const { seq: _seq, ts: _ts, ...rest } = e;
    const norm = walk(rest, (k, val) => {
      if (k === "bootId") return bootPh(val);
      if (k === "connectionId") return ph(val as string);
      return undefined;
    });
    noUuid(norm, "events");
    push(events, e.connectionId === undefined ? "_node" : ph(e.connectionId as string), norm);
    counts.events!++;
  }

  // ---- connection list
  let connections: unknown = null;
  if (c.connections !== undefined) {
    connections = walk(c.connections, (k, val) => {
      if (k === "bootId") return bootPh(val);
      if (k === "connectionId") return ph(val as string);
      if (k === "startedAt" || k === "lastMediaAt") {
        if (val === null) return null;
        timeOk(val, k);
        return "<time>";
      }
      return undefined;
    });
    noUuid(connections, "connection list");
    counts.connections = ((c.connections.connections as unknown[] | undefined) ?? []).length;
  }

  // ---- close log lines
  const logs: Record<string, unknown[]> = {};
  for (const l of raw.closeLogs) {
    const { ts, durationMs, remoteAddress, ...rest } = l;
    if (typeof ts !== "string" || Number.isNaN(Date.parse(ts))) fail(`log ts is not ISO: ${String(ts)}`);
    if (durationMs !== undefined && (typeof durationMs !== "number" || durationMs < 0)) fail(`durationMs: ${String(durationMs)}`);
    const norm = walk(
      {
        ...rest,
        ...(durationMs === undefined ? {} : { durationMs: "<duration>" }),
        ...(remoteAddress === undefined ? {} : { remoteAddress: typeof remoteAddress === "string" ? stripPort(remoteAddress) : remoteAddress }),
      },
      () => undefined,
    );
    noUuid(norm, "close log");
    push(logs, l.connectionId === undefined ? "_noid" : ph(l.connectionId as string), norm);
  }

  let recording: RecordingNormalized | undefined;
  if (raw.recording !== undefined) {
    recording = normalizeRecording({ raw: raw.recording, messages: c.messages, ph, scrub, bootPh, timeOk });
    for (const [k, v] of Object.entries(recording.counts)) counts[`rec_${k}`] = v;
    noUuid([recording.top, recording.inits, recording.segments, recording.messages, Object.keys(recording.media)], "recording");
  }

  return { metadata, media, playlists, events, connections, logs, counts, ...(recording === undefined ? {} : { recording }) };
}

/** Removes a `:port` suffix: `1.2.3.4:5` and `[::1]:5`. A bare IPv6 address is left alone. */
export function stripPort(a: string): string {
  const v4 = /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(a);
  if (v4) return v4[1]!;
  const v6 = /^\[(.*)\]:\d+$/.exec(a);
  if (v6) return v6[1]!;
  return a;
}

export const sha1 = (b: Buffer): string => createHash("sha1").update(b).digest("hex");
