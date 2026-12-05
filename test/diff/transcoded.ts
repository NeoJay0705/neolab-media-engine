import { audioTrackIds, describeFragmentsSplit, describeInit } from "./fmp4-structure.js";
import type { Normalized } from "./normalize.js";

/**
 * Comparison rules T1–T5 for the transcoded scenarios (rust-port M3 addendum §4.2, decision M3-C2). They apply to a scenario
 * only through its `transcoded` option; the other scenarios are compared as before. Both normalized outputs go in, two
 * transformed copies come out and are compared by the usual `compare()`; nothing else is normalized.
 *
 * T1  Source rendition ("0") with source AAC: unchanged, compared byte for byte as passthrough.
 * T2  Transcoded renditions: every init / part / segment is replaced by its structure (fmp4-structure.ts: moof sample count, DTS,
 *     duration, key flag per sample; init boxes equal except the codec configuration record: `avcC` of a transcoded video
 *     rendition, `esds` of FFmpeg's AAC). Equal segment / part boundaries follow from the equal sets of parts / segments, the
 *     playlists and the metadata.
 * T2a Audio of a structure-compared rendition (T2, and the source rendition under T5) is compared as ONE sequence over the
 *     rendition (sample count, DTS, duration, key flag, cts; the traf / trun header flags as a set), once from its parts in order
 *     and once from its segments in order, as two synthetic objects `<cid>/r<n>/audio-sequence/{parts,segments}`. The audio traf is
 *     left out of every part / segment text (no base time, count or sample line per object): which part or segment gets an audio
 *     frame next to a cut follows the arrival order of source audio and FFmpeg output (about 1 ms apart), and the Node engine
 *     itself places it differently between runs. Video samples and everything else stay compared per object. The audio tracks
 *     are the `soun` tracks of the init segments of the rendition. T1 objects are untouched.
 * T3  Values derived from transcoded bytes: a part's `bytes`, a segment's `bitrate`, a rendition's master-playlist `BANDWIDTH`
 *     are compared only where the objects they derive from are byte-equal on both sides (BANDWIDTH: every part and segment of
 *     the rendition), else replaced by a placeholder.
 * T4  Metadata is compared per rendition (message sequence per rendition; a `stream` message is split into its connection
 *     fields and one entry per rendition); `ver` is dropped.
 * T5  With transcoded audio every rendition, the source "0" included, is handled by T2–T4.
 */

export interface TranscodedOptions {
  /** The source audio is not AAC: FFmpeg's AAC is the audio of every rendition (T5). */
  audioTranscoded?: boolean;
}

type Msg = Record<string, any>;

export interface RenditionReport {
  role: string[];
  rule: string;
  objects: Record<string, { a: number; b: number; byteEqual: number }>;
  normalized: { bytes: number; bitrate: number; bandwidth: number };
  /** T2a (structure-compared renditions only): audio sample count of the rendition sequence and the samples that sit in another object on the other side. */
  audioSequence?: Record<"parts" | "segments", { samplesA: number; samplesB: number; movedFromAToB: number; movedFromBToA: number; objectsWithDifferentAudio: number }>;
}

type AudioSamples = Map<string, string[]>;

const num = (s: string): number[] => s.split(".").map(Number);
const byId = (x: string, y: string): number => {
  const p = num(x);
  const q = num(y);
  return p[0]! - q[0]! || (p[1] ?? 0) - (q[1] ?? 0);
};

/** Samples (DTS) of `x` that are not in the same object in `y`, summed over the objects both sides have. */
const moved = (x: AudioSamples, y: AudioSamples): number => {
  let n = 0;
  for (const [id, xs] of x) {
    const ys = y.get(id);
    if (ys === undefined) continue;
    const have = new Set(ys);
    n += xs.filter((l) => !have.has(l)).length;
  }
  return n;
};

const parse = (k: string): { cid: string; rendition: string; kind: string; id: string } => {
  const m = /^(.+?)\/r(\d+)\/(init|part|segment)\/(.+)$/.exec(k);
  if (!m) throw new Error(`transcoded: unexpected media key ${k}`);
  return { cid: m[1]!, rendition: m[2]!, kind: m[3]!, id: m[4]! };
};

export function reconcile(a: Normalized, b: Normalized, o: TranscodedOptions): { a: Normalized; b: Normalized; report: Record<string, RenditionReport> } {
  const sources = (rendition: string): boolean => rendition === "0" && o.audioTranscoded !== true;
  const report: Record<string, RenditionReport> = {};
  const rep = (cid: string, rendition: string): RenditionReport =>
    (report[`${cid}/r${rendition}`] ??= {
      role: [],
      rule: sources(rendition) ? "T1: byte for byte (passthrough)" : o.audioTranscoded === true && rendition === "0" ? "T5: source rendition with transcoded audio, structure (T2-T4)" : "T2-T4: structure",
      objects: {},
      normalized: { bytes: 0, bitrate: 0, bandwidth: 0 },
    });

  // Roles (assumption check: "0" is the source, no other rendition is).
  for (const [side, n] of [["A", a], ["B", b]] as const) {
    for (const [cid, msgs] of Object.entries(n.metadata)) {
      for (const m of msgs as Msg[]) {
        const entries: Msg[] = m.type === "stream" ? m.renditions : m.type === "rendition_added" ? [m] : [];
        for (const r of entries) {
          const roles = rep(cid, r.rendition).role;
          if (!roles.includes(r.role)) roles.push(r.role);
          if ((r.rendition === "0") !== (r.role === "source")) throw new Error(`transcoded: side ${side} ${cid} rendition ${r.rendition} has role ${r.role}`);
        }
      }
    }
  }

  // Byte equality per object (both sides present, same status and bytes).
  const equal = new Set<string>();
  const rendOf = new Map<string, string[]>();
  for (const key of new Set([...Object.keys(a.media), ...Object.keys(b.media)])) {
    const { cid, rendition, kind } = parse(key);
    const x = a.media[key];
    const y = b.media[key];
    const r = rep(cid, rendition);
    const c = (r.objects[kind] ??= { a: 0, b: 0, byteEqual: 0 });
    if (x !== undefined) c.a++;
    if (y !== undefined) c.b++;
    if (x !== undefined && y !== undefined && x.status === y.status && x.bytes.equals(y.bytes)) {
      equal.add(key);
      c.byteEqual++;
    }
    if (kind !== "init") {
      const rk = `${cid}/r${rendition}`;
      if (!rendOf.has(rk)) rendOf.set(rk, []);
      rendOf.get(rk)!.push(key);
    }
  }
  const allEqual = (cid: string, rendition: string): boolean => (rendOf.get(`${cid}/r${rendition}`) ?? []).every((k) => equal.has(k));

  // T2 / T2a: media of the transcoded renditions as structure text; their audio as one sequence per rendition.
  const audioTracks = (n: Normalized, cid: string, rendition: string): Set<number> => {
    const ids = new Set<number>();
    let inits = 0;
    for (const [key, v] of Object.entries(n.media)) {
      const k = parse(key);
      if (k.kind !== "init" || k.cid !== cid || k.rendition !== rendition || v.status !== 200) continue;
      inits++;
      for (const id of audioTrackIds(v.bytes)) ids.add(id);
    }
    if (inits === 0 || ids.size === 0) throw new Error(`transcoded: no audio track found in the init segment of ${cid}/r${rendition}`);
    return ids;
  };
  // Per side: media text and, per rendition and kind, the audio samples per object (`header | sample line`).
  const media = (n: Normalized): { media: Normalized["media"]; audio: Map<string, AudioSamples> } => {
    const out: Normalized["media"] = {};
    const audio = new Map<string, AudioSamples>();
    const tracks = new Map<string, Set<number>>();
    for (const [key, v] of Object.entries(n.media)) {
      const { cid, rendition, kind, id } = parse(key);
      if (sources(rendition)) {
        out[key] = v;
        continue;
      }
      let text: string;
      if (v.status !== 200 || v.bytes.length === 0) text = `status ${v.status}, ${v.bytes.length} bytes`;
      else if (kind === "init") text = describeInit(v.bytes, new Set([...(rendition === "0" ? [] : ["avcC"]), ...(o.audioTranscoded === true ? ["esds"] : [])]));
      else {
        const rk = `${cid}/r${rendition}`;
        if (!tracks.has(rk)) tracks.set(rk, audioTracks(n, cid, rendition));
        const d = describeFragmentsSplit(v.bytes, tracks.get(rk)!);
        text = d.text;
        const per = audio.get(`${rk}/${kind}`) ?? new Map<string, string[]>();
        audio.set(`${rk}/${kind}`, per);
        per.set(id, d.audio.flatMap((t) => t.samples.map((l) => `${t.header} ${l}`)));
      }
      out[key] = { status: v.status, bytes: Buffer.from(text, "utf8"), text: true };
    }
    // The sequence of a rendition: objects in order, one text for the sample lines and the set of headers.
    for (const [rk, per] of audio) {
      const lines: string[] = [];
      for (const id of [...per.keys()].sort(byId)) lines.push(...per.get(id)!);
      const headers = [...new Set(lines.map((l) => l.slice(0, l.indexOf(" dts="))))].sort();
      const text = `audio sequence ${rk}\nsamples=${lines.length}\n${headers.join("\n")}\n${lines.map((l) => l.slice(l.indexOf(" dts=") + 1)).join("\n")}`;
      out[`${rk.slice(0, rk.lastIndexOf("/"))}/audio-sequence/${rk.slice(rk.lastIndexOf("/") + 1)}s`] = { status: 200, bytes: Buffer.from(text, "utf8"), text: true };
    }
    return { media: out, audio };
  };

  // T3 / T4: metadata per rendition, `ver` dropped, derived values only where the bytes are equal.
  const t3Bytes = (cid: string, rendition: string, msn: unknown, index: unknown, v: unknown): unknown => {
    if (sources(rendition) || equal.has(`${cid}/r${rendition}/part/${String(msn)}.${String(index)}`)) return v;
    rep(cid, rendition).normalized.bytes++;
    return "<bytes>";
  };
  const t3Bitrate = (cid: string, rendition: string, msn: unknown, v: unknown): unknown => {
    if (sources(rendition) || equal.has(`${cid}/r${rendition}/segment/${String(msn)}`)) return v;
    rep(cid, rendition).normalized.bitrate++;
    return "<bitrate>";
  };
  const metadata = (n: Normalized): Normalized["metadata"] => {
    const out: Normalized["metadata"] = {};
    const push = (k: string, v: unknown): void => void (out[k] ??= []).push(v);
    for (const [cid, msgs] of Object.entries(n.metadata)) {
      if (cid === "_global") {
        out[cid] = msgs;
        continue;
      }
      for (const m of msgs as Msg[]) {
        const { ver: _ver, ...rest } = m;
        if (rest.type === "stream") {
          const { renditions, ...conn } = rest;
          push(cid, conn);
          for (const r of renditions as Msg[]) {
            const segments = (r.segments as Msg[]).map((s) => ({
              ...s,
              ...(s.bitrate === undefined ? {} : { bitrate: t3Bitrate(cid, r.rendition, s.msn, s.bitrate) }),
              parts: (s.parts as Msg[]).map((p) => ({ ...p, bytes: t3Bytes(cid, r.rendition, s.msn, p.index, p.bytes) })),
            }));
            push(`${cid}/r${r.rendition}`, { type: "stream.rendition", ...r, segments });
          }
        } else if (rest.rendition !== undefined) {
          let msg: Msg = rest;
          if (rest.type === "part") msg = { ...rest, bytes: t3Bytes(cid, rest.rendition, rest.msn, rest.index, rest.bytes) };
          else if (rest.type === "segment_end") msg = { ...rest, bitrate: t3Bitrate(cid, rest.rendition, rest.msn, rest.bitrate) };
          push(`${cid}/r${rest.rendition}`, msg);
        } else push(cid, rest);
      }
    }
    return out;
  };

  // T3: BANDWIDTH of the master playlist.
  const playlists = (n: Normalized): Normalized["playlists"] => {
    const out: Normalized["playlists"] = {};
    for (const [key, p] of Object.entries(n.playlists)) {
      if (!key.endsWith("/master")) {
        out[key] = p;
        continue;
      }
      const cid = key.slice(0, -"/master".length);
      const lines = p.text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i]!.startsWith("#EXT-X-STREAM-INF:")) continue;
        const rendition = /^r(\d+)\//.exec(lines[i + 1] ?? "")?.[1] ?? "0";
        if (sources(rendition) || allEqual(cid, rendition)) continue;
        rep(cid, rendition).normalized.bandwidth++;
        lines[i] = lines[i]!.replace(/BANDWIDTH=\d+/, "BANDWIDTH=<bandwidth>");
      }
      out[key] = { status: p.status, text: lines.join("\n") };
    }
    return out;
  };

  // Side A first, then B (the placeholders are shared, so `normalized` counts both sides).
  const ma = media(a);
  const mb = media(b);
  const ta = { ...a, media: ma.media, metadata: metadata(a), playlists: playlists(a) };
  const tb = { ...b, media: mb.media, metadata: metadata(b), playlists: playlists(b) };
  for (const rk of new Set([...ma.audio.keys(), ...mb.audio.keys()])) {
    const [cr, kind] = [rk.slice(0, rk.lastIndexOf("/")), rk.slice(rk.lastIndexOf("/") + 1)];
    const m = /^(.+)\/r(\d+)$/.exec(cr)!;
    const x = ma.audio.get(rk) ?? new Map<string, string[]>();
    const y = mb.audio.get(rk) ?? new Map<string, string[]>();
    const count = (q: AudioSamples): number => [...q.values()].reduce((t, l) => t + l.length, 0);
    let different = 0;
    for (const [id, xs] of x) if (y.has(id) && xs.join("\n") !== y.get(id)!.join("\n")) different++;
    ((rep(m[1]!, m[2]!).audioSequence ??= {} as NonNullable<RenditionReport["audioSequence"]>) as Record<string, unknown>)[`${kind}s`] = { samplesA: count(x), samplesB: count(y), movedFromAToB: moved(x, y), movedFromBToA: moved(y, x), objectsWithDifferentAudio: different };
  }
  return { a: ta, b: tb, report };
}
