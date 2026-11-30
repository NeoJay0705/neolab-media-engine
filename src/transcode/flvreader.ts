import { parseAudioTag, parseVideoTag, type VideoContext } from "../media/flv.js";
import type { AacConfig } from "../media/aac.js";
import type { VideoConfig } from "../media/avc.js";
import { MediaError } from "../media/errors.js";
import { VIDEO_TIMESCALE } from "../media/fmp4.js";

/** One video frame of an output, on the source timeline (90 kHz ticks, the session base added back). */
export interface OutputVideoFrame {
  dts: number;
  cts: number;
  keyframe: boolean;
  data: Buffer;
}

export interface FlvReaderHandlers {
  /** A video configuration (the avcC of the output). */
  config?: (config: VideoConfig) => void;
  video?: (frame: OutputVideoFrame) => void;
  /** T8b: the AAC output of the audio track. `ptsMs` has the session base added back. */
  audioConfig?: (config: AacConfig) => void;
  audio?: (frame: { ptsMs: number; data: Buffer }) => void;
}

/** The output is not an FLV the engine understands (a session failure, D16). */
export class FlvFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlvFormatError";
  }
}

const TAG_AUDIO = 8;
const TAG_VIDEO = 9;
const TAG_SCRIPT = 18;
/** Tags larger than this are not produced by an encoder at these bitrates. */
const MAX_TAG_BYTES = 16 * 1024 * 1024;

/**
 * Incremental FLV reader for one FFmpeg output fd. It parses with the same parsers as the ingest (`parseVideoTag`,
 * `parseAudioTag`) and adds the session base back to every timestamp (D15: the Matroska input is rebased, the FLV output
 * is not).
 */
export class FlvReader {
  private buf: Buffer = Buffer.alloc(0);
  private headerDone = false;
  private videoCtx: VideoContext | undefined;

  /** @param baseMs The session base in ms (the first key frame's PTS). */
  constructor(
    private readonly kind: "video" | "audio",
    private readonly baseMs: number,
    private readonly h: FlvReaderHandlers,
  ) {}

  /** Bytes received that do not yet form a complete tag (nonzero at the end of the output = a truncated FLV). */
  get pending(): number {
    return this.buf.length;
  }

  /** @throws FlvFormatError */
  push(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    let p = 0;
    if (!this.headerDone) {
      if (this.buf.length < 13) return;
      if (this.buf.toString("latin1", 0, 3) !== "FLV" || this.buf[3] !== 1) throw new FlvFormatError("bad FLV header");
      const dataOffset = this.buf.readUInt32BE(5);
      if (dataOffset < 9 || dataOffset > 1024) throw new FlvFormatError("bad FLV header size");
      if (this.buf.length < dataOffset + 4) return;
      p = dataOffset + 4;
      this.headerDone = true;
    }
    for (;;) {
      if (this.buf.length - p < 11) break;
      const size = this.buf.readUIntBE(p + 1, 3);
      if (size > MAX_TAG_BYTES) throw new FlvFormatError(`FLV tag of ${size} bytes`);
      if (this.buf.length - p < 11 + size + 4) break;
      const type = this.buf[p]! & 0x1f;
      const ts = this.buf.readUIntBE(p + 4, 3) + this.buf[p + 7]! * 0x1000000;
      this.tag(type, ts, this.buf.subarray(p + 11, p + 11 + size));
      p += 11 + size + 4;
    }
    this.buf = this.buf.subarray(p);
  }

  private tag(type: number, ts: number, body: Buffer): void {
    if (type === TAG_SCRIPT) return;
    try {
      if (type === TAG_VIDEO && this.kind === "video") {
        const t = parseVideoTag(body, this.videoCtx);
        if (t.kind === "config") {
          this.videoCtx = t.config;
          this.h.config?.(t.config);
        } else if (t.kind === "frame") {
          const dts = (ts + this.baseMs) * VIDEO_TIMESCALE / 1000;
          this.h.video?.({ dts, cts: (t.cts * VIDEO_TIMESCALE) / 1000, keyframe: t.keyframe, data: t.data });
        }
      } else if (type === TAG_AUDIO && this.kind === "audio") {
        const t = parseAudioTag(body);
        if (t.kind === "config") this.h.audioConfig?.(t.config);
        else if (t.kind === "frame") this.h.audio?.({ ptsMs: ts + this.baseMs, data: t.data });
      } else {
        throw new FlvFormatError(`unexpected FLV tag type ${type} on a ${this.kind} output`);
      }
    } catch (e) {
      if (e instanceof MediaError) throw new FlvFormatError(`${this.kind} tag: ${e.detail}`);
      throw e;
    }
  }
}
