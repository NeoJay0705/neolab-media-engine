import { createLogger } from "../../src/log/index.js";
import { parseAudioSpecificConfig, type AacConfig } from "../../src/media/aac.js";
import type { VideoConfig } from "../../src/media/avc.js";
import { createMediaPipeline, type PipelineSink } from "../../src/media/pipeline.js";
import type { TranscodeConfig } from "../../src/config/index.js";
import { TranscodeCapacity } from "../../src/transcode/capacity.js";
import { createFfmpegTranscoderFactory } from "../../src/transcode/transcoder.js";
import type { LadderEntry } from "../../src/transcode/types.js";
import { opusHead } from "./audio-source.js";
import { exAudio } from "./codec-vectors.js";
import { E, FakeSession, clipConfig } from "./transcoder-rig.js";
import { rec, type Rec } from "./renditions.js";

/**
 * The real pipeline (scheduler, primary, shared audio, T2 plan) with the real `FfmpegTranscoder` on fake sessions, for a
 * source with Opus audio (transcoded to AAC, D18). The fake session loops each source audio frame back as its AAC output and
 * reports `aac(sessionIndex)` as the AAC configuration with the first one. 25 fps, a keyframe every second, an Opus frame
 * every 20 ms; audio is sent before the video of the same timestamp.
 */

export const ASC_48K = Buffer.from([0x11, 0x90]); // AAC-LC 48 kHz stereo
export const ASC_44K = Buffer.from([0x12, 0x10]); // AAC-LC 44.1 kHz stereo
const HLS = { partTargetMs: 500, segmentTargetMs: 2000, maxSegmentDurationSec: 12, extraWindowSegments: 0, retentionMs: 60000 };

export interface PipeRigOptions {
  /** The AAC configuration of session `i` (default: 48 kHz). */
  aac?: (session: number) => AacConfig;
  ladder?: LadderEntry[];
  /** The video configuration a session's outputs report (default 640x360). */
  outputConfig?: VideoConfig;
}

export class PipeRig {
  readonly primary: Rec = rec();
  readonly renditions: { spec: { role: string }; rec: Rec }[] = [];
  readonly sessions: FakeSession[] = [];
  readonly logs: Record<string, unknown>[] = [];
  readonly fails: string[] = [];
  readonly counters = { failures: 0, restarts: 0 };
  readonly sink: PipelineSink;
  /** The timestamp (ms) of the next 20 ms step. */
  t = 0;

  constructor(o: PipeRigOptions = {}) {
    const logger = createLogger((l) => this.logs.push(JSON.parse(l) as Record<string, unknown>));
    const config: TranscodeConfig = { encoder: "cpu", ffmpegPath: "ffmpeg", maxEncoders: 20, compatBitrateKbps: 6000, audioBitrateKbps: 128, stallTimeoutMs: 3000, maxInputBufferMs: 2000, restartMaxDelayMs: 30000, gpuProbeIntervalMs: 30000 };
    const lease = new TranscodeCapacity(20).lease(0)!;
    const out = o.outputConfig ?? clipConfig("640x360");
    const aacOf = o.aac ?? (() => parseAudioSpecificConfig(ASC_48K));
    const factory = createFfmpegTranscoderFactory({
      probe: { requestProbe: () => Promise.resolve(true) },
      hooks: { failure: () => void this.counters.failures++, restart: () => void this.counters.restarts++ },
      now: () => this.t,
      startSession: (opts, h) => {
        const index = this.sessions.length;
        const s = new FakeSession(opts, h, () => out, true, () => aacOf(index));
        this.sessions.push(s);
        return s;
      },
    });
    this.sink = createMediaPipeline(
      {
        hls: HLS,
        logger,
        output: this.primary.out,
        addRendition: (spec) => {
          const r = rec();
          this.renditions.push({ spec, rec: r });
          return { id: String(this.renditions.length), ...r.out };
        },
        transcode: { connectionId: "conn-pipe", streamId: "stream-pipe", config, ladder: o.ladder ?? [E(480), E(360)], lease, factory },
      },
      { ready: () => undefined, fail: (d) => void this.fails.push(d), limitExceeded: (d) => void this.fails.push(`limit:${d}`) },
    );
    this.sink.onVideo(0, Buffer.concat([Buffer.from([0x17, 0, 0, 0, 0]), clipConfig("1280x720").raw]));
    this.sink.onAudio(0, exAudio(0, "Opus", opusHead(2)));
  }

  get last(): FakeSession {
    return this.sessions[this.sessions.length - 1]!;
  }

  /** Feeds the 20 ms steps up to (excluding) source time `ms`. */
  feedTo(ms: number): void {
    for (; this.t < ms; this.t += 20) {
      this.sink.onAudio(this.t, exAudio(1, "Opus", Buffer.from([0xfc, 1, 2])));
      if (this.t % 40 === 0) {
        const key = this.t % 1000 === 0;
        this.sink.onVideo(this.t, Buffer.concat([Buffer.from([key ? 0x17 : 0x27, 1, 0, 0, 0]), Buffer.from([0, 0, 0, 2, key ? 0x65 : 0x41, 0x88])]));
      }
    }
  }

  /** A new video configuration (the source resolution changes) at the current timestamp. */
  changeVideo(size: string): void {
    this.sink.onVideo(this.t, Buffer.concat([Buffer.from([0x17, 0, 0, 0, 0]), clipConfig(size).raw]));
  }

  /** A new Opus SequenceStart (source audio configuration change) at the current timestamp. */
  changeAudio(channels: number): void {
    this.sink.onAudio(this.t, exAudio(0, "Opus", opusHead(channels)));
  }
}
