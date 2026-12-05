import { isDeepStrictEqual } from "node:util";
import type { Normalized } from "./normalize.js";

/** Comparison of two normalized outputs: the first differing item per output kind. */

export type Kind = "metadata" | "media" | "playlists" | "events" | "connections" | "logs" | "recording";
export const ALL_KINDS: Kind[] = ["metadata", "media", "playlists", "events", "connections", "logs"];

const byName = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });

function firstSeqDiff(a: Record<string, unknown[]>, b: Record<string, unknown[]>): unknown {
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(byName)) {
    const x = a[key] ?? [];
    const y = b[key] ?? [];
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if (i >= x.length || i >= y.length || !isDeepStrictEqual(x[i], y[i])) {
        return { key, index: i, lengthA: x.length, lengthB: y.length, A: i < x.length ? x[i] : "<absent>", B: i < y.length ? y[i] : "<absent>" };
      }
    }
  }
  return undefined;
}

const hex = (b: Buffer, from: number, to: number): string => b.subarray(Math.max(0, from), Math.max(0, to)).toString("hex");

function firstMediaDiff(a: Normalized["media"], b: Normalized["media"]): unknown {
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(byName)) {
    const x = a[key];
    const y = b[key];
    if (x === undefined || y === undefined) return { key, A: x === undefined ? "<absent>" : `status ${x.status}, ${x.bytes.length} bytes`, B: y === undefined ? "<absent>" : `status ${y.status}, ${y.bytes.length} bytes` };
    if (x.status !== y.status) return { key, statusA: x.status, statusB: y.status };
    if (!x.bytes.equals(y.bytes)) {
      if (x.text === true && y.text === true) {
        const la = x.bytes.toString("utf8").split("\n");
        const lb = y.bytes.toString("utf8").split("\n");
        let i = 0;
        while (i < la.length && i < lb.length && la[i] === lb[i]) i++;
        return { key, structure: true, line: i + 1, linesA: la.length, linesB: lb.length, A: la[i] ?? "<absent>", B: lb[i] ?? "<absent>", contextA: la.slice(Math.max(0, i - 3), i), contextB: lb.slice(Math.max(0, i - 3), i) };
      }
      let off = 0;
      const n = Math.min(x.bytes.length, y.bytes.length);
      while (off < n && x.bytes[off] === y.bytes[off]) off++;
      return { key, offset: off, lengthA: x.bytes.length, lengthB: y.bytes.length, hexA: hex(x.bytes, off - 16, off + 32), hexB: hex(y.bytes, off - 16, off + 32), hexWindow: `bytes ${Math.max(0, off - 16)}..${off + 32}` };
    }
  }
  return undefined;
}

function firstPlaylistDiff(a: Normalized["playlists"], b: Normalized["playlists"]): unknown {
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(byName)) {
    const x = a[key];
    const y = b[key];
    if (x === undefined || y === undefined) return { key, A: x === undefined ? "<absent>" : "present", B: y === undefined ? "<absent>" : "present" };
    if (x.status !== y.status) return { key, statusA: x.status, statusB: y.status };
    if (x.text !== y.text) {
      const la = x.text.split("\n");
      const lb = y.text.split("\n");
      let i = 0;
      while (i < la.length && i < lb.length && la[i] === lb[i]) i++;
      return { key, line: i + 1, linesA: la.length, linesB: lb.length, A: la[i] ?? "<absent>", B: lb[i] ?? "<absent>" };
    }
  }
  return undefined;
}

/** Records keyed by name: the first key (sorted) absent on a side or with different content. */
function firstRecordDiff(a: Record<string, unknown>, b: Record<string, unknown>): unknown {
  for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort(byName)) {
    if (!(key in a) || !(key in b) || !isDeepStrictEqual(a[key], b[key])) return { key, A: key in a ? a[key] : "<absent>", B: key in b ? b[key] : "<absent>" };
  }
  return undefined;
}

/** Recording (M4-T0): object keys, object bytes, index union entries, index top-level fields, recording messages as a set. */
function firstRecordingDiff(a: Normalized["recording"], b: Normalized["recording"]): unknown {
  if (a === undefined || b === undefined) return a === b ? undefined : { item: "recording", A: a === undefined ? "<absent>" : "present", B: b === undefined ? "<absent>" : "present" };
  const keysA = Object.keys(a.media).sort(byName);
  const keysB = Object.keys(b.media).sort(byName);
  if (!isDeepStrictEqual(keysA, keysB)) {
    return { item: "mediaObjectKeys", onlyInA: keysA.filter((k) => !(k in b.media)), onlyInB: keysB.filter((k) => !(k in a.media)) };
  }
  const bytes = firstMediaDiff(
    Object.fromEntries(Object.entries(a.media).map(([k, v]) => [k, { status: 200, bytes: v }])),
    Object.fromEntries(Object.entries(b.media).map(([k, v]) => [k, { status: 200, bytes: v }])),
  );
  if (bytes !== undefined) return { item: "mediaObjectBytes", ...(bytes as object) };
  for (const [item, x, y] of [
    ["indexTop", a.top, b.top],
    ["indexInits", a.inits, b.inits],
    ["indexSegments", a.segments, b.segments],
    ["recordingMessages", a.messages, b.messages],
  ] as const) {
    const d = firstRecordDiff(x, y);
    if (d !== undefined) return { item, ...(d as object) };
  }
  return undefined;
}

export interface CompareOptions {
  kinds?: Kind[];
  /** Events: only these types are compared (default all). */
  eventTypes?: string[];
}

const onlyTypes = (rec: Record<string, unknown[]>, types: string[]): Record<string, unknown[]> =>
  Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, v.filter((e) => types.includes((e as { type: string }).type))]));

/** Differences by kind (empty object: identical). */
export function compare(a: Normalized, b: Normalized, o: CompareOptions = {}): Partial<Record<Kind, unknown>> {
  const out: Partial<Record<Kind, unknown>> = {};
  for (const kind of o.kinds ?? ALL_KINDS) {
    let d: unknown;
    switch (kind) {
      case "metadata": d = firstSeqDiff(a.metadata, b.metadata); break;
      case "media": d = firstMediaDiff(a.media, b.media); break;
      case "playlists": d = firstPlaylistDiff(a.playlists, b.playlists); break;
      case "events": d = o.eventTypes ? firstSeqDiff(onlyTypes(a.events, o.eventTypes), onlyTypes(b.events, o.eventTypes)) : firstSeqDiff(a.events, b.events); break;
      case "connections": d = isDeepStrictEqual(a.connections, b.connections) ? undefined : { A: a.connections, B: b.connections }; break;
      case "logs": d = firstSeqDiff(a.logs, b.logs); break;
      case "recording": d = firstRecordingDiff(a.recording, b.recording); break;
    }
    if (d !== undefined) out[kind] = d;
  }
  return out;
}
