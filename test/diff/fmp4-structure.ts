/**
 * Text descriptions of the engine's fMP4 objects for the transcoded scenarios (rules T2, transcoded.ts): what stays equal when
 * the encoder output bytes differ.
 *
 * Init segment: the box tree with every leaf payload in hex, except the codec configuration records named by the caller
 * (`avcC`, `esds`), which show only their type.
 * Part / segment: per moof its mfhd sequence number and per traf the track id, tfhd / trun flags, tfdt base time and one line per
 * sample (DTS, duration, key flag; composition offset when the trun has one). Sample sizes, the trun data offset and the mdat
 * are not described (they depend on the encoder output); only the mdat size is checked against the sum of the sample sizes.
 *
 * Rule T2a (transcoded.ts): `describeFragmentsSplit` leaves the traf of the audio tracks out of the text of the object and returns
 * them separately (header + one line per sample), so the caller can compare the audio as one sequence over a rendition.
 */

export interface AudioTraf {
  /** `traf track=<id> tfhd=<flags> trun=<flags>`. */
  header: string;
  /** One line per sample: DTS, duration, key flag, composition offset when the trun has one. */
  samples: string[];
}

interface Box {
  type: string;
  /** Start of the payload. */
  p: number;
  end: number;
}

function boxes(b: Buffer, from: number, to: number): Box[] {
  const out: Box[] = [];
  for (let at = from; at < to; ) {
    if (at + 8 > to) throw new Error(`fmp4: truncated box header at ${at}`);
    const size = b.readUInt32BE(at);
    if (size < 8 || at + size > to) throw new Error(`fmp4: bad box size ${size} at ${at}`);
    out.push({ type: b.toString("latin1", at + 4, at + 8), p: at + 8, end: at + size });
    at += size;
  }
  return out;
}

const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "dinf", "mvex"]);
/** Bytes of the sample entry before its child boxes. */
const ENTRY_HEAD: Record<string, number> = { avc1: 78, hvc1: 78, av01: 78, mp4a: 28 };

export function describeInit(b: Buffer, configTypes: ReadonlySet<string>): string {
  const lines: string[] = [];
  const walk = (from: number, to: number, depth: number): void => {
    for (const x of boxes(b, from, to)) {
      const pad = "  ".repeat(depth);
      if (configTypes.has(x.type)) lines.push(`${pad}${x.type} <codec configuration record>`);
      else if (CONTAINERS.has(x.type)) {
        lines.push(`${pad}${x.type}`);
        walk(x.p, x.end, depth + 1);
      } else if (x.type === "stsd") {
        lines.push(`${pad}stsd ${b.subarray(x.p, x.p + 8).toString("hex")}`);
        walk(x.p + 8, x.end, depth + 1);
      } else if (ENTRY_HEAD[x.type] !== undefined) {
        const h = ENTRY_HEAD[x.type]!;
        lines.push(`${pad}${x.type} ${b.subarray(x.p, x.p + h).toString("hex")}`);
        walk(x.p + h, x.end, depth + 1);
      } else lines.push(`${pad}${x.type} ${b.subarray(x.p, x.end).toString("hex")}`);
    }
  };
  walk(0, b.length, 0);
  return lines.join("\n");
}

/** Track ids of the audio tracks (handler `soun`) of an init segment. */
export function audioTrackIds(init: Buffer): number[] {
  const ids: number[] = [];
  const moov = boxes(init, 0, init.length).find((x) => x.type === "moov");
  if (moov === undefined) throw new Error("fmp4: init segment without moov");
  for (const trak of boxes(init, moov.p, moov.end).filter((x) => x.type === "trak")) {
    const k = boxes(init, trak.p, trak.end);
    const tkhd = k.find((x) => x.type === "tkhd");
    const mdia = k.find((x) => x.type === "mdia");
    const hdlr = mdia === undefined ? undefined : boxes(init, mdia.p, mdia.end).find((x) => x.type === "hdlr");
    if (tkhd === undefined || hdlr === undefined) throw new Error("fmp4: trak without tkhd / hdlr");
    if (init.toString("latin1", hdlr.p + 8, hdlr.p + 12) === "soun") ids.push(init.readUInt32BE(tkhd.p + (init[tkhd.p] === 1 ? 20 : 12)));
  }
  return ids;
}

export function describeFragments(b: Buffer): string {
  return describeFragmentsSplit(b, new Set()).text;
}

/** As describeFragments; the traf of `audioTracks` are not in `text` but in `audio` (T2a). */
export function describeFragmentsSplit(b: Buffer, audioTracks: ReadonlySet<number>): { text: string; audio: AudioTraf[] } {
  const lines: string[] = [];
  const audio: AudioTraf[] = [];
  let expectMdat = -1;
  for (const top of boxes(b, 0, b.length)) {
    if (top.type === "moof") {
      let total = 0;
      for (const m of boxes(b, top.p, top.end)) {
        if (m.type === "mfhd") lines.push(`moof seq=${b.readUInt32BE(m.p + 4)}`);
        else if (m.type === "traf") {
          const k = new Map(boxes(b, m.p, m.end).map((x) => [x.type, x]));
          const tfhd = k.get("tfhd");
          const tfdt = k.get("tfdt");
          const trun = k.get("trun");
          if (tfhd === undefined || tfdt === undefined || trun === undefined) throw new Error("fmp4: traf without tfhd / tfdt / trun");
          if (b[tfdt.p] !== 1 || b[trun.p] !== 1) throw new Error("fmp4: tfdt / trun version is not 1");
          const flags = b.readUIntBE(trun.p + 1, 3);
          if ((flags & 0x100) === 0 || (flags & 0x400) === 0 || (flags & 0x200) === 0 || (flags & 0x4) !== 0) throw new Error(`fmp4: unsupported trun flags 0x${flags.toString(16)}`);
          const count = b.readUInt32BE(trun.p + 4);
          let dts = Number(b.readBigUInt64BE(tfdt.p + 4));
          const track = b.readUInt32BE(tfhd.p + 4);
          const head = `traf track=${track} tfhd=0x${b.readUIntBE(tfhd.p + 1, 3).toString(16)} trun=0x${flags.toString(16)}`;
          const isAudio = audioTracks.has(track);
          const out: string[] = isAudio ? [] : lines;
          if (isAudio) audio.push({ header: head, samples: out });
          else lines.push(`  ${head} base=${dts} samples=${count}`);
          let at = trun.p + 12;
          for (let i = 0; i < count; i++) {
            const duration = b.readUInt32BE(at);
            total += b.readUInt32BE(at + 4);
            const sf = b.readUInt32BE(at + 8);
            at += 12;
            let cts = "";
            if ((flags & 0x800) !== 0) {
              cts = ` cts=${b.readInt32BE(at)}`;
              at += 4;
            }
            out.push(isAudio ? `dts=${dts} dur=${duration} key=${(sf & 0x10000) === 0 ? 1 : 0}${cts}` : `    dts=${dts} dur=${duration} key=${(sf & 0x10000) === 0 ? 1 : 0}${cts}`);
            dts += duration;
          }
          if (at !== trun.end) throw new Error("fmp4: trun length does not match its sample count");
        } else throw new Error(`fmp4: unexpected moof child ${m.type}`);
      }
      expectMdat = total;
    } else if (top.type === "mdat") {
      if (expectMdat < 0 || top.end - top.p !== expectMdat) throw new Error(`fmp4: mdat of ${top.end - top.p} bytes, samples add up to ${expectMdat}`);
      expectMdat = -1;
    } else lines.push(`${top.type} ${b.subarray(top.p, top.end).toString("hex")}`);
  }
  if (expectMdat >= 0) throw new Error("fmp4: moof without mdat");
  return { text: lines.join("\n"), audio };
}
