import type { VideoCodec } from "../media/avc.js";

/**
 * Live Matroska writer for the FFmpeg input (P9 design D15; the layout was verified by the V11 spike): EBML header, a
 * Segment and Clusters of unknown size (1-byte `0xFF`), Tracks before the first Cluster, a `Timecode` per Cluster and
 * SimpleBlocks in decode order whose timestamp is the PTS in ms. Time unit 1 ms (`TimecodeScale` 1 000 000).
 */

export type MkvAudioCodec = "opus" | "flac" | "ac3";

export interface MkvVideoTrack {
  readonly kind: "video";
  readonly number: number;
  readonly codec: VideoCodec;
  /** avcC / hvcC / av1C record (mandatory for H.264 and HEVC). */
  readonly codecPrivate: Buffer;
  readonly width: number;
  readonly height: number;
  /** The source frame duration, ns (sets the frame rate of FFmpeg's filter graph and encoder). */
  readonly defaultDurationNs: number;
}

/** The audio input track (T8b fills `codecPrivate`: OpusHead / `fLaC` + STREAMINFO block / none for AC-3). */
export interface MkvAudioTrack {
  readonly kind: "audio";
  readonly number: number;
  readonly codec: MkvAudioCodec;
  readonly codecPrivate?: Buffer;
  readonly sampleRate: number;
  readonly channels: number;
  /** Opus only: pre-skip in 48 kHz samples (`CodecDelay`; `SeekPreRoll` is 80 ms). */
  readonly preSkip?: number;
}

export type MkvTrack = MkvVideoTrack | MkvAudioTrack;

const CODEC_ID: Readonly<Record<VideoCodec | MkvAudioCodec, string>> = {
  avc1: "V_MPEG4/ISO/AVC",
  hvc1: "V_MPEGH/ISO/HEVC",
  av01: "V_AV1",
  opus: "A_OPUS",
  flac: "A_FLAC",
  ac3: "A_AC3",
};

/** Element IDs (they include their length marker bits). */
export const ID = {
  EBML: 0x1a45dfa3,
  EBMLVersion: 0x4286,
  EBMLReadVersion: 0x42f7,
  EBMLMaxIDLength: 0x42f2,
  EBMLMaxSizeLength: 0x42f3,
  DocType: 0x4282,
  DocTypeVersion: 0x4287,
  DocTypeReadVersion: 0x4285,
  Segment: 0x18538067,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  MuxingApp: 0x4d80,
  WritingApp: 0x5741,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackUID: 0x73c5,
  TrackType: 0x83,
  FlagLacing: 0x9c,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  DefaultDuration: 0x23e383,
  CodecDelay: 0x56aa,
  SeekPreRoll: 0x56bb,
  Video: 0xe0,
  PixelWidth: 0xb0,
  PixelHeight: 0xba,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  Channels: 0x9f,
  Cluster: 0x1f43b675,
  Timecode: 0xe7,
  SimpleBlock: 0xa3,
} as const;

const UNKNOWN_SIZE = Buffer.from([0xff]);

function idBuf(id: number): Buffer {
  const n = id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1;
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[n - 1 - i] = (id >>> (8 * i)) & 0xff;
  return b;
}

/** EBML variable-length size, minimal length (all-ones is reserved for "unknown"). */
export function sizeBuf(n: number): Buffer {
  let len = 1;
  while (n >= 2 ** (7 * len) - 1) len++;
  const b = Buffer.alloc(len);
  let v = n;
  for (let i = len - 1; i >= 0; i--) {
    b[i] = v % 256;
    v = Math.floor(v / 256);
  }
  b[0]! |= 0x80 >> (len - 1);
  return b;
}

const el = (id: number, payload: Buffer): Buffer => Buffer.concat([idBuf(id), sizeBuf(payload.length), payload]);

function uint(v: number): Buffer {
  let n = 1;
  while (v >= 2 ** (8 * n)) n++;
  const b = Buffer.alloc(n);
  let x = v;
  for (let i = n - 1; i >= 0; i--) {
    b[i] = x % 256;
    x = Math.floor(x / 256);
  }
  return b;
}

const eUint = (id: number, v: number): Buffer => el(id, uint(v));
const eStr = (id: number, s: string): Buffer => el(id, Buffer.from(s, "latin1"));
const eFloat = (id: number, v: number): Buffer => {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(v);
  return el(id, b);
};

/** A new Cluster starts after this much relative time (the block offset is a signed 16 bit ms value). */
const MAX_CLUSTER_SPAN_MS = 30_000;

export class MkvWriter {
  private clusterMs: number | null = null;

  constructor(private readonly tracks: readonly MkvTrack[]) {
    if (tracks.length === 0) throw new Error("mkv: no tracks");
    for (const t of tracks) {
      if (!Number.isInteger(t.number) || t.number < 1 || t.number > 126) throw new Error("mkv: bad track number");
    }
  }

  /** EBML header, the Segment start and the Tracks (written once, first). */
  header(): Buffer {
    const ebml = el(
      ID.EBML,
      Buffer.concat([eUint(ID.EBMLVersion, 1), eUint(ID.EBMLReadVersion, 1), eUint(ID.EBMLMaxIDLength, 4), eUint(ID.EBMLMaxSizeLength, 8), eStr(ID.DocType, "matroska"), eUint(ID.DocTypeVersion, 4), eUint(ID.DocTypeReadVersion, 2)]),
    );
    const info = el(ID.Info, Buffer.concat([eUint(ID.TimecodeScale, 1_000_000), eStr(ID.MuxingApp, "neolab-media-engine"), eStr(ID.WritingApp, "neolab-media-engine")]));
    const entries = this.tracks.map((t) => {
      const p: Buffer[] = [eUint(ID.TrackNumber, t.number), eUint(ID.TrackUID, t.number), eUint(ID.TrackType, t.kind === "video" ? 1 : 2), eUint(ID.FlagLacing, 0), eStr(ID.CodecID, CODEC_ID[t.codec])];
      if (t.codecPrivate !== undefined && t.codecPrivate.length > 0) p.push(el(ID.CodecPrivate, t.codecPrivate));
      if (t.kind === "video") {
        p.push(eUint(ID.DefaultDuration, Math.max(1, Math.round(t.defaultDurationNs))));
        p.push(el(ID.Video, Buffer.concat([eUint(ID.PixelWidth, t.width), eUint(ID.PixelHeight, t.height)])));
      } else {
        if (t.codec === "opus") {
          p.push(eUint(ID.CodecDelay, Math.round(((t.preSkip ?? 0) * 1e9) / 48000)));
          p.push(eUint(ID.SeekPreRoll, 80_000_000));
        }
        p.push(el(ID.Audio, Buffer.concat([eFloat(ID.SamplingFrequency, t.sampleRate), eUint(ID.Channels, t.channels)])));
      }
      return el(ID.TrackEntry, Buffer.concat(p));
    });
    return Buffer.concat([ebml, idBuf(ID.Segment), UNKNOWN_SIZE, info, el(ID.Tracks, Buffer.concat(entries))]);
  }

  /**
   * One SimpleBlock. `ptsMs` is the integer PTS in ms rebased to the session base. `keyframe`: a video IDR (audio: always
   * true). `newCluster`: video keyframes start a new Cluster (the first block of the stream always does).
   */
  block(trackNumber: number, ptsMs: number, keyframe: boolean, data: Buffer, newCluster = false): Buffer {
    if (!Number.isInteger(ptsMs) || ptsMs < 0) throw new Error(`mkv: bad timestamp ${ptsMs}`);
    const out: Buffer[] = [];
    if (this.clusterMs === null || newCluster || ptsMs - this.clusterMs > MAX_CLUSTER_SPAN_MS || this.clusterMs - ptsMs > MAX_CLUSTER_SPAN_MS) {
      this.clusterMs = ptsMs;
      out.push(idBuf(ID.Cluster), UNKNOWN_SIZE, eUint(ID.Timecode, ptsMs));
    }
    const rel = ptsMs - this.clusterMs;
    const hdr = Buffer.concat([sizeBuf(trackNumber), Buffer.from([(rel >> 8) & 0xff, rel & 0xff, keyframe ? 0x80 : 0])]);
    out.push(idBuf(ID.SimpleBlock), sizeBuf(hdr.length + data.length), hdr, data);
    return Buffer.concat(out);
  }
}
