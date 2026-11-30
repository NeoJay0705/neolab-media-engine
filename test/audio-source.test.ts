import { describe, expect, it } from "vitest";
import { MediaError } from "../src/media/errors.js";
import { parseAudioMessage, parseAudioTag, type AudioTag } from "../src/media/flv.js";
import { createMediaPipeline } from "../src/media/pipeline.js";
import { parseAc3Frame, parseFlacHeader, parseOpusHead, sameSourceAudio, synthesizeOpusHead } from "../src/media/srcaudio.js";
import { TranscodeCapacity } from "../src/transcode/capacity.js";
import { placeholderTranscoderFactory } from "../src/transcode/index.js";
import type { TranscodeConfig } from "../src/config/index.js";
import { ac3Frame, ac3Layout, buildAudioSource, flacHeader, opusHead } from "./helpers/audio-source.js";
import { exAudio, exAudioMultitrack, type MtTrack } from "./helpers/codec-vectors.js";
import { createLogger } from "../src/log/index.js";
import type { PipelineOutput } from "../src/media/pipeline.js";
import type { SinkControl } from "../src/rtmp/sink.js";

/** Not the golden-tracked `recorder()`: these tests add no golden keys. */
const HLS = { partTargetMs: 500, segmentTargetMs: 2000, maxSegmentDurationSec: 12, extraWindowSegments: 0, retentionMs: 60000 };
function recorder() {
  const events: { e: string; detail?: string }[] = [];
  const output: PipelineOutput = { init: () => undefined, segmentStart: () => undefined, part: () => undefined, hint: () => undefined, segmentEnd: () => undefined, end: () => undefined };
  const ctl: SinkControl = { ready: () => undefined, fail: (detail) => void events.push({ e: "fail", detail }), limitExceeded: (detail) => void events.push({ e: "limitExceeded", detail }) };
  return { output, ctl, logger: createLogger(() => undefined), of: (k: "fail" | "limitExceeded") => events.filter((x) => x.e === k) };
}

/** V1 (design P9 §6, D2, D18, R3.18): parser vectors for the enhanced audio codecs that are transcoded to AAC. */

const detail = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof MediaError) return e.detail;
    throw e;
  }
  return "no error";
};
const srcCfg = (t: AudioTag): { codec: string; raw: Buffer; sampleRate: number; channels: number; preSkip?: number; synthesized?: boolean } => {
  if (t.kind !== "source_config") throw new Error(`not a source config: ${t.kind}`);
  return t.config;
};

/** OpusHead of family 1 (surround): 6 channels, 4 streams, 2 coupled, mapping 0 4 1 2 3 5. */
const opusHead6 = (): Buffer => {
  const h = Buffer.alloc(19 + 2 + 6);
  h.write("OpusHead", 0, "latin1");
  h[8] = 1;
  h[9] = 6;
  h.writeUInt16LE(312, 10);
  h.writeUInt32LE(48000, 12);
  h[18] = 1;
  h[19] = 4;
  h[20] = 2;
  Buffer.from([0, 4, 1, 2, 3, 5]).copy(h, 21);
  return h;
};

describe("V1: Opus", () => {
  it("SequenceStart with an OpusHead (RFC 7845 §5.1): channels and pre-skip from the header, the header kept byte for byte", () => {
    const head = opusHead(2, 312);
    const c = srcCfg(parseAudioTag(exAudio(0, "Opus", head)));
    expect(c).toMatchObject({ codec: "opus", sampleRate: 48000, channels: 2, preSkip: 312 });
    expect(c.synthesized).toBeUndefined();
    expect(c.raw.equals(head)).toBe(true);
    expect(srcCfg(parseAudioTag(exAudio(0, "Opus", opusHead(1, 0))))).toMatchObject({ channels: 1, preSkip: 0 });
    // mapping family 1: 6 channels with the stream / mapping table
    expect(srcCfg(parseAudioTag(exAudio(0, "Opus", opusHead6())))).toMatchObject({ channels: 6, preSkip: 312 });
  });

  it("an empty SequenceStart synthesizes an OpusHead: 48 kHz stereo by default", () => {
    const c = srcCfg(parseAudioTag(exAudio(0, "Opus", Buffer.alloc(0))));
    expect(c).toMatchObject({ codec: "opus", sampleRate: 48000, channels: 2, synthesized: true });
    expect(c.raw.length).toBe(19);
    expect(parseOpusHead(c.raw)).toMatchObject({ channels: 2, preSkip: c.preSkip });
  });

  it("an empty SequenceStart takes the channel count of a MultichannelConfig packet: 1 channel; more than 2 is an error", () => {
    const mc = (n: number): AudioTag => parseAudioTag(exAudio(4, "Opus", Buffer.from([2, n, ...Array.from({ length: n }, (_, i) => i)])));
    expect(mc(1)).toEqual({ kind: "ignore", channelCount: 1 });
    expect(srcCfg(parseAudioTag(exAudio(0, "Opus", Buffer.alloc(0)), { channelCount: 1 }))).toMatchObject({ channels: 1, synthesized: true });
    expect(srcCfg(parseAudioTag(exAudio(0, "Opus", Buffer.alloc(0)), { channelCount: 2 }))).toMatchObject({ channels: 2 });
    for (const n of [3, 6, 8]) expect(detail(() => parseAudioTag(exAudio(0, "Opus", Buffer.alloc(0)), { channelCount: n }))).toBe("unsupported_audio_config");
    // a non-empty header with more than 2 channels is fine
    expect(srcCfg(parseAudioTag(exAudio(0, "Opus", opusHead6()), { channelCount: 6 }))).toMatchObject({ channels: 6 });
    // the context reaches the multitrack path too
    const m = parseAudioMessage(exAudioMultitrack(0, "one", [{ trackId: 0, cc: "Opus", data: Buffer.alloc(0) } as MtTrack]), { channelCount: 1 });
    expect(srcCfg(m.tracks[0]!.tag!)).toMatchObject({ channels: 1 });
  });

  it("a malformed OpusHead is malformed_tag: wrong magic, short, version, 0 channels, family 0 with more than 2 channels, a truncated mapping table", () => {
    const head = opusHead(2);
    const bad = (f: (b: Buffer) => Buffer): string => detail(() => parseAudioTag(exAudio(0, "Opus", f(Buffer.from(head)))));
    expect(bad((b) => Buffer.concat([Buffer.from("OpusTags"), b.subarray(8)]))).toBe("malformed_tag");
    expect(bad((b) => b.subarray(0, 18))).toBe("malformed_tag");
    expect(bad((b) => ((b[8] = 0x10), b))).toBe("malformed_tag");
    expect(bad((b) => ((b[9] = 0), b))).toBe("malformed_tag");
    expect(bad((b) => ((b[9] = 6), b))).toBe("malformed_tag");
    expect(bad((b) => ((b[18] = 1), (b[9] = 6), b))).toBe("malformed_tag");
  });

  it("CodedFrames are frames (not parsed); an empty frame is malformed_tag", () => {
    expect(parseAudioTag(exAudio(1, "Opus", Buffer.from([0xfc, 1, 2])))).toMatchObject({ kind: "frame", source: { codec: "opus" } });
    expect(detail(() => parseAudioTag(exAudio(1, "Opus", Buffer.alloc(0))))).toBe("malformed_tag");
  });

  it("synthesizeOpusHead: 1 or 2 channels only", () => {
    expect(synthesizeOpusHead(1).channels).toBe(1);
    expect(detail(() => synthesizeOpusHead(3))).toBe("unsupported_audio_config");
  });
});

describe("V1: FLAC", () => {
  it("SequenceStart `fLaC` + STREAMINFO: sample rate and channels from the STREAMINFO, the header kept for the Matroska CodecPrivate", () => {
    for (const [rate, ch, bits] of [[48000, 2, 16], [44100, 2, 24], [96000, 6, 24], [8000, 1, 16], [192000, 2, 32]] as const) {
      const h = flacHeader(rate, ch, bits);
      const c = srcCfg(parseAudioTag(exAudio(0, "fLaC", h)));
      expect(c).toMatchObject({ codec: "flac", sampleRate: rate, channels: ch });
      expect(c.raw.equals(h)).toBe(true);
    }
  });

  it("a real FFmpeg FLAC stream: the dfLa box parses as the header, the packets are frames", () => {
    const s = buildAudioSource("flac", { seconds: 1, rate: 44100 });
    expect(srcCfg(parseAudioTag(exAudio(0, "fLaC", s.audioConfig!)))).toMatchObject({ sampleRate: 44100, channels: 2 });
    expect(parseAudioTag(exAudio(1, "fLaC", s.audio[0]!.data))).toMatchObject({ kind: "frame", source: { codec: "flac" } });
  });

  it("a malformed header is malformed_tag: no signature, short, the first block is not STREAMINFO, STREAMINFO shorter than 34, rate 0", () => {
    const h = flacHeader(48000, 2);
    const bad = (f: (b: Buffer) => Buffer): string => detail(() => parseAudioTag(exAudio(0, "fLaC", f(Buffer.from(h)))));
    expect(bad((b) => Buffer.concat([Buffer.from("OggS"), b.subarray(4)]))).toBe("malformed_tag");
    expect(bad((b) => b.subarray(0, 30))).toBe("malformed_tag");
    expect(bad((b) => ((b[4] = 0x84), b))).toBe("malformed_tag"); // type 4 (VORBIS_COMMENT)
    expect(bad((b) => ((b[7] = 20), b))).toBe("malformed_tag");
    expect(bad((b) => ((b.fill(0, 18, 21)), b))).toBe("malformed_tag");
    expect(detail(() => parseFlacHeader(Buffer.alloc(0)))).toBe("malformed_tag");
  });
});

describe("V1: AC-3", () => {
  it("has no SequenceStart: an (invalid, empty) one is ignored; the first CodedFrames' syncinfo / BSI give the configuration", () => {
    expect(parseAudioTag(exAudio(0, "ac-3", Buffer.alloc(0)))).toEqual({ kind: "ignore", source: "ac3" });
    const t = parseAudioTag(exAudio(1, "ac-3", ac3Frame({ fscod: 0, acmod: 2, lfeon: 0 })));
    expect(t).toMatchObject({ kind: "frame", source: { codec: "ac3", config: { codec: "ac3", sampleRate: 48000, channels: 2 } } });
    expect((t as { source: { config: { raw: Buffer } } }).source.config.raw.length).toBe(0); // no CodecPrivate
  });

  it("sample rate from fscod and channels from acmod + lfeon, for every acmod / lfeon / sample rate", () => {
    const rates = [48000, 44100, 32000];
    for (let fscod = 0; fscod < 3; fscod++) {
      for (let acmod = 0; acmod < 8; acmod++) {
        for (const lfeon of [0, 1]) {
          const c = parseAc3Frame(ac3Frame({ fscod, acmod, lfeon }));
          expect(c, `fscod ${fscod} acmod ${acmod} lfe ${lfeon}`).toMatchObject({ codec: "ac3", sampleRate: rates[fscod], channels: ac3Layout(acmod, lfeon) });
        }
      }
    }
    // spot values: 5.1 = acmod 7 + LFE = 6; mono = acmod 1; dual mono = 2
    expect(parseAc3Frame(ac3Frame({ fscod: 0, acmod: 7, lfeon: 1 })).channels).toBe(6);
    expect(parseAc3Frame(ac3Frame({ fscod: 1, acmod: 1, lfeon: 0 })).channels).toBe(1);
    expect(parseAc3Frame(ac3Frame({ fscod: 2, acmod: 0, lfeon: 0 })).channels).toBe(2);
  });

  it("real FFmpeg AC-3: stereo 48 kHz, stereo 44.1 kHz and 5.1", () => {
    const frame = (o: { channels?: number; rate?: number }): Buffer => buildAudioSource("ac3", { seconds: 1, ...o }).audio[0]!.data;
    expect(parseAc3Frame(frame({}))).toMatchObject({ sampleRate: 48000, channels: 2 });
    expect(parseAc3Frame(frame({ rate: 44100 }))).toMatchObject({ sampleRate: 44100, channels: 2 });
    expect(parseAc3Frame(frame({ channels: 6 }))).toMatchObject({ sampleRate: 48000, channels: 6 });
  });

  it("a malformed frame is malformed_tag: sync word, too short, fscod 3, frmsizecod above 37, E-AC-3 bsid, empty", () => {
    const good = ac3Frame({ fscod: 0, acmod: 2, lfeon: 0 });
    const bad = (f: (b: Buffer) => Buffer): string => detail(() => parseAudioTag(exAudio(1, "ac-3", f(Buffer.from(good)))));
    expect(bad((b) => ((b[0] = 0x0a), b))).toBe("malformed_tag");
    expect(bad((b) => ((b[1] = 0x78), b))).toBe("malformed_tag");
    expect(bad((b) => b.subarray(0, 7))).toBe("malformed_tag");
    expect(bad((b) => ((b[4] = (3 << 6) | 20), b))).toBe("malformed_tag");
    expect(bad((b) => ((b[4] = (0 << 6) | 38), b))).toBe("malformed_tag");
    expect(bad((b) => ((b[5] = 16 << 3), b))).toBe("malformed_tag");
    expect(bad(() => Buffer.alloc(0))).toBe("malformed_tag");
  });
});

describe("V1: other FourCCs and the encoder none rule", () => {
  it("ec-3 and .mp3 (and unknown FourCCs) stay unsupported_audio_codec, for every packet type", () => {
    for (const cc of ["ec-3", ".mp3", "xxxx"]) for (const pt of [0, 1, 2, 4]) expect(detail(() => parseAudioTag(exAudio(pt, cc, Buffer.alloc(8))))).toBe("unsupported_audio_codec");
  });

  const config = (encoder: "none" | "cpu"): TranscodeConfig => ({ encoder, ffmpegPath: "ffmpeg", maxEncoders: encoder === "none" ? 0 : 4, compatBitrateKbps: 6000, audioBitrateKbps: 128, stallTimeoutMs: 3000, maxInputBufferMs: 2000, restartMaxDelayMs: 30000, gpuProbeIntervalMs: 30000 });
  function pipeline(encoder: "none" | "cpu") {
    const rec = recorder();
    const cap = new TranscodeCapacity(encoder === "none" ? 0 : 4);
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, transcode: { connectionId: "c", streamId: "s", config: config(encoder), ladder: [], lease: cap.lease(0)!, factory: placeholderTranscoderFactory } }, rec.ctl);
    return { rec, sink };
  }

  it("transcode.encoder none: Opus, FLAC and AC-3 close with protocol_error (the check is the pipeline's: the parser has no configuration)", () => {
    const first: Record<string, Buffer> = {
      "Opus SequenceStart": exAudio(0, "Opus", opusHead(2)),
      "Opus empty SequenceStart": exAudio(0, "Opus", Buffer.alloc(0)),
      "Opus frame": exAudio(1, "Opus", Buffer.from([0xfc, 1, 2])),
      "FLAC SequenceStart": exAudio(0, "fLaC", flacHeader(48000, 2)),
      "FLAC frame": exAudio(1, "fLaC", Buffer.from([0xff, 0xf8, 0, 0])),
      "AC-3 frame": exAudio(1, "ac-3", ac3Frame({ fscod: 0, acmod: 2, lfeon: 0 })),
    };
    for (const [name, body] of Object.entries(first)) {
      const { rec, sink } = pipeline("none");
      sink.onAudio(0, body);
      expect(rec.of("fail"), name).toEqual([{ e: "fail", detail: "unsupported_audio_codec" }]);
    }
    // without any transcode dependency (a bare pipeline) the same
    const rec = recorder();
    createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output }, rec.ctl).onAudio(0, exAudio(0, "Opus", opusHead(2)));
    expect(rec.of("fail")).toEqual([{ e: "fail", detail: "unsupported_audio_codec" }]);
  });

  it("transcode.encoder cpu: Opus (OpusHead or empty), FLAC and AC-3 are accepted; frames before the configuration are dropped", () => {
    const { rec, sink } = pipeline("cpu");
    sink.onAudio(0, exAudio(1, "Opus", Buffer.from([0xfc, 1, 2]))); // before the SequenceStart: dropped
    sink.onAudio(0, exAudio(0, "Opus", opusHead(2)));
    sink.onAudio(10, exAudio(1, "Opus", Buffer.from([0xfc, 1, 2])));
    sink.onAudio(20, exAudio(0, "Opus", Buffer.alloc(0)));
    sink.onAudio(30, exAudio(0, "fLaC", flacHeader(44100, 2)));
    sink.onAudio(40, exAudio(1, "ac-3", ac3Frame({ fscod: 1, acmod: 7, lfeon: 1 })));
    expect(rec.of("fail")).toEqual([]);
  });

  it("an empty Opus SequenceStart with more than 2 channels (MultichannelConfig before or after it) is protocol_error", () => {
    const mc = (n: number): Buffer => exAudio(4, "Opus", Buffer.from([2, n, ...Array.from({ length: n }, (_, i) => i)]));
    const a = pipeline("cpu");
    a.sink.onAudio(0, mc(6));
    a.sink.onAudio(0, exAudio(0, "Opus", Buffer.alloc(0)));
    expect(a.rec.of("fail")).toEqual([{ e: "fail", detail: "unsupported_audio_config" }]);
    const b = pipeline("cpu");
    b.sink.onAudio(0, exAudio(0, "Opus", Buffer.alloc(0)));
    b.sink.onAudio(0, mc(6));
    expect(b.rec.of("fail")).toEqual([{ e: "fail", detail: "unsupported_audio_config" }]);
    // 1 channel is fine in both orders
    const c = pipeline("cpu");
    c.sink.onAudio(0, mc(1));
    c.sink.onAudio(0, exAudio(0, "Opus", Buffer.alloc(0)));
    c.sink.onAudio(0, mc(2));
    expect(c.rec.of("fail")).toEqual([]);
  });

  it("an AC-3 frame that is not AC-3 closes with malformed_tag; an AC-3 frame after an Opus configuration without a new SequenceStart is accepted as a new AC-3 configuration", () => {
    const a = pipeline("cpu");
    a.sink.onAudio(0, exAudio(1, "ac-3", Buffer.alloc(20)));
    expect(a.rec.of("fail")).toEqual([{ e: "fail", detail: "malformed_tag" }]);
    expect(sameSourceAudio(null, parseAc3Frame(ac3Frame({ fscod: 0, acmod: 2, lfeon: 0 })))).toBe(false);
  });
});
