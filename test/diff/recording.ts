import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Collector, Msg } from "./collect.js";

/**
 * Recording comparison of the differential suite (M4-T0). A recording scenario gives each side its own `dir` object store; this
 * module waits until a side's recording is complete, reads the objects back, and normalizes them (the rules of M4-T0):
 *
 *  - media objects: every file below the store directory (relative path, connection id -> placeholder), bytes kept;
 *  - index objects: only through the UNION of their entries (inits keyed by (rendition, version), segments by (rendition, msn)) and
 *    the top-level fields; object keys, bytes, `seq` and the distribution of entries over the objects are timing dependent and not compared;
 *  - recording messages (`recording_init`, `recording_segment`): a set keyed by type + (rendition, version | msn), `rseq` removed.
 *
 * Per-side checks (this side alone, failures are normalization errors): index seq values 0..n-1, exactly one `complete: true` index
 * holding the highest seq, `total` = union segment count, `bootId` / `connectionId` = the hello bootId / the connection, rseq of the
 * recording messages 1..n in arrival order, index `programDateTime` = the `segment_start` message (or, for a segment already open when the connection was announced, its `stream` message entry) of the same (rendition, msn).
 */

export interface RecordingRaw {
  /** Relative path (posix) below the store directory -> bytes. */
  files: Map<string, Buffer>;
}

export interface RecordingNormalized {
  /** Relative object path (connection id replaced) -> bytes. */
  media: Record<string, Buffer>;
  /** Per connection placeholder: the top-level index fields. */
  top: Record<string, unknown>;
  /** `<cid>/r<rendition>/v<version>` -> entry. */
  inits: Record<string, unknown>;
  /** `<cid>/r<rendition>/m<msn>` -> entry. */
  segments: Record<string, unknown>;
  /** `<cid>/init/r<rendition>/v<version>` or `<cid>/segment/r<rendition>/m<msn>` -> message without rseq. */
  messages: Record<string, unknown>;
  counts: { mediaObjects: number; indexObjects: number; unionSegments: number; total: number; recordingMessages: number };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Relative posix paths of the regular files below `root` (dot files are the dir store's temporary files and skipped). */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const p = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  walk("");
  return out.sort();
}

export function readFiles(root: string): Map<string, Buffer> {
  return new Map(listFiles(root).map((p) => [p, readFileSync(join(root, p))]));
}

const LIVE = /^(?:.*\/)?live\/([^/]+)\/(.+)$/;
const INDEX_NAME = /^index-(\d+)\.json$/;

interface IndexDoc {
  version: unknown;
  nodeId: unknown;
  bootId: unknown;
  connectionId: unknown;
  streamId: unknown;
  seq: number;
  complete: boolean;
  total?: number;
  inits: Array<Record<string, any>>;
  segments: Array<Record<string, any>>;
}

/** The parsed index objects of a connection, ordered by the seq of the file name. */
function indexesOf(paths: string[], cid: string, read: (p: string) => Buffer): Array<{ path: string; seq: number; doc: IndexDoc }> {
  const out: Array<{ path: string; seq: number; doc: IndexDoc }> = [];
  for (const p of paths) {
    const m = LIVE.exec(p);
    if (m === null || m[1] !== cid) continue;
    const n = INDEX_NAME.exec(m[2]!);
    if (n === null) continue;
    out.push({ path: p, seq: Number(n[1]), doc: JSON.parse(read(p).toString("utf8")) as IndexDoc });
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/**
 * Waits (bounded) until, for each connection, an index with `complete: true` exists in the store directory AND the metadata
 * subscriber received a recording message for every init and segment entry of the union of the connection's index objects.
 */
export async function waitRecordingComplete(col: Collector, root: string, cids: string[], timeoutMs: number, side: string): Promise<void> {
  const end = Date.now() + timeoutMs;
  let last = "";
  for (;;) {
    const problems: string[] = [];
    let paths: string[] = [];
    try {
      paths = listFiles(root);
    } catch (e) {
      problems.push(`store directory unreadable: ${String(e)}`);
    }
    for (const cid of cids) {
      let idx: ReturnType<typeof indexesOf> = [];
      try {
        idx = indexesOf(paths, cid, (p) => readFileSync(join(root, p)));
      } catch (e) {
        problems.push(`${cid}: index unreadable: ${String(e)}`);
        continue;
      }
      if (!idx.some((i) => i.doc.complete === true)) {
        problems.push(`${cid}: no complete index yet (${idx.length} index object(s))`);
        continue;
      }
      const inits = new Set<string>();
      const segs = new Set<string>();
      for (const i of idx) {
        for (const x of i.doc.inits) inits.add(`${x.rendition}:${x.version}`);
        for (const x of i.doc.segments) segs.add(`${x.rendition}:${x.msn}`);
      }
      for (const m of col.messages) {
        if (m.connectionId !== cid) continue;
        if (m.type === "recording_init") inits.delete(`${m.rendition}:${m.version}`);
        else if (m.type === "recording_segment") segs.delete(`${m.rendition}:${m.msn}`);
      }
      if (inits.size > 0 || segs.size > 0) problems.push(`${cid}: no recording message yet for ${inits.size} init(s) [${[...inits].slice(0, 5).join(",")}] and ${segs.size} segment(s) [${[...segs].slice(0, 5).join(",")}]`);
    }
    if (problems.length === 0) return;
    last = problems.join("; ");
    if (Date.now() > end) throw new Error(`recording on ${side} not complete after ${timeoutMs} ms: ${last}`);
    await sleep(50);
  }
}

export interface NormalizeRecordingInput {
  raw: RecordingRaw;
  messages: Msg[];
  ph: (cid: string) => string;
  scrub: (s: string) => string;
  bootPh: (v: unknown) => string;
  timeOk: (v: unknown, what: string) => void;
}

function fail(msg: string): never {
  throw new Error(`recording normalization: ${msg}`);
}

export function normalizeRecording(i: NormalizeRecordingInput): RecordingNormalized {
  const { raw, messages, ph, scrub } = i;
  const paths = [...raw.files.keys()].sort();
  const read = (p: string): Buffer => raw.files.get(p)!;
  const hello = messages.find((m) => m.type === "hello");
  if (hello === undefined) fail("no hello message");
  const rawCids = [...new Set(paths.flatMap((p) => LIVE.exec(p)?.[1] ?? []))];
  for (const p of paths) if (LIVE.exec(p) === null) fail(`object outside live/<connectionId>/: ${p}`);

  // ---- media objects
  const media: Record<string, Buffer> = {};
  let mediaObjects = 0;
  for (const p of paths) {
    if (INDEX_NAME.test(LIVE.exec(p)![2]!)) continue;
    media[scrub(p)] = read(p);
    mediaObjects++;
  }

  // ---- segment_start programDateTime of this side (per connection, rendition, msn)
  const starts = new Map<string, unknown>();
  // The first segment's start is announced inside the connection's `stream` message (renditions[].segments[]), not as a segment_start.
  for (const m of messages) {
    if (m.type === "segment_start") starts.set(`${m.connectionId}:${m.rendition}:${m.msn}`, m.programDateTime);
    else if (m.type === "stream") {
      for (const r of m.renditions as Msg[]) for (const s of r.segments as Msg[]) if (s.programDateTime !== undefined) starts.set(`${m.connectionId}:${r.rendition}:${s.msn}`, s.programDateTime);
    }
  }

  // ---- index objects
  const top: Record<string, unknown> = {};
  const inits: Record<string, unknown> = {};
  const segments: Record<string, unknown> = {};
  let indexObjects = 0;
  let unionSegments = 0;
  let totalSum = 0;
  for (const cid of rawCids) {
    const p = ph(cid);
    const idx = indexesOf(paths, cid, read);
    if (idx.length === 0) fail(`${p}: no index object`);
    indexObjects += idx.length;
    idx.forEach((x, n) => {
      if (x.seq !== n) fail(`${p}: index seq values are not 0..${idx.length - 1} without a hole (object ${x.path} at position ${n})`);
      if (x.doc.seq !== x.seq) fail(`${p}: ${x.path} carries seq ${x.doc.seq}`);
    });
    const complete = idx.filter((x) => x.doc.complete === true);
    if (complete.length !== 1) fail(`${p}: ${complete.length} index objects with complete: true (expected 1)`);
    if (complete[0]!.seq !== idx.length - 1) fail(`${p}: the complete index has seq ${complete[0]!.seq}, the highest is ${idx.length - 1}`);
    if (idx.some((x) => x.doc.complete !== true && x.doc.complete !== false)) fail(`${p}: complete is not a boolean`);
    const first = idx[0]!.doc;
    for (const x of idx) {
      for (const f of ["version", "nodeId", "streamId", "bootId", "connectionId"] as const) {
        if (x.doc[f] !== first[f]) fail(`${p}: ${f} differs between index objects (${JSON.stringify(first[f])} vs ${JSON.stringify(x.doc[f])})`);
      }
    }
    if (first.bootId !== hello.bootId) fail(`${p}: index bootId ${String(first.bootId)} is not the hello bootId ${String(hello.bootId)}`);
    if (first.connectionId !== cid) fail(`${p}: index connectionId ${String(first.connectionId)} is not the connection ${cid}`);

    const segUnion = new Map<string, Record<string, unknown>>();
    for (const x of idx) {
      for (const e of x.doc.inits) {
        const k = `${p}/r${e.rendition}/v${e.version}`;
        const v = { rendition: e.rendition, version: e.version, key: scrub(e.key) };
        if (k in inits && JSON.stringify(inits[k]) !== JSON.stringify(v)) fail(`${k}: init entry repeated with different content`);
        inits[k] = v;
      }
      for (const e of x.doc.segments) {
        const k = `${p}/r${e.rendition}/m${e.msn}`;
        i.timeOk(e.programDateTime, `index programDateTime of ${k}`);
        const start = starts.get(`${cid}:${e.rendition}:${e.msn}`);
        if (start === undefined) fail(`${k}: no segment_start (or stream snapshot segment) metadata message`);
        if (start !== e.programDateTime) fail(`${k}: index programDateTime ${String(e.programDateTime)} differs from segment_start ${String(start)}`);
        const v: Record<string, unknown> = {
          rendition: e.rendition,
          msn: e.msn,
          status: e.status,
          ...(e.key === undefined ? {} : { key: scrub(e.key) }),
          initVersion: e.initVersion,
          discontinuity: e.discontinuity,
          durationSec: e.durationSec,
          programDateTime: "<time>",
        };
        const prev = segUnion.get(k);
        if (prev !== undefined && JSON.stringify(prev) !== JSON.stringify(v)) fail(`${k}: segment entry repeated with different content`);
        segUnion.set(k, v);
        segments[k] = v;
      }
    }
    const done = complete[0]!.doc;
    if (done.total !== segUnion.size) fail(`${p}: total ${String(done.total)} differs from the union segment count ${segUnion.size}`);
    unionSegments += segUnion.size;
    totalSum += done.total!;
    top[p] = { complete: true, total: done.total, version: first.version, nodeId: first.nodeId, streamId: first.streamId, bootId: i.bootPh(first.bootId), connectionId: p };
  }

  // ---- recording messages
  const msgs: Record<string, unknown> = {};
  const rseq = new Map<string, number>();
  let recordingMessages = 0;
  for (const m of messages) {
    if (m.type !== "recording_init" && m.type !== "recording_segment") continue;
    const cid = m.connectionId as string;
    const want = (rseq.get(cid) ?? 0) + 1;
    if (m.rseq !== want) fail(`${ph(cid)}: rseq ${String(m.rseq)} in arrival order, expected ${want}`);
    rseq.set(cid, want);
    const { rseq: _r, ...rest } = m;
    const v: Record<string, unknown> = { ...rest, connectionId: ph(cid) };
    if (typeof m.key === "string") v.key = scrub(m.key);
    if (m.type === "recording_segment") {
      i.timeOk(m.programDateTime, "recording_segment programDateTime");
      v.programDateTime = "<time>";
    }
    const k = m.type === "recording_init" ? `${ph(cid)}/init/r${m.rendition}/v${m.version}` : `${ph(cid)}/segment/r${m.rendition}/m${m.msn}`;
    if (k in msgs) fail(`${k}: recording message repeated`);
    msgs[k] = v;
    recordingMessages++;
  }

  return { media, top, inits, segments, messages: msgs, counts: { mediaObjects, indexObjects, unionSegments, total: totalSum, recordingMessages } };
}
