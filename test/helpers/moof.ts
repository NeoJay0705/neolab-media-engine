import { expect } from "vitest";

export interface TrafInfo {
  trackId: number;
  baseDts: number;
  samples: { duration: number; size: number; flags: number; cts?: number }[];
}

/** Minimal moof reader: one entry per traf (tfhd track id, tfdt v1 base time, trun v1 samples). */
export function parseMoof(buf: Buffer): TrafInfo[] {
  const children = (b: Buffer, start: number, end: number): { type: string; start: number; end: number }[] => {
    const out: { type: string; start: number; end: number }[] = [];
    for (let p = start; p + 8 <= end; ) {
      const size = b.readUInt32BE(p);
      out.push({ type: b.toString("latin1", p + 4, p + 8), start: p + 8, end: p + size });
      p += size;
    }
    return out;
  };
  const moof = children(buf, 0, buf.length).find((x) => x.type === "moof")!;
  return children(buf, moof.start, moof.end)
    .filter((x) => x.type === "traf")
    .map((traf) => {
      const kids = children(buf, traf.start, traf.end);
      const tfhd = kids.find((k) => k.type === "tfhd")!;
      const tfdt = kids.find((k) => k.type === "tfdt")!;
      const trun = kids.find((k) => k.type === "trun")!;
      expect(buf[tfdt.start]).toBe(1);
      expect(buf[trun.start]).toBe(1);
      const flags = buf.readUIntBE(trun.start + 1, 3);
      const count = buf.readUInt32BE(trun.start + 4);
      let p = trun.start + 12;
      const samples: TrafInfo["samples"] = [];
      for (let i = 0; i < count; i++) {
        const s = { duration: buf.readUInt32BE(p), size: buf.readUInt32BE(p + 4), flags: buf.readUInt32BE(p + 8) } as TrafInfo["samples"][number];
        p += 12;
        if (flags & 0x800) {
          s.cts = buf.readInt32BE(p);
          p += 4;
        }
        samples.push(s);
      }
      return { trackId: buf.readUInt32BE(tfhd.start + 4), baseDts: Number(buf.readBigUInt64BE(tfdt.start + 4)), samples };
    });
}

/** DTS (track ticks) of every sample of a traf. */
export function sampleDts(t: TrafInfo): number[] {
  let d = t.baseDts;
  return t.samples.map((s) => {
    const v = d;
    d += s.duration;
    return v;
  });
}
