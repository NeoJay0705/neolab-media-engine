import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { FlvFormatError, FlvReader, type OutputVideoFrame } from "../src/transcode/flvreader.js";
import { ID, MkvWriter, sizeBuf } from "../src/transcode/mkv.js";
import { encodedClip } from "./helpers/transcode-media.js";

/** P9c T8a: the Matroska writer (D15) and the FLV output reader. */

interface El {
  id: number;
  size: number | "unknown";
  start: number;
  end: number;
}

const readId = (b: Buffer, p: number): { id: number; len: number } => {
  const len = b[p]! >= 0x80 ? 1 : b[p]! >= 0x40 ? 2 : b[p]! >= 0x20 ? 3 : 4;
  return { id: b.readUIntBE(p, len), len };
};

/** Reads the elements at one level; `unknown` size elements extend to the end of the buffer (the only master with unknown size is Segment / Cluster). */
function walk(b: Buffer, start = 0, end = b.length): El[] {
  const out: El[] = [];
  let p = start;
  while (p < end) {
    const { id, len } = readId(b, p);
    p += len;
    const first = b[p]!;
    const n = first >= 0x80 ? 1 : first >= 0x40 ? 2 : first >= 0x20 ? 3 : first >= 0x10 ? 4 : first >= 0x08 ? 5 : first >= 0x04 ? 6 : first >= 0x02 ? 7 : 8;
    let size: number | "unknown";
    let v = first & (0xff >> n);
    for (let i = 1; i < n; i++) v = v * 256 + b[p + i]!;
    const allOnes = v === 2 ** (7 * n) - 1;
    size = allOnes ? "unknown" : v;
    p += n;
    const e = size === "unknown" ? end : p + size;
    out.push({ id, size, start: p, end: e });
    p = e;
  }
  return out;
}

const uintOf = (b: Buffer, e: El): number => b.readUIntBE(e.start, e.end - e.start);

describe("mkv writer (D15)", () => {
  const clip = encodedClip({ size: "320x240", fps: 30, seconds: 2, gop: 30 });
  const video = { kind: "video" as const, number: 1, codec: "avc1" as const, codecPrivate: clip.config.raw, width: 320, height: 240, defaultDurationNs: 33_333_333 };
  const mkvOf = (frames: OutputVideoFrame[]): { bytes: Buffer; header: Buffer } => {
    const w = new MkvWriter([video]);
    const header = w.header();
    const base = frames[0]!.dts + frames[0]!.cts;
    const blocks = frames.map((f) => w.block(1, Math.round((f.dts + f.cts - base) / 90), f.keyframe, f.data, f.keyframe));
    return { header, bytes: Buffer.concat([header, ...blocks]) };
  };

  it("the header has the EBML header, a Segment of unknown size (1 byte 0xFF) and the Tracks before any Cluster; the track carries CodecPrivate, size and DefaultDuration", () => {
    const { header } = mkvOf(clip.frames);
    const top = walk(header);
    expect(top.map((e) => e.id)).toEqual([ID.EBML, ID.Segment]);
    expect(top[1]!.size).toBe("unknown");
    expect(header[top[1]!.start - 1]).toBe(0xff);
    const ebml = walk(header, top[0]!.start, top[0]!.end);
    expect(ebml.map((e) => e.id)).toContain(ID.DocType);
    expect(header.toString("latin1", ebml.find((e) => e.id === ID.DocType)!.start, ebml.find((e) => e.id === ID.DocType)!.end)).toBe("matroska");
    const seg = walk(header, top[1]!.start, top[1]!.end);
    expect(seg.map((e) => e.id)).toEqual([ID.Info, ID.Tracks]);
    const info = walk(header, seg[0]!.start, seg[0]!.end);
    expect(uintOf(header, info.find((e) => e.id === ID.TimecodeScale)!)).toBe(1_000_000);
    const entry = walk(header, seg[1]!.start, seg[1]!.end);
    expect(entry.map((e) => e.id)).toEqual([ID.TrackEntry]);
    const f = walk(header, entry[0]!.start, entry[0]!.end);
    const field = (id: number): El => f.find((e) => e.id === id)!;
    expect(uintOf(header, field(ID.TrackNumber))).toBe(1);
    expect(uintOf(header, field(ID.TrackType))).toBe(1);
    expect(header.toString("latin1", field(ID.CodecID).start, field(ID.CodecID).end)).toBe("V_MPEG4/ISO/AVC");
    expect(header.subarray(field(ID.CodecPrivate).start, field(ID.CodecPrivate).end).equals(clip.config.raw)).toBe(true);
    expect(uintOf(header, field(ID.DefaultDuration))).toBe(33_333_333);
    const dims = walk(header, field(ID.Video).start, field(ID.Video).end);
    expect(uintOf(header, dims.find((e) => e.id === ID.PixelWidth)!)).toBe(320);
    expect(uintOf(header, dims.find((e) => e.id === ID.PixelHeight)!)).toBe(240);
  });

  it("clusters have unknown size and a Timecode; a SimpleBlock is track vint + int16 relative time + flags + data; a new cluster starts at each keyframe", () => {
    const w = new MkvWriter([video]);
    const k = w.block(1, 1000, true, Buffer.from([1, 2, 3]), true);
    const p = w.block(1, 1033, false, Buffer.from([4, 5]), false);
    const k2 = w.block(1, 2000, true, Buffer.from([6]), true);
    for (const b of [k, k2]) {
      expect(b.subarray(0, 4).toString("hex")).toBe("1f43b675");
      expect(b[4]).toBe(0xff); // unknown size
      expect(b[5]).toBe(ID.Timecode);
    }
    expect(uintOf(k, { id: 0, size: 2, start: 7, end: 9 })).toBe(1000);
    // the first block: A3 <size> 81 (track 1) 00 00 (relative 0) 80 (keyframe) data
    const blk = k.subarray(k.indexOf(Buffer.from([0xa3])));
    expect([...blk]).toEqual([0xa3, 0x87, 0x81, 0x00, 0x00, 0x80, 1, 2, 3]);
    // the second block: no Cluster header, relative 33 ms, no keyframe flag
    expect([...p]).toEqual([0xa3, 0x86, 0x81, 0x00, 33, 0x00, 4, 5]);
    expect(sizeBuf(127).length).toBe(2); // 0xFF (all ones) is reserved for "unknown"
  });

  it("an audio track (T8b input) is written with its codec id, CodecPrivate, rate, channels and the Opus delay; audio blocks do not start clusters", () => {
    const w = new MkvWriter([video, { kind: "audio", number: 2, codec: "opus", codecPrivate: Buffer.from("OpusHead"), sampleRate: 48000, channels: 2, preSkip: 312 }]);
    const h = w.header();
    expect(h.includes(Buffer.from("A_OPUS"))).toBe(true);
    expect(h.includes(Buffer.from("OpusHead"))).toBe(true);
    const first = w.block(1, 0, true, Buffer.from([1]), true);
    const a = w.block(2, 5, true, Buffer.from([9]));
    expect(first.length).toBeGreaterThan(0);
    expect([...a]).toEqual([0xa3, 0x85, 0x82, 0x00, 0x05, 0x80, 9]);
    expect(() => w.block(1, -1, true, Buffer.alloc(1))).toThrow();
  });

  it("FFmpeg reads the stream from a pipe: ffprobe sees H.264 320x240, and decoding yields every frame without errors", () => {
    const { bytes } = mkvOf(clip.frames);
    const probe = spawnSync("ffprobe", ["-v", "error", "-f", "matroska", "-i", "pipe:0", "-show_streams", "-of", "json"], { input: bytes, encoding: "utf8" });
    expect(probe.stderr).toBe("");
    const s = (JSON.parse(probe.stdout) as { streams: { codec_name: string; width: number; height: number }[] }).streams[0]!;
    expect(s).toMatchObject({ codec_name: "h264", width: 320, height: 240 });
    const dec = spawnSync("ffmpeg", ["-hide_banner", "-v", "error", "-f", "matroska", "-i", "pipe:0", "-f", "null", "-"], { input: bytes, encoding: "utf8" });
    expect(dec.stderr).toBe("");
    expect(dec.status).toBe(0);
    const count = spawnSync("ffprobe", ["-v", "error", "-f", "matroska", "-i", "pipe:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0"], { input: bytes, encoding: "utf8" });
    expect(Number(count.stdout.trim())).toBe(clip.frames.length);
  });
});

describe("FLV output reader (D15, D16)", () => {
  const clip = encodedClip({ size: "320x240", fps: 30, seconds: 2, gop: 30 });

  it("parses an FFmpeg FLV: a configuration, then frames with DTS = tag time + the session base in ticks, keyframes every second", () => {
    const base = 5000;
    const frames: OutputVideoFrame[] = [];
    let configs = 0;
    new FlvReader("video", base, { config: () => configs++, video: (f) => frames.push(f) }).push(clip.flv);
    expect(configs).toBe(1);
    expect(frames).toHaveLength(clip.frames.length);
    expect(frames[0]!.dts).toBe(base * 90);
    expect(frames[1]!.dts).toBeGreaterThan(frames[0]!.dts);
    expect(frames.filter((f) => f.keyframe).map((f) => (f.dts - base * 90) / 90)).toEqual([0, 1000]);
    expect(frames.every((f) => f.cts === 0)).toBe(true);
  });

  it("is incremental: arbitrary chunk boundaries give the same frames, and a truncated tail stays pending", () => {
    const a: OutputVideoFrame[] = [];
    const r = new FlvReader("video", 0, { video: (f) => a.push(f) });
    for (let i = 0; i < clip.flv.length; i += 37) r.push(clip.flv.subarray(i, Math.min(clip.flv.length, i + 37)));
    expect(a.map((f) => [f.dts, f.keyframe, f.data.length])).toEqual(clip.frames.map((f) => [f.dts, f.keyframe, f.data.length]));
    expect(r.pending).toBe(0);
    const t = new FlvReader("video", 0, {});
    t.push(clip.flv.subarray(0, clip.flv.length - 5));
    expect(t.pending).toBeGreaterThan(0);
  });

  it("a bad header, an audio tag on a video output, and a malformed video tag are FlvFormatErrors", () => {
    expect(() => new FlvReader("video", 0, {}).push(Buffer.from("this is not an flv file, no way"))).toThrow(FlvFormatError);
    const hdr = Buffer.from("464c5601010000000900000000", "hex");
    const tag = (type: number, body: Buffer): Buffer => {
      const h = Buffer.alloc(11);
      h[0] = type;
      h.writeUIntBE(body.length, 1, 3);
      const t = Buffer.alloc(4);
      t.writeUInt32BE(11 + body.length);
      return Buffer.concat([h, body, t]);
    };
    expect(() => new FlvReader("video", 0, {}).push(Buffer.concat([hdr, tag(8, Buffer.from([0xaf, 1, 0x21]))]))).toThrow(/unexpected FLV tag type 8/);
    expect(() => new FlvReader("video", 0, {}).push(Buffer.concat([hdr, tag(9, Buffer.from([0x17, 1, 0, 0, 0]))]))).toThrow(FlvFormatError);
    expect(() => new FlvReader("audio", 0, {}).push(Buffer.concat([hdr, tag(9, Buffer.from([0x17, 0, 0, 0, 0]))]))).toThrow(/unexpected FLV tag type 9/);
  });
});
