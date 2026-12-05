import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { encode } from "../../src/rtmp/amf0.js";
import { audioSourceMessages, buildAudioSource } from "../helpers/audio-source.js";
import { exAudio, exVideo, modEx, si24 } from "../helpers/codec-vectors.js";
import { type ReplayItem } from "../helpers/ingest-compat.js";
import { readFlv } from "../helpers/media.js";
import { buildStream, encodeTrack, loadSource, type Source } from "../helpers/multitrack.js";
import { itemsOf, makeFlv, upTo } from "./inputs.js";
import { PARAMS } from "./params.js";

/**
 * Inputs of the M3 passthrough scenarios (rust-port M3-T0a): E-RTMP enhanced tags re-wrapped from FFmpeg-made H.264 + AAC FLV
 * files, E-RTMP multitrack streams built from several FFmpeg encodes (helpers/multitrack.ts), and HEVC / AV1 sources for the
 * close-only scenario. Everything is generated in prepare() from FFmpeg and is deterministic for one DIFF_OUT.
 */

const cache = new Map<string, ReplayItem[]>();
const memo = (k: string, f: () => ReplayItem[]): ReplayItem[] => {
  let v = cache.get(k);
  if (v === undefined) cache.set(k, (v = f()));
  return v;
};

/** TimestampOffsetNano (UI24 ns) carried by the ModEx-wrapped packets: the engine skips it. */
const NANOS = Buffer.from([0x00, 0x03, 0xe7]);

/** An enhanced Metadata packet (video packet type 4: FourCC, then AMF0 name / value pairs). `transfer` 1 = BT.709 (SDR), 16 = PQ, 18 = HLG. */
const colorInfoMetadata = (cc: string, transfer: number, frameType = 0): Buffer =>
  exVideo(frameType, 4, cc, encode("colorInfo", { colorConfig: { bitDepth: 8, colorPrimaries: 1, transferCharacteristics: transfer, matrixCoefficients: 1 } } as never));

/**
 * S11: a 10 s H.264 (no B-frames, GOP 30 at 30 fps) + AAC FLV re-wrapped into enhanced tags: video FourCC `avc1` (SequenceStart,
 * CodedFrames with SI24 = 0, CodedFramesX on every second frame), audio FourCC `mp4a`. Some frames are ModEx-wrapped (video:
 * CodedFrames and CodedFramesX; audio: CodedFrames), and two Metadata packets without HDR (colorInfo transfer 1) are interleaved.
 */
export const S11 = (): ReplayItem[] =>
  memo("s11", () => {
    const tags = readFlv(makeFlv("s11", { size: "640x360", fps: 30, rate: 48000, seconds: 10, gop: 30, channels: 2, bf: 0 }));
    const out: ReplayItem[] = [];
    let v = 0;
    let a = 0;
    for (const t of tags) {
      if (t.type !== 8 && t.type !== 9) continue;
      let body: Buffer | undefined;
      if (t.type === 9) {
        const key = t.body[0]! >> 4 === 1;
        const ft = key ? 1 : 2;
        if (t.body[1] === 0) {
          body = exVideo(1, 0, "avc1", t.body.subarray(5));
          out.push({ at: t.ts, type: 9, ts: t.ts, body });
          out.push({ at: t.ts, type: 9, ts: t.ts, body: colorInfoMetadata("avc1", 1) });
          continue;
        }
        if (t.body[1] !== 1) continue;
        const cts = t.body.readUIntBE(2, 3);
        const nals = t.body.subarray(5);
        const n = v++;
        const useX = cts === 0 && n % 2 === 1;
        const rest = useX ? Buffer.concat([Buffer.from("avc1"), nals]) : Buffer.concat([Buffer.from("avc1"), si24(cts), nals]);
        const pt = useX ? 3 : 1;
        body = n % 7 === 3 || n % 11 === 5 ? modEx(0x80 | (ft << 4), NANOS, pt, rest) : exVideo(ft, pt, "avc1", rest.subarray(4));
        if (n === 150) out.push({ at: t.ts, type: 9, ts: t.ts, body: colorInfoMetadata("avc1", 1, 5) });
      } else {
        if (t.body[1] === 0) body = exAudio(0, "mp4a", t.body.subarray(2));
        else if (t.body[1] === 1) body = a++ % 13 === 5 ? modEx(0x90, NANOS, 1, Buffer.concat([Buffer.from("mp4a"), t.body.subarray(2)])) : exAudio(1, "mp4a", t.body.subarray(2));
        else continue;
      }
      out.push({ at: t.ts, type: t.type as 8 | 9, ts: t.ts, body });
    }
    return out;
  });

// ---- multitrack ----

let mt: { A: Source; B: Source; C: Source; delay: number } | undefined;
/** A 640x360 -bf 2 (track 0), B 320x180 -bf 0 with A's keyframes (aligned track), C 320x180 with shifted keyframes; each 6 s with AAC. */
function sources(): NonNullable<typeof mt> {
  if (mt === undefined) {
    const d = join(PARAMS.out, "inputs");
    mkdirSync(d, { recursive: true });
    encodeTrack(join(d, "mt-A.flv"), { size: "640x360", bf: 2, freq: 440, channels: 2 });
    encodeTrack(join(d, "mt-B.flv"), { size: "320x180", bf: 0, freq: 880, channels: 1 });
    encodeTrack(join(d, "mt-C.flv"), { size: "320x180", bf: 0, freq: 880, channels: 1, keys: "0,1.48,2.48,3.48,4.48,5.48" });
    const A = loadSource(join(d, "mt-A.flv"));
    mt = { A, B: loadSource(join(d, "mt-B.flv")), C: loadSource(join(d, "mt-C.flv")), delay: A.frames[0]!.cts };
  }
  return mt;
}

const asItems = (msgs: ReturnType<typeof buildStream>): ReplayItem[] => msgs.map((m) => ({ at: m.ts, type: m.type, ts: m.ts, body: m.body }));

/** Multitrack with two aligned video tracks (0 = A, 1 = B) and two audio tracks (0 = A, 1 = B: ignored by the engine). `kind`: OneTrack / ManyTracks packets. */
export const multitrackAligned = (kind: "one" | "many"): ReplayItem[] =>
  memo(`s12-${kind}`, () => {
    const { A, B, delay } = sources();
    return asItems(buildStream({ kind, video: [{ id: 0, src: A }, { id: 1, src: B, ctsOffsetMs: delay }], audio: [{ id: 0, src: A }, { id: 1, src: B }] }));
  });

/** Multitrack OneTrack with video track 1 = C (keyframes shifted against track 0): removed at its first misaligned segment. */
export const multitrackMisaligned = (): ReplayItem[] =>
  memo("s13", () => {
    const { A, B, C, delay } = sources();
    return asItems(buildStream({ kind: "one", video: [{ id: 0, src: A }, { id: 1, src: C, ctsOffsetMs: delay }], audio: [{ id: 0, src: A }, { id: 1, src: B }] }));
  });

// ---- close-only sources ----

/** Enhanced `hvc1` video tags to legacy codec id 12 (AVC packet layout; the payloads of CodedFrames already start with SI24). */
const legacyHevc = (items: ReplayItem[]): ReplayItem[] =>
  items.flatMap((i): ReplayItem[] => {
    if (i.type !== 9 || (i.body[0]! & 0x80) === 0) return [i];
    const ft = (i.body[0]! >> 4) & 7;
    const pt = i.body[0]! & 0x0f;
    const hdr = (avcType: number): Buffer => Buffer.from([(ft << 4) | 12, avcType]);
    const payload = i.body.subarray(5);
    if (pt === 0) return [{ ...i, body: Buffer.concat([hdr(0), Buffer.alloc(3), payload]) }];
    if (pt === 1) return [{ ...i, body: Buffer.concat([hdr(1), payload]) }];
    if (pt === 3) return [{ ...i, body: Buffer.concat([hdr(1), Buffer.alloc(3), payload]) }];
    return [];
  });

const flvItems = (path: string): ReplayItem[] => itemsOf(readFlv(path));
const sdr = (name: string, codec: string[]): ReplayItem[] => flvItems(makeFlv(name, { size: "320x240", fps: 30, rate: 48000, seconds: 3, gop: 30, channels: 2, videoCodec: codec }));
const X265 = ["-c:v", "libx265", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-x265-params", "keyint=30:min-keyint=30:log-level=error"];
const SVT = ["-c:v", "libsvtav1", "-pix_fmt", "yuv420p", "-g", "30", "-svtav1-params", "log=0"];

export const S14 = {
  /** HEVC in the legacy FLV layout (codec id 12) with AAC. */
  hevcLegacy: (): ReplayItem[] => memo("s14-hevc-legacy", () => legacyHevc(sdr("s14-hevc", X265))),
  /** Enhanced `hvc1` with AAC. */
  hvc1: (): ReplayItem[] => memo("s14-hvc1", () => sdr("s14-hevc", X265)),
  /** Enhanced `av01` (SVT-AV1) with AAC. */
  av01: (): ReplayItem[] => memo("s14-av01", () => sdr("s14-av01", SVT)),
  /** HDR HEVC (PQ, 10 bit), HDR AV1 (HLG, 10 bit): FFmpeg-made fixtures (video only). */
  hdrHevc: (): ReplayItem[] => memo("s14-hdr-hevc", () => flvItems("test/fixtures/hevc_pq.flv")),
  hdrAv1: (): ReplayItem[] => memo("s14-hdr-av1", () => flvItems("test/fixtures/av1_hlg.flv")),
  /** An E-RTMP H.264 stream (S11's first 2 s) with a Metadata packet whose colorInfo is PQ, after the sequence start. */
  metadataHdr: (): ReplayItem[] =>
    memo("s14-meta-hdr", () => {
      const items = upTo(S11(), 2000);
      const i = items.findIndex((x) => x.type === 9 && (x.body[0]! & 0x0f) === 4);
      const hdr: ReplayItem = { ...items[i]!, body: colorInfoMetadata("avc1", 16) };
      return [...items.slice(0, i), hdr, ...items.slice(i + 1)];
    }),
};

// ---- transcoded scenarios (M3-T0b) ----

/**
 * S15-S18 sources. Keyframe every second (30 fps, GOP 30). S15: H.264 1280x720 + AAC, 10 s. S16: HEVC (enhanced `hvc1`) 640x360 +
 * AAC, 8 s. S17: AV1 (SVT-AV1, enhanced `av01`) 640x360 + AAC, 8 s. S18: H.264 1280x720 (legacy tags) + Opus (enhanced audio
 * `Opus`; FFmpeg 6.1 cannot write it into FLV, so the packets come from an mp4, test/helpers/audio-source.ts), 10 s.
 */
export const T = {
  h264: (): ReplayItem[] => memo("t15-h264", () => flvItems(makeFlv("t15-h264", { size: "1280x720", fps: 30, rate: 48000, seconds: 10, gop: 30, channels: 2, bf: 0 }))),
  hevc: (): ReplayItem[] => memo("t16-hevc", () => flvItems(makeFlv("t16-hevc", { size: "640x360", fps: 30, rate: 48000, seconds: 8, gop: 30, channels: 2, videoCodec: X265 }))),
  av1: (): ReplayItem[] => memo("t17-av1", () => flvItems(makeFlv("t17-av1", { size: "640x360", fps: 30, rate: 48000, seconds: 8, gop: 30, channels: 2, videoCodec: SVT }))),
  opus: (): ReplayItem[] =>
    memo("t18-opus", () => {
      const src = buildAudioSource("opus", { seconds: 10, size: "1280x720", fps: 30, gop: 30, channels: 2, rate: 48000 });
      rmSync(dirname(src.path), { recursive: true, force: true }); // the packets are in memory
      return audioSourceMessages(src).map((m) => ({ at: m.ts, type: m.type, ts: m.ts, body: m.body }));
    }),
};
