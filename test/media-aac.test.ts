import { describe, expect, it } from "vitest";
import { parseAudioSpecificConfig } from "../src/media/aac.js";
import { buildInit } from "../src/media/fmp4.js";
import { codecString } from "../src/media/pipeline.js";

/** Packs [value, bitWidth] fields MSB-first into bytes, zero-padded at the end. */
function bits(...fields: [number, number][]): Buffer {
  const s = fields.map(([v, w]) => v.toString(2).padStart(w, "0")).join("");
  expect(fields.every(([v, w]) => v < 2 ** w)).toBe(true);
  const padded = s.padEnd(Math.ceil(s.length / 8) * 8, "0");
  return Buffer.from(padded.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
}

const avc = { raw: Buffer.from([1, 0x64, 0, 0x1f, 0xff, 0xe1]) };
const cs = (asc: Buffer): string => codecString(avc, parseAudioSpecificConfig(asc)).split(",")[1]!;

// Field helpers (ISO/IEC 14496-3 1.6.2.1 / 4.4.1). [value, width]:
const AOT = (t: number): [number, number] => [t, 5];
const FREQ = (i: number): [number, number] => [i, 4]; // 3 = 48000, 4 = 44100, 6 = 24000
const CH = (c: number): [number, number] => [c, 4];
const GA = (frameLength = 0): [number, number][] => [[frameLength, 1], [0, 1], [0, 1]]; // frameLengthFlag, dependsOnCoreCoder, extensionFlag
const SYNC_SBR: [number, number][] = [[0x2b7, 11], AOT(5)]; // syncExtensionType, extensionAudioObjectType = SBR
const SYNC_PS: [number, number] = [0x548, 11];

describe("V4: AudioSpecificConfig (R3.15)", () => {
  it("AAC-LC 44.1 kHz stereo: 0x12 0x10, unchanged result", () => {
    // 00010 (AOT 2) 0100 (44100) 0010 (2 ch) 0 (frameLength 1024) 0 (!dependsOnCoreCoder) 0 (!extensionFlag)
    const asc = bits(AOT(2), FREQ(4), CH(2), ...GA());
    expect(asc).toEqual(Buffer.from([0x12, 0x10]));
    expect(parseAudioSpecificConfig(asc)).toMatchObject({
      objectType: 2, coreObjectType: 2, sampleRate: 44100, outputSampleRate: 44100, channelConfig: 2, channels: 2,
      samplesPerFrame: 1024, sbr: false, ps: false,
    });
    expect(cs(asc)).toBe("mp4a.40.2");
  });

  it("hierarchical type 5: core 24 kHz, output 48 kHz, codec mp4a.40.5; no sync extension is searched afterwards", () => {
    // 00101 (AOT 5 = SBR) 0110 (core 24000) 0010 (2 ch) 0011 (extension rate 48000) 00010 (core AOT 2) 000 (GASpecificConfig)
    // then, ignored: 0x2b7 + AOT 5 + sbrPresent 1 + rate 3 + 0x548 + psPresent 1
    const asc = bits(AOT(5), FREQ(6), CH(2), FREQ(3), AOT(2), ...GA(), ...SYNC_SBR, [1, 1], FREQ(3), SYNC_PS, [1, 1]);
    expect(parseAudioSpecificConfig(asc)).toMatchObject({
      objectType: 5, coreObjectType: 2, sampleRate: 24000, outputSampleRate: 48000, channelConfig: 2, channels: 2,
      samplesPerFrame: 1024, sbr: true, ps: false,
    });
    expect(cs(asc)).toBe("mp4a.40.5");
  });

  it("hierarchical type 5 with an explicit 24-bit extension rate", () => {
    // 00101 0110 0010 | 1111 + 000000001011101110000000 (48000 = 0x00BB80) | 00010 | 000
    const asc = bits(AOT(5), FREQ(6), CH(2), [15, 4], [48000, 24], AOT(2), ...GA());
    expect(parseAudioSpecificConfig(asc)).toMatchObject({ sampleRate: 24000, outputSampleRate: 48000, sbr: true });
  });

  it("hierarchical type 29 (PS): core 24 kHz mono, output 48 kHz, channels 2, codec mp4a.40.29", () => {
    // 11101 (AOT 29 = PS) 0110 (core 24000) 0001 (1 ch: the mono core) 0011 (48000) 00010 (core AOT 2) 000
    const asc = bits(AOT(29), FREQ(6), CH(1), FREQ(3), AOT(2), ...GA());
    expect(parseAudioSpecificConfig(asc)).toMatchObject({
      objectType: 29, coreObjectType: 2, sampleRate: 24000, outputSampleRate: 48000, channelConfig: 1, channels: 2,
      samplesPerFrame: 1024, sbr: true, ps: true,
    });
    expect(cs(asc)).toBe("mp4a.40.29");
  });

  it("backward-compatible 0x2b7 SBR: AAC-LC 24 kHz core, extension rate 48 kHz, codec mp4a.40.5", () => {
    // 00010 0110 0010 000 | 01010110111 (0x2b7) 00101 (extension AOT 5) 1 (sbrPresentFlag) 0011 (48000)
    const asc = bits(AOT(2), FREQ(6), CH(2), ...GA(), ...SYNC_SBR, [1, 1], FREQ(3));
    expect(parseAudioSpecificConfig(asc)).toMatchObject({
      objectType: 2, sampleRate: 24000, outputSampleRate: 48000, channels: 2, samplesPerFrame: 1024, sbr: true, ps: false,
    });
    expect(cs(asc)).toBe("mp4a.40.5");
  });

  it("0x2b7 with sbrPresentFlag = 0: plain AAC-LC", () => {
    const asc = bits(AOT(2), FREQ(4), CH(2), ...GA(), ...SYNC_SBR, [0, 1]);
    expect(parseAudioSpecificConfig(asc)).toMatchObject({ sampleRate: 44100, outputSampleRate: 44100, sbr: false, ps: false });
    expect(cs(asc)).toBe("mp4a.40.2");
  });

  it("an unknown sync extension type is ignored", () => {
    const asc = bits(AOT(2), FREQ(4), CH(2), ...GA(), [0x123, 11], AOT(5), [1, 1], FREQ(3));
    expect(parseAudioSpecificConfig(asc)).toMatchObject({ outputSampleRate: 44100, sbr: false });
  });

  it("0x2b7 SBR + 0x548 PS: mono core, channels 2, codec mp4a.40.29", () => {
    // 00010 0110 0001 000 | 0x2b7 00101 1 0011 | 10101001000 (0x548) 1 (psPresentFlag)
    const asc = bits(AOT(2), FREQ(6), CH(1), ...GA(), ...SYNC_SBR, [1, 1], FREQ(3), SYNC_PS, [1, 1]);
    expect(parseAudioSpecificConfig(asc)).toMatchObject({
      sampleRate: 24000, outputSampleRate: 48000, channelConfig: 1, channels: 2, sbr: true, ps: true,
    });
    expect(cs(asc)).toBe("mp4a.40.29");
  });

  it("0x548 with psPresentFlag = 0 keeps the channel configuration", () => {
    const asc = bits(AOT(2), FREQ(6), CH(1), ...GA(), ...SYNC_SBR, [1, 1], FREQ(3), SYNC_PS, [0, 1]);
    expect(parseAudioSpecificConfig(asc)).toMatchObject({ channels: 1, sbr: true, ps: false });
    expect(cs(asc)).toBe("mp4a.40.5");
  });

  describe("only 12-15 bits left for 0x548", () => {
    // dependsOnCoreCoder = 1 (+14 bits coreCoderDelay) and extensionFlag = 1 (+1 bit extensionFlag3 for AAC-LC) pad
    // the fixed part so that the bytes end right after psPresentFlag (12 bits) or one bit later (13 bits).
    const ga = (extFlag: number): [number, number][] => [[0, 1], [1, 1], [0x1234, 14], [extFlag, 1], ...(extFlag ? ([[0, 1]] as [number, number][]) : [])];
    const head = (extFlag: number): [number, number][] => [AOT(2), FREQ(6), CH(1), ...ga(extFlag), ...SYNC_SBR, [1, 1], FREQ(3)];

    it("exactly 12 bits left (0x548 + psPresentFlag) -> PS", () => {
      // 5+4+4 + (1+1+14+1+1) + 11+5+1+4 = 52 bits, + 12 = 64 bits: 12 bits remain after the extension rate
      const asc = bits(...head(1), SYNC_PS, [1, 1]);
      expect(asc.length * 8 - 12).toBe(52);
      expect(parseAudioSpecificConfig(asc)).toMatchObject({ sbr: true, ps: true, channels: 2, outputSampleRate: 48000 });
    });

    it("13 bits left (one padding bit) -> PS", () => {
      // 5+4+4 + (1+1+14+1) + 11+5+1+4 = 51 bits, + 12 = 63 bits, padded to 64: 13 bits remain
      const asc = bits(...head(0), SYNC_PS, [1, 1]);
      expect(asc.length * 8 - 13).toBe(51);
      expect(parseAudioSpecificConfig(asc)).toMatchObject({ sbr: true, ps: true, channels: 2 });
    });

    it("11 bits left (no room for psPresentFlag) -> no PS", () => {
      // 37 bits + 11 = 48 bits
      const asc = bits(AOT(2), FREQ(6), CH(1), ...GA(), ...SYNC_SBR, [1, 1], FREQ(3), SYNC_PS);
      expect(asc.length * 8 - 11).toBe(37);
      expect(parseAudioSpecificConfig(asc)).toMatchObject({ sbr: true, ps: false, channels: 1 });
    });

    it("12 bits left but not 0x548 -> no PS", () => {
      const asc = bits(...head(1), [0x549, 11], [1, 1]);
      expect(parseAudioSpecificConfig(asc)).toMatchObject({ sbr: true, ps: false, channels: 1 });
    });
  });

  it("frameLengthFlag = 1: 960 samples per frame, rate stays the core rate", () => {
    // 00010 0011 0010 1 (frameLengthFlag) 0 0
    const asc = bits(AOT(2), FREQ(3), CH(2), ...GA(1));
    expect(parseAudioSpecificConfig(asc)).toMatchObject({ sampleRate: 48000, outputSampleRate: 48000, channels: 2, samplesPerFrame: 960 });
    expect(cs(asc)).toBe("mp4a.40.2");
  });

  it("frameLengthFlag = 1 inside a hierarchical config", () => {
    const asc = bits(AOT(5), FREQ(6), CH(2), FREQ(3), AOT(2), ...GA(1));
    expect(parseAudioSpecificConfig(asc)).toMatchObject({ samplesPerFrame: 960, sbr: true, sampleRate: 24000, outputSampleRate: 48000 });
  });

  it("dependsOnCoreCoder = 1: coreCoderDelay (14 bits) is consumed, so a following SBR extension is still found", () => {
    // 00010 0011 0010 0 1 (dependsOnCoreCoder) 00010010001101 (coreCoderDelay) 0 | 0x2b7 00101 1 0011
    const asc = bits(AOT(2), FREQ(3), CH(2), [0, 1], [1, 1], [0x48d, 14], [0, 1], ...SYNC_SBR, [1, 1], FREQ(3));
    expect(parseAudioSpecificConfig(asc)).toMatchObject({ sampleRate: 48000, outputSampleRate: 48000, sbr: true, samplesPerFrame: 1024 });
  });

  it("channel configuration 0 (PCE): channels fall back to 2 and extensions are not searched", () => {
    // 00010 0100 0000 000 | bytes that would be a valid 0x2b7 SBR + rate 48000, but are PCE data here
    const asc = bits(AOT(2), FREQ(4), CH(0), ...GA(), ...SYNC_SBR, [1, 1], FREQ(3));
    expect(parseAudioSpecificConfig(asc)).toMatchObject({
      sampleRate: 44100, outputSampleRate: 44100, channelConfig: 0, channels: 2, sbr: false, ps: false,
    });
    expect(cs(asc)).toBe("mp4a.40.2");
  });

  it("channel configuration table", () => {
    const ch = (c: number): number => parseAudioSpecificConfig(bits(AOT(2), FREQ(4), CH(c), ...GA())).channels;
    expect([1, 2, 3, 4, 5, 6, 7].map(ch)).toEqual([1, 2, 3, 4, 5, 6, 8]);
  });

  it("escaped non-GA object type: 11111 001010 (32 + 10 = 42), 44.1 kHz, 2 channels", () => {
    const asc = bits([31, 5], [10, 6], FREQ(4), CH(2));
    expect(asc).toEqual(Buffer.from([0xf9, 0x48, 0x40]));
    expect(parseAudioSpecificConfig(asc)).toMatchObject({
      objectType: 42, sampleRate: 44100, outputSampleRate: 44100, channels: 2, samplesPerFrame: 1024, sbr: false, ps: false,
    });
    expect(cs(asc)).toBe("mp4a.40.42");
  });

  it("AAC scalable (type 6): layerNr is consumed; no SBR search for non-LC core", () => {
    const asc = bits(AOT(6), FREQ(4), CH(2), ...GA(), [0, 3], ...SYNC_SBR, [1, 1], FREQ(3));
    expect(parseAudioSpecificConfig(asc)).toMatchObject({ objectType: 6, sbr: false, outputSampleRate: 44100 });
    expect(cs(asc)).toBe("mp4a.40.6");
  });

  it("explicit 24-bit core rate", () => {
    const asc = bits(AOT(2), [15, 4], [44100, 24], CH(2), ...GA());
    expect(parseAudioSpecificConfig(asc)).toMatchObject({ sampleRate: 44100, outputSampleRate: 44100, channels: 2 });
  });

  describe("malformed -> MediaError(malformed_tag)", () => {
    const bad = (b: Buffer): void => {
      expect(() => parseAudioSpecificConfig(b)).toThrowError(expect.objectContaining({ detail: "malformed_tag" }) as Error);
    };
    it("too short", () => {
      bad(Buffer.alloc(0));
      bad(Buffer.from([0x12]));
    });
    it("reserved / invalid sampling frequency index (13, 14)", () => {
      bad(bits(AOT(2), FREQ(13), CH(2), ...GA()));
      bad(bits(AOT(2), FREQ(14), CH(2), ...GA()));
    });
    it("invalid extension rate index in a hierarchical config", () => {
      bad(bits(AOT(5), FREQ(6), CH(2), FREQ(13), AOT(2), ...GA()));
    });
    it("explicit rate 0", () => {
      bad(bits(AOT(2), [15, 4], [0, 24], CH(2), ...GA()));
    });
    it("truncated hierarchical config", () => {
      bad(bits(AOT(5), FREQ(6), CH(2), [3, 3]));
    });
    it("truncated coreCoderDelay", () => {
      bad(bits(AOT(2), FREQ(4), CH(2), [0, 1], [1, 1], [0, 2]));
    });
    it("truncated sync extension rate", () => {
      bad(bits(AOT(2), FREQ(4), CH(2), ...GA(), ...SYNC_SBR, [1, 1], [15, 4], [0, 8]));
    });
    it("invalid sync extension rate index", () => {
      bad(bits(AOT(2), FREQ(4), CH(2), ...GA(), ...SYNC_SBR, [1, 1], FREQ(14)));
    });
  });
});

/** Walks ISO BMFF boxes: returns the payload range of the first box of `type` within [start, end). */
function findBox(buf: Buffer, type: string, start = 0, end = buf.length, skip = 0): { start: number; end: number } {
  let seen = 0;
  for (let p = start; p + 8 <= end; ) {
    const size = buf.readUInt32BE(p);
    if (buf.toString("latin1", p + 4, p + 8) === type && seen++ === skip) return { start: p + 8, end: p + size };
    p += size;
  }
  throw new Error(`box ${type} not found`);
}

describe("V4: buildInit with HE-AAC v2 (24 -> 48 kHz, PS)", () => {
  const video = { raw: Buffer.from([1, 0x64, 0, 0x1f, 0xff, 0xe1]), width: 320, height: 240, nalLengthSize: 4 };
  const build = (asc: Buffer): { channels: number; mp4aRate: number; mdhdTimescale: number; init: Buffer } => {
    const init = buildInit(video, parseAudioSpecificConfig(asc));
    const moov = findBox(init, "moov");
    const trak = findBox(init, "trak", moov.start, moov.end, 1); // audio track
    const mdia = findBox(init, "mdia", trak.start, trak.end);
    const mdhd = findBox(init, "mdhd", mdia.start, mdia.end);
    const minf = findBox(init, "minf", mdia.start, mdia.end);
    const stbl = findBox(init, "stbl", minf.start, minf.end);
    const stsd = findBox(init, "stsd", stbl.start, stbl.end);
    const mp4a = findBox(init, "mp4a", stsd.start + 8, stsd.end);
    return {
      channels: init.readUInt16BE(mp4a.start + 16),
      mp4aRate: init.readUInt32BE(mp4a.start + 24) >>> 16,
      mdhdTimescale: init.readUInt32BE(mdhd.start + 12),
      init,
    };
  };

  it("mp4a channel count = 2 (PS), mp4a rate and mdhd timescale = core rate 24000", () => {
    const asc = bits(AOT(29), FREQ(6), CH(1), FREQ(3), AOT(2), ...GA());
    const r = build(asc);
    expect(r.channels).toBe(2);
    expect(r.mp4aRate).toBe(24000);
    expect(r.mdhdTimescale).toBe(24000);
    expect(r.init.includes(asc)).toBe(true); // esds still carries the raw ASC
  });

  it("backward-compatible SBR config: core rate in mdhd, mono stays mono", () => {
    const r = build(bits(AOT(2), FREQ(6), CH(1), ...GA(), ...SYNC_SBR, [1, 1], FREQ(3)));
    expect(r).toMatchObject({ channels: 1, mp4aRate: 24000, mdhdTimescale: 24000 });
  });

  it("AAC-LC 44.1 kHz stereo: unchanged", () => {
    expect(build(Buffer.from([0x12, 0x10]))).toMatchObject({ channels: 2, mp4aRate: 44100, mdhdTimescale: 44100 });
  });
});
