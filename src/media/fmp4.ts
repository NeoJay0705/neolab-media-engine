import { type AacConfig } from "./aac.js";
import type { VideoCodec, VideoConfig } from "./avc.js";

export const VIDEO_TIMESCALE = 90000;
export const MOVIE_TIMESCALE = 1000;
export const VIDEO_TRACK_ID = 1;
export const AUDIO_TRACK_ID = 2;

export interface VideoSample {
  /** Decode time, 90 kHz ticks. */
  dts: number;
  /** Composition time offset (PTS - DTS), 90 kHz ticks, signed. */
  cts: number;
  /** 90 kHz ticks; filled in by the cutter when known. */
  duration: number;
  data: Buffer;
  keyframe: boolean;
}

export interface AudioSample {
  /** Decode time in audio-timescale (sample rate) ticks. */
  dts: number;
  duration: number;
  data: Buffer;
}

// ---- box helpers ----

function u8(n: number): Buffer {
  return Buffer.from([n & 0xff]);
}
function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}
function u32(...ns: number[]): Buffer {
  const b = Buffer.alloc(4 * ns.length);
  ns.forEach((n, i) => b.writeUInt32BE(n >>> 0, i * 4));
  return b;
}
function i32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
}
function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}
function zeros(n: number): Buffer {
  return Buffer.alloc(n);
}

function box(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
}

function fullBox(type: string, version: number, flags: number, ...payload: Buffer[]): Buffer {
  return box(type, u32(((version & 0xff) << 24) | (flags & 0xffffff)), ...payload);
}

const MATRIX = u32(0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000);

// ---- init segment ----

function descriptor(tag: number, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  const len: number[] = [];
  let n = body.length;
  len.unshift(n & 0x7f);
  while ((n >>= 7) > 0) len.unshift((n & 0x7f) | 0x80);
  return Buffer.concat([u8(tag), Buffer.from(len), body]);
}

function esds(asc: Buffer): Buffer {
  const decSpecific = descriptor(0x05, asc);
  const decConfig = descriptor(
    0x04,
    u8(0x40), // objectTypeIndication: MPEG-4 audio
    u8(0x15), // streamType audio (5 << 2) | upStream 0 | reserved 1
    zeros(3), // bufferSizeDB
    u32(0), // maxBitrate
    u32(0), // avgBitrate
    decSpecific,
  );
  const sl = descriptor(0x06, u8(2));
  return fullBox("esds", 0, 0, descriptor(0x03, u16(AUDIO_TRACK_ID), u8(0), decConfig, sl));
}

function trakCommon(trackId: number, timescale: number, video: boolean, width: number, height: number, stsdEntry: Buffer): Buffer {
  const tkhd = fullBox(
    "tkhd",
    0,
    3, // track_enabled | track_in_movie
    u32(0, 0, trackId, 0, 0),
    zeros(8),
    u16(0), // layer
    u16(0), // alternate_group
    u16(video ? 0 : 0x0100), // volume
    u16(0),
    MATRIX,
    u32(width << 16, height << 16),
  );
  const mdhd = fullBox("mdhd", 0, 0, u32(0, 0, timescale, 0), u16(0x55c4), u16(0));
  const hdlr = fullBox("hdlr", 0, 0, u32(0), Buffer.from(video ? "vide" : "soun", "latin1"), zeros(12), Buffer.from(video ? "VideoHandler\0" : "SoundHandler\0", "latin1"));
  const mediaHeader = video ? fullBox("vmhd", 0, 1, u16(0), zeros(6)) : fullBox("smhd", 0, 0, u16(0), u16(0));
  const dinf = box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1)));
  const stbl = box(
    "stbl",
    fullBox("stsd", 0, 0, u32(1), stsdEntry),
    fullBox("stts", 0, 0, u32(0)),
    fullBox("stsc", 0, 0, u32(0)),
    fullBox("stsz", 0, 0, u32(0, 0)),
    fullBox("stco", 0, 0, u32(0)),
  );
  return box("trak", tkhd, box("mdia", mdhd, hdlr, box("minf", mediaHeader, dinf, stbl)));
}

/** What buildInit needs of a video configuration; `codec` defaults to "avc1". */
export type VideoInit = Pick<VideoConfig, "raw" | "width" | "height"> & { codec?: VideoCodec };

/** Sample entry type and configuration box per codec (ISO/IEC 14496-15, AV1-ISOBMFF). */
const SAMPLE_ENTRY: Readonly<Record<VideoCodec, { entry: string; config: string }>> = {
  avc1: { entry: "avc1", config: "avcC" },
  hvc1: { entry: "hvc1", config: "hvcC" },
  av01: { entry: "av01", config: "av1C" },
};

/** ftyp + moov for one video (track 1: avc1, hvc1 or av01) and one audio (track 2, mp4a) track (design §5.3, P9 D4). */
export function buildInit(video: VideoInit, audio: AacConfig): Buffer {
  const codec = video.codec ?? "avc1";
  const sample = SAMPLE_ENTRY[codec];
  const ftyp = box("ftyp", Buffer.from("iso6", "latin1"), u32(1), Buffer.from(`iso6isom${codec}mp41`, "latin1"));
  const mvhd = fullBox(
    "mvhd",
    0,
    0,
    u32(0, 0, MOVIE_TIMESCALE, 0, 0x00010000),
    u16(0x0100),
    u16(0),
    zeros(8),
    MATRIX,
    zeros(24),
    u32(3),
  );
  const videoEntry = box(
    sample.entry,
    zeros(6),
    u16(1),
    zeros(16),
    u16(video.width),
    u16(video.height),
    u32(0x00480000, 0x00480000, 0),
    u16(1),
    zeros(32),
    u16(0x0018),
    u16(0xffff),
    box(sample.config, video.raw),
  );
  const mp4a = box(
    "mp4a",
    zeros(6),
    u16(1),
    zeros(8),
    u16(audio.channels),
    u16(16),
    u16(0),
    u16(0),
    u32((Math.min(audio.sampleRate, 65535) << 16) >>> 0),
    esds(audio.raw),
  );
  const trex = (id: number): Buffer => fullBox("trex", 0, 0, u32(id, 1, 0, 0, 0));
  const moov = box(
    "moov",
    mvhd,
    trakCommon(VIDEO_TRACK_ID, VIDEO_TIMESCALE, true, video.width, video.height, videoEntry),
    trakCommon(AUDIO_TRACK_ID, audio.sampleRate, false, 0, 0, mp4a),
    box("mvex", trex(VIDEO_TRACK_ID), trex(AUDIO_TRACK_ID)),
  );
  return Buffer.concat([ftyp, moov]);
}

// ---- part (moof + mdat) ----

const SYNC_FLAGS = 0x02000000; // sample_depends_on = 2 (no dependencies)
const NON_SYNC_FLAGS = 0x01010000; // sample_depends_on = 1, sample_is_non_sync_sample

function traf(trackId: number, baseDts: number, dataOffset: number, samples: { duration: number; size: number; flags: number; cts?: number }[]): Buffer {
  const hasCts = samples[0]!.cts !== undefined;
  const tfhd = fullBox("tfhd", 0, 0x020000, u32(trackId)); // default-base-is-moof
  const tfdt = fullBox("tfdt", 1, 0, u64(baseDts));
  // trun flags: data-offset 0x1, duration 0x100, size 0x200, flags 0x400, composition offset 0x800
  const trunFlags = 0x701 | (hasCts ? 0x800 : 0);
  const entries = samples.map((s) => Buffer.concat([u32(s.duration, s.size, s.flags), hasCts ? i32(s.cts!) : Buffer.alloc(0)]));
  const trun = fullBox("trun", 1, trunFlags, u32(samples.length), i32(dataOffset), ...entries);
  return box("traf", tfhd, tfdt, trun);
}

/**
 * Builds one part: moof (mfhd + one traf per non-empty track) + one mdat. Parts concatenate into a valid
 * segment because every traf uses default-base-is-moof.
 */
export function buildPart(sequence: number, video: readonly VideoSample[], audio: readonly AudioSample[]): Buffer {
  const mfhd = fullBox("mfhd", 0, 0, u32(sequence));
  const videoBytes = video.reduce((n, s) => n + s.data.length, 0);
  const make = (videoOffset: number, audioOffset: number): Buffer => {
    const trafs: Buffer[] = [];
    if (video.length > 0) {
      trafs.push(
        traf(
          VIDEO_TRACK_ID,
          video[0]!.dts,
          videoOffset,
          video.map((s) => ({ duration: s.duration, size: s.data.length, flags: s.keyframe ? SYNC_FLAGS : NON_SYNC_FLAGS, cts: s.cts })),
        ),
      );
    }
    if (audio.length > 0) {
      trafs.push(traf(AUDIO_TRACK_ID, audio[0]!.dts, audioOffset, audio.map((s) => ({ duration: s.duration, size: s.data.length, flags: SYNC_FLAGS }))));
    }
    return box("moof", mfhd, ...trafs);
  };
  const moofSize = make(0, 0).length;
  const moof = make(moofSize + 8, moofSize + 8 + videoBytes);
  const mdat = box("mdat", ...video.map((s) => s.data), ...audio.map((s) => s.data));
  return Buffer.concat([moof, mdat]);
}
