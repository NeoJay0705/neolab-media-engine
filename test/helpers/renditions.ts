import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAudioSpecificConfig, type AacConfig } from "../../src/media/aac.js";
import { parseAvcC, type VideoConfig } from "../../src/media/avc.js";
import { createLogger } from "../../src/log/index.js";
import type { AudioSample, VideoSample } from "../../src/media/fmp4.js";
import { RenditionPipeline, SharedAudio, type AudioMode, type Misalignment, type PipelineOutput } from "../../src/media/rendition.js";
import { Scheduler, type SchedulerCommand } from "../../src/media/scheduler.js";
import { ffmpegFlv, readFlv } from "./media.js";
import { parseMoof, sampleDts } from "./moof.js";

/** Test rig for the P9b scheduler / rendition unit tests: one scheduler, a primary and delayed followers on recording fake outputs. */

export const NOW = 1_700_000_000_000;
export const PART = 500 * 90;
export const SEG = 2000 * 90;
export const MAX = 12 * 90000;
export const CFG = { partTargetTicks: PART, segmentTargetTicks: SEG, maxSegmentTicks: MAX };
export const FRAME_MS = 40; // 25 fps: exact in ms and in 90 kHz ticks
export const AUDIO_RATE = 48000;
export const AUDIO_FRAME = 1920; // 40 ms at 48 kHz

export type Ev =
  | { e: "init"; version: number; bytes: Buffer }
  | { e: "segmentStart"; msn: number; initVersion: number; discontinuity: boolean; programDateTime: number; discBefore?: number }
  | { e: "part"; msn: number; index: number; durationSec: number; independent: boolean; bytes: Buffer; gap?: true }
  | { e: "hint"; msn: number; index: number }
  | { e: "segmentEnd"; msn: number; durationSec: number; frameRate: number; gap?: true }
  | { e: "end" };

export interface Rec {
  events: Ev[];
  /** `snap()` at the time of each `part` call (index = order among the parts). */
  partSnaps: number[];
  out: PipelineOutput;
  of<K extends Ev["e"]>(kind: K): Extract<Ev, { e: K }>[];
}

export function rec(snap: () => number = () => 0): Rec {
  const events: Ev[] = [];
  const partSnaps: number[] = [];
  const out: PipelineOutput = {
    init: (version, bytes) => events.push({ e: "init", version, bytes }),
    segmentStart: (s) => events.push({ e: "segmentStart", ...s }),
    part: (p) => {
      partSnaps.push(snap());
      events.push({ e: "part", ...p });
    },
    hint: (h) => events.push({ e: "hint", ...h }),
    segmentEnd: (s) => events.push({ e: "segmentEnd", ...s }),
    end: () => events.push({ e: "end" }),
  };
  return { events, partSnaps, out, of: <K extends Ev["e"]>(kind: K) => events.filter((x): x is Extract<Ev, { e: K }> => x.e === kind) };
}

export interface Configs {
  video: VideoConfig;
  aac: AacConfig;
}

/** H.264 / AAC configurations from a one-second FFmpeg FLV. */
export function makeConfigs(): Configs {
  const dir = mkdtempSync(join(tmpdir(), "rendition-rig-"));
  try {
    const f = join(dir, "c.flv");
    ffmpegFlv(f, { size: "320x240", fps: 30, rate: AUDIO_RATE, seconds: 1, gop: 30 });
    const tags = readFlv(f);
    const vc = tags.find((t) => t.type === 9 && t.body[1] === 0)!.body;
    const ac = tags.find((t) => t.type === 8 && t.body[1] === 0)!.body;
    return { video: parseAvcC(vc.subarray(5)), aac: parseAudioSpecificConfig(ac.subarray(2)) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface Frame {
  /** Output timeline ms (DTS == PTS: no B-frames). */
  t: number;
  key: boolean;
  /** Wall clock ms at which the primary receives it. */
  wall: number;
  index: number;
}

/** `count` frames at 25 fps, a keyframe every `keyEvery` frames and at the first frame after each jump (`by` ms added to all later times). */
export function makeFrames(o: { count: number; keyEvery?: number; jumps?: { atIndex: number; by: number }[] }): Frame[] {
  const keyEvery = o.keyEvery ?? 25;
  const out: Frame[] = [];
  let shift = 0;
  for (let i = 0; i < o.count; i++) {
    const jump = o.jumps?.find((j) => j.atIndex === i);
    if (jump) shift += jump.by;
    out.push({ t: i * FRAME_MS + shift, key: i % keyEvery === 0 || jump !== undefined, wall: i * FRAME_MS, index: i });
  }
  return out;
}

export const video = (f: Pick<Frame, "t" | "key">, cts = 0): VideoSample => ({ dts: f.t * 90, cts: cts * 90, duration: 0, data: Buffer.from([0, 0, 0, 1, f.key ? 0x65 : 0x41]), keyframe: f.key });
export const audioAt = (tMs: number): AudioSample => ({ dts: Math.round((tMs * AUDIO_RATE) / 1000), duration: AUDIO_FRAME, data: Buffer.from([0x21, 0x00]) });

export interface Node {
  r: RenditionPipeline;
  rec: Rec;
  delay: number;
  misaligned: Misalignment[];
}

interface Item {
  wall: number;
  order: number;
  fn: () => void;
}

export interface RigOptions {
  mode?: AudioMode;
  /** The scheduler's `canStart` (default: always). */
  canStart?: (rig: Rig) => boolean;
  configs: Configs;
}

export class Rig {
  readonly scheduler: Scheduler;
  readonly audio: SharedAudio;
  readonly primary: Node;
  readonly followers: Node[] = [];
  readonly commands: SchedulerCommand[] = [];
  readonly logs: Record<string, unknown>[] = [];
  private readonly logger = createLogger((l) => this.logs.push(JSON.parse(l) as Record<string, unknown>));
  private readonly items: Item[] = [];

  constructor(private readonly o: RigOptions) {
    this.audio = new SharedAudio(o.mode ?? "source");
    this.audio.format = { rate: AUDIO_RATE, frameSamples: AUDIO_FRAME };
    this.scheduler = new Scheduler({ ...CFG, now: () => NOW, canStart: () => (o.canStart ? o.canStart(this) : true) });
    this.scheduler.subscribe((c) => this.commands.push(c));
    this.primary = this.node(false, 0, false);
    this.scheduler.subscribe((c) => this.primary.r.command(c));
  }

  private node(delayed: boolean, delay: number, reportDiscBefore: boolean, onMisaligned?: (m: Misalignment) => void): Node {
    const r = rec(() => this.audio.coveredTicks);
    const misaligned: Misalignment[] = [];
    const rp = new RenditionPipeline({
      cfg: CFG,
      logger: this.logger,
      output: r.out,
      audio: this.audio,
      delayed,
      reportDiscBefore,
      onMisaligned: (m) => {
        misaligned.push(m);
        onMisaligned?.(m);
      },
      ...(delayed ? {} : { onPublished: () => this.scheduler.markPublished() }),
    });
    rp.setConfigs(this.o.configs.video, this.o.configs.aac);
    return { r: rp, rec: r, delay, misaligned };
  }

  /** A delayed follower: subscribed to the scheduler now (it follows from the next `start`). */
  addFollower(delay = 300, onMisaligned?: (m: Misalignment) => void): Node {
    const n = this.node(true, delay, true, onMisaligned);
    this.scheduler.subscribe((c) => n.r.command(c));
    this.followers.push(n);
    return n;
  }

  /** Runs `fn` at wall time `wall` (before the frames of that time). */
  at(wall: number, fn: () => void): void {
    this.items.push({ wall, order: 0, fn });
  }

  /** The primary receives frame `f` (source audio: one 40 ms AAC sample first). */
  primaryFrame(f: Frame, o: { audio?: boolean } = {}): void {
    if (o.audio ?? this.audio.mode === "source") this.audio.push(audioAt(f.t));
    const v = video(f);
    expectNoLimit(this.scheduler.frame({ dts: v.dts, pts: v.dts + v.cts, keyframe: v.keyframe }));
    if (this.scheduler.open) this.primary.r.pushVideo(v);
  }

  /** The primary's frames at their wall time. */
  feedPrimary(frames: Frame[], o: { audio?: boolean } = {}): void {
    for (const f of frames) this.items.push({ wall: f.wall, order: 1, fn: () => this.primaryFrame(f, o) });
  }

  /** `node`'s own input: the frames `pick` selects, `node.delay` ms after the primary receives them. `mutate` may change a frame (a copy). */
  feed(node: Node, frames: Frame[], pick: (f: Frame) => boolean = () => true, mutate: (v: VideoSample, f: Frame) => VideoSample | null = (v) => v): void {
    for (const f of frames) {
      if (!pick(f)) continue;
      this.items.push({
        wall: f.wall + node.delay,
        order: 2,
        fn: () => {
          const v = mutate(video(f), f);
          if (v) node.r.pushVideo(v);
        },
      });
    }
  }

  /** Executes everything queued, in wall-clock order (actions, then the primary, then followers at the same wall time). */
  run(): void {
    const items = this.items.map((it, seq) => ({ it, seq })).sort((a, b) => a.it.wall - b.it.wall || a.it.order - b.it.order || a.seq - b.seq);
    this.items.length = 0;
    for (const { it } of items) it.fn();
  }

  /** Connection close: the scheduler closes, then every rendition. */
  close(): void {
    this.scheduler.close();
    this.primary.r.close();
    for (const n of this.followers) n.r.close();
  }
}

function expectNoLimit(r: "segment_too_long" | undefined): void {
  if (r) throw new Error(r);
}

/** Facts of a recorded output, per segment. */
export interface SegInfo {
  msn: number;
  discontinuity: boolean;
  programDateTime: number;
  discBefore: number | undefined;
  /** Video DTS (ticks) of the first media part's first sample; undefined for a gap-only segment. */
  startPts: number | undefined;
  parts: Extract<Ev, { e: "part" }>[];
  gapParts: number;
  durationSec: number | undefined;
  gap: boolean;
}

export function segments(r: Rec): SegInfo[] {
  const out: SegInfo[] = [];
  let cur: SegInfo | undefined;
  for (const e of r.events) {
    if (e.e === "segmentStart") {
      cur = { msn: e.msn, discontinuity: e.discontinuity, programDateTime: e.programDateTime, discBefore: e.discBefore, startPts: undefined, parts: [], gapParts: 0, durationSec: undefined, gap: false };
      out.push(cur);
    } else if (e.e === "part" && cur) {
      cur.parts.push(e);
      if (e.gap) cur.gapParts++;
      else if (cur.startPts === undefined) cur.startPts = parseMoof(e.bytes).find((t) => t.trackId === 1)!.baseDts;
    } else if (e.e === "segmentEnd" && cur) {
      cur.durationSec = e.durationSec;
      cur.gap = e.gap === true;
    }
  }
  return out;
}

/** Number of video samples and their DTS of a media part. */
export const partVideoDts = (p: Extract<Ev, { e: "part" }>): number[] => sampleDts(parseMoof(p.bytes).find((t) => t.trackId === 1)!);
