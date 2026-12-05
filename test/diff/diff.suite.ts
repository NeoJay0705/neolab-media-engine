/**
 * Differential suite (rust-port M1, T2): the same RTMP input replayed to two engines, outputs compared byte for byte
 * after normalization (see normalize.ts). Run with `npm run test:diff`; this file is not named *.test.ts on purpose, so
 * `npm test` and `npm run test:e2e` never collect it.
 *
 * Environment: DIFF_ENGINE_A / DIFF_ENGINE_B  engine executables (unset: `node dist/main.js`)
 *              DIFF_SPEED_A / DIFF_SPEED_B    replay speed per side: 1 (real time, default) or max
 *              DIFF_CONFIG_B                  JSON deep-merged over engine B's config only
 *              DIFF_LADDER_B                  JSON array replacing the hook ladder (transcode) of engine B only, transcoded scenarios
 *              DIFF_OUT                       output directory (default .tmp/diff/<timestamp>/)
 *              DIFF_SCENARIOS                 comma-separated scenario ids (default: all)
 *
 * Recording scenarios (S19, S20): each side records to its own temporary `dir` store (recording.ts); DIFF_CONFIG_B applies to the storage too.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { startHookServer } from "../../examples/hook-server/server.mjs";
import { armConnectionList, Collector, until } from "./collect.js";
import { ALL_KINDS, compare, type CompareOptions } from "./compare.js";
import { buildConfig, CONTROL_SECRET, deepMerge, HOOK_SECRET, startEngineProc, startReceiver, STREAM_ID, STREAM_KEY, writeJson, type Ev, type EngineProc } from "./engine.js";
import * as inputs from "./inputs.js";
import * as m3 from "./inputs-m3.js";
import { normalize, sha1, type Normalized, type Raw } from "./normalize.js";
import { PARAMS, type Speed } from "./params.js";
import { readFiles, waitRecordingComplete } from "./recording.js";
import { runSession, type Session } from "./publish.js";
import { reconcile, type TranscodedOptions } from "./transcoded.js";

interface SideCtx {
  speed: Speed;
  /** Runs one publish session; resolves when it ended (the end action is done). */
  session(s: Session): Promise<void>;
  /** Waits until `n` lifecycle `closed` events were received. */
  waitClosed(n: number): Promise<void>;
  /** Waits until the connection list was captured (after the first `ready` event). */
  listCaptured(): Promise<void>;
}

interface Scenario {
  id: string;
  title: string;
  /** Config overrides for both sides. */
  config?: Record<string, unknown>;
  /** Number of `closed` events to wait for. */
  closed: number;
  run(ctx: SideCtx): Promise<void>;
  /**
   * Generates the inputs (FFmpeg runs via spawnSync and blocks this process): done before any engine starts, because a blocked
   * event receiver makes the engine's event delivery time out and retry (events.timeoutMs 3 s).
   */
  prepare(): void;
  /** Skipped when either side replays at `max`. */
  realTimeOnly?: boolean;
  /** Capture GET /v1/connections after the first ready (default true). */
  connList?: boolean;
  compare?: CompareOptions;
  /** Hook ladder of the stream key (the hook response's `transcode`); engine B's can be replaced by DIFF_LADDER_B. */
  ladder?: Array<{ height: number; bitrate: number; maxFrameRate: number }>;
  /** Transcoded scenario: the comparison rules T1-T5 (transcoded.ts) apply. */
  transcoded?: TranscodedOptions;
  /** Recording scenario (M4-T0): `record: true` in the hook answer, a fresh `dir` store per side; the recording comparison is added. */
  recording?: boolean;
}

/** Recording scenarios: short index interval (several delta index objects), object keys below `rec/` of the side's own directory. */
const REC_PREFIX = "rec/";
const REC_INDEX_INTERVAL_MS = 1000;
const REC_WAIT_MS = 30000;

const pub = (items: () => ReturnType<typeof inputs.S1>, o: Partial<Session> = {}): Scenario["run"] => (ctx) => ctx.session({ items: items(), end: "unpublish", ...o });

/** Short segments for the multitrack scenarios (keyframes every second), as test/multitrack.test.ts. */
const MT_HLS = { hls: { partTargetMs: 500, segmentTargetMs: 1000, extraWindowSegments: 40 } };

/** Transcoded scenarios (M3-T0b): CPU encoder, short segments (keyframes every second), nothing evicted. */
const TC_CONFIG = { hls: { partTargetMs: 500, segmentTargetMs: 1000, extraWindowSegments: 40 }, transcode: { encoder: "cpu", maxEncoders: 8 } };
const LADDER_480_360 = [
  { height: 480, bitrate: 1_200_000, maxFrameRate: 30 },
  { height: 360, bitrate: 700_000, maxFrameRate: 30 },
];
/** Two seconds without input before the unpublish: FFmpeg outputs everything it has. */
const tcRun = (items: () => ReturnType<typeof inputs.S1>): Scenario["run"] => (ctx) => ctx.session({ items: items(), end: "unpublish", tailMs: 2000 });

const runS12: Scenario["run"] = async (ctx) => {
  await ctx.session({ items: m3.multitrackAligned("one"), end: "unpublish" });
  await ctx.waitClosed(1);
  await ctx.session({ items: m3.multitrackAligned("many"), end: "unpublish" });
};

const SCENARIOS: Scenario[] = [
  { id: "S1", title: "H.264 1280x720 30 fps GOP 60, AAC 48 kHz stereo, 20 s", closed: 1, prepare: () => void inputs.S1(), run: pub(inputs.S1) },
  { id: "S2", title: "H.264 60 fps with B-frames, AAC 44.1 kHz, 15 s", closed: 1, prepare: () => void inputs.S2(), run: pub(inputs.S2) },
  { id: "S3", title: "30 fps -g 250 (~8.33 s segments), 20 s", closed: 1, prepare: () => void inputs.S3(), run: pub(inputs.S3) },
  { id: "S4", title: "HE-AAC (type 5 configuration) on a mono source, 15 s", closed: 1, prepare: () => void inputs.S4(), run: pub(inputs.S4) },
  {
    id: "S5",
    title: "ingest-compat plan (wrap, step, re-send, jump, restart, aggregates), digest handshake, AMF3",
    config: { hls: { partTargetMs: 500, segmentTargetMs: 1000, extraWindowSegments: 40 } },
    closed: 1,
    prepare: () => void inputs.S5(),
    run: pub(inputs.S5, { digest: true }),
  },
  { id: "S6", title: "mid-stream resolution change 1280x720 -> 854x480", closed: 1, prepare: () => void inputs.S6(), run: pub(inputs.S6) },
  { id: "S7", title: "variable frame gaps (20, 45, 33, 60, 25 ms), 20 s", closed: 1, prepare: () => void inputs.S7(), run: pub(inputs.S7) },
  {
    id: "S8",
    title: "ends: unpublish, then socket destroy",
    closed: 2,
    prepare: () => void inputs.S1(),
    run: async (ctx) => {
      await ctx.session({ items: inputs.S1(), end: "unpublish" });
      await ctx.waitClosed(1);
      await ctx.session({ items: inputs.S1(), end: "destroy" });
    },
  },
  {
    id: "S9",
    title: "errors (close only): pq, hlg, malformed tag, GOP > max, video codec, audio codec",
    closed: 6,
    prepare: () => Object.values(inputs.S9).forEach((f) => f()),
    connList: false,
    compare: { kinds: ["events", "logs"], eventTypes: ["closed"] },
    run: async (ctx) => {
      const list = [inputs.S9.pq, inputs.S9.hlg, inputs.S9.malformed, inputs.S9.gop600, inputs.S9.videoCodec, inputs.S9.audioCodec];
      for (const [i, items] of list.entries()) {
        await ctx.session({ items: items(), end: "server" });
        await ctx.waitClosed(i + 1);
      }
    },
  },
  {
    id: "S10",
    title: "hls-e2e flows: video-only startup timeout; two connections with the same key",
    config: { rtmp: { startupTimeoutMs: 3000 } },
    closed: 3,
    prepare: () => [inputs.S10VideoOnly, inputs.S10Small, inputs.S1].forEach((f) => f()),
    realTimeOnly: true,
    run: async (ctx) => {
      await ctx.session({ items: inputs.S10VideoOnly(), end: "server" });
      await ctx.waitClosed(1);
      // Connection 2 (first ready; the connection list is captured), then connection 3 with the same key; 2 leaves first, 3 keeps producing.
      const first = ctx.session({ items: inputs.S10Small(), end: "destroy" });
      first.catch(() => undefined);
      await ctx.listCaptured();
      const second = ctx.session({ items: inputs.upTo(inputs.S1(), 12000), end: "unpublish" });
      await first;
      await ctx.waitClosed(2);
      await second;
    },
  },
  {
    id: "S11",
    title: "E-RTMP single track: enhanced avc1 (SequenceStart, CodedFrames, CodedFramesX, ModEx, Metadata without HDR) + enhanced mp4a, 10 s",
    closed: 1,
    prepare: () => void m3.S11(),
    run: pub(m3.S11),
  },
  {
    id: "S12",
    title: "multitrack: two aligned H.264 tracks + audio tracks 0 and 1 (ignored), as OneTrack then ManyTracks packets",
    config: MT_HLS,
    closed: 2,
    prepare: () => [m3.multitrackAligned("one"), m3.multitrackAligned("many")],
    run: runS12,
  },
  {
    id: "S13",
    title: "multitrack: video track 1 with shifted keyframes is removed (rendition_removed), track 0 continues",
    config: MT_HLS,
    closed: 1,
    prepare: () => void m3.multitrackMisaligned(),
    run: pub(m3.multitrackMisaligned),
  },
  {
    id: "S14",
    title: "errors (close only), encoder none: legacy HEVC id 12, hvc1, av01 (limit_exceeded); HDR HEVC, HDR AV1, E-RTMP Metadata colorInfo PQ (protocol_error)",
    closed: 6,
    prepare: () => Object.values(m3.S14).forEach((f) => f()),
    connList: false,
    compare: { kinds: ["events", "logs"], eventTypes: ["closed"] },
    run: async (ctx) => {
      const list = [m3.S14.hevcLegacy, m3.S14.hvc1, m3.S14.av01, m3.S14.hdrHevc, m3.S14.hdrAv1, m3.S14.metadataHdr];
      for (const [i, items] of list.entries()) {
        await ctx.session({ items: items(), end: "server" });
        await ctx.waitClosed(i + 1);
      }
    },
  },
  {
    id: "S15",
    title: "transcoded: H.264 1280x720 30 fps + AAC, ladder 480 + 360, 10 s + 2 s idle (renditions 0 source, 1, 2)",
    config: TC_CONFIG,
    ladder: LADDER_480_360,
    closed: 1,
    transcoded: {},
    prepare: () => void m3.T.h264(),
    run: tcRun(m3.T.h264),
  },
  {
    id: "S16",
    title: "transcoded: HEVC (hvc1) 640x360 + AAC, no ladder -> compat rendition, 8 s + 2 s idle (renditions 0 source, 1 compat)",
    config: TC_CONFIG,
    closed: 1,
    transcoded: {},
    prepare: () => void m3.T.hevc(),
    run: tcRun(m3.T.hevc),
  },
  {
    id: "S17",
    title: "transcoded: AV1 (av01, SVT-AV1) 640x360 + AAC, no ladder -> compat rendition, 8 s + 2 s idle (renditions 0 source, 1 compat)",
    config: TC_CONFIG,
    closed: 1,
    transcoded: {},
    prepare: () => void m3.T.av1(),
    run: tcRun(m3.T.av1),
  },
  {
    id: "S18",
    title: "transcoded: H.264 1280x720 + Opus (enhanced audio), ladder 360 -> AAC shared by all renditions, 10 s + 2 s idle (renditions 0 source, 1)",
    config: TC_CONFIG,
    ladder: [{ height: 360, bitrate: 700_000, maxFrameRate: 30 }],
    closed: 1,
    transcoded: { audioTranscoded: true },
    prepare: () => void m3.T.opus(),
    run: tcRun(m3.T.opus),
  },
  {
    id: "S19",
    title: "recording: the S6 input (resolution change 1280x720 -> 854x480, init-0 and init-1, discontinuity) recorded to a dir store",
    closed: 1,
    recording: true,
    compare: { kinds: [...ALL_KINDS, "recording"] },
    prepare: () => void inputs.S6(),
    run: pub(inputs.S6),
  },
  {
    id: "S20",
    title: "recording: the S12 input (multitrack, two aligned H.264 tracks, renditions 0 and 1) recorded to a dir store",
    config: MT_HLS,
    closed: 2,
    recording: true,
    compare: { kinds: [...ALL_KINDS, "recording"] },
    prepare: () => [m3.multitrackAligned("one"), m3.multitrackAligned("many")],
    run: runS12,
  },
];

async function runSide(sc: Scenario, side: "A" | "B", hookPort: number, dir: string, recDir: string | undefined): Promise<Raw & { engine: EngineProc; eventBatches: Ev[][]; duplicateEvents: number; stop(): Promise<void> }> {
  const bin = side === "A" ? PARAMS.binA : PARAMS.binB;
  const speed = side === "A" ? PARAMS.speedA : PARAMS.speedB;
  const receiver = await startReceiver();
  const cfgPath = join(dir, `config-${side}.json`);
  writeJson(cfgPath, buildConfig({ hookUrl: `http://127.0.0.1:${hookPort}/`, eventsUrl: receiver.url, ...(sc.config === undefined && recDir === undefined ? {} : { config: deepMerge(sc.config ?? {}, recDir === undefined ? {} : { recording: { storage: { type: "dir", path: recDir, prefix: REC_PREFIX }, indexIntervalMs: REC_INDEX_INTERVAL_MS } }) }), ...(side === "B" ? { extra: PARAMS.configB } : {}) }));
  let engine: EngineProc | undefined;
  let collector: Collector | undefined;
  let list: ReturnType<typeof armConnectionList> | undefined;
  const stop = async (): Promise<void> => {
    list?.cancel();
    collector?.close();
    await engine?.kill();
    await receiver.close();
  };
  try {
    engine = await startEngineProc(bin, cfgPath);
    collector = new Collector(engine);
    await collector.subscribe();
    const from = Date.now();
    if (sc.connList !== false) list = armConnectionList(collector, receiver, CONTROL_SECRET);
    const eng = engine;
    const col = collector;
    const ctx: SideCtx = {
      speed,
      session: async (s) => {
        await runSession(eng.rtmp, speed, s, { beforeEnd: list === undefined ? async () => undefined : async () => void (await list!.done) });
      },
      waitClosed: (n) => until(() => receiver.events().filter((e) => e.type === "closed").length >= n, 60000, `${n} closed event(s) on ${side}`),
      listCaptured: async () => {
        if (list === undefined) throw new Error("connection list is disabled");
        await list.done;
      },
    };
    await sc.run(ctx);
    await ctx.waitClosed(sc.closed);
    await until(() => col.metaCids.every((c) => col.closedMeta.has(c)), 20000, `metadata closed for every connection on ${side}`);
    await col.drainFetches();
    const cids = [...new Set([...receiver.events().flatMap((e) => (typeof e.connectionId === "string" ? [e.connectionId] : [])), ...col.metaCids])];
    await col.fetchPlaylists(cids);
    if (col.fetchErrors.length > 0) throw new Error(`fetch errors on ${side}: ${col.fetchErrors.slice(0, 3).join("; ")}`);
    // Recording scenarios: the engine is stopped only after every recorded connection is complete (index, then messages).
    let recording: Raw["recording"];
    if (recDir !== undefined) {
      try {
        await waitRecordingComplete(col, recDir, cids, REC_WAIT_MS, side);
      } catch (e) {
        // Keep the material of an incomplete recording for the analysis.
        writeJson(join(dir, `recording-wait-${side}.json`), { error: String(e), files: readFiles(recDir).size, messages: col.messages.filter((m) => m.type !== "heartbeat"), logs: engine.logs(), stderr: engine.stderr() });
        throw e;
      }
      recording = { files: readFiles(recDir) };
    }
    const closeLogs = engine.logs().filter((l) => l.msg === "connection closed");
    return { collector: col, events: receiver.events(), closeLogs, window: { from, to: Date.now() }, ...(recording === undefined ? {} : { recording }), engine, eventBatches: receiver.batches, duplicateEvents: receiver.duplicates(), stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

function dump(dir: string, side: "A" | "B", n: Normalized, withMedia: boolean): void {
  const d = join(dir, side);
  mkdirSync(d, { recursive: true });
  writeJson(join(d, "metadata.json"), n.metadata);
  writeJson(join(d, "events.json"), n.events);
  writeJson(join(d, "connections.json"), n.connections);
  writeJson(join(d, "close-logs.json"), n.logs);
  writeJson(join(d, "playlists.json"), n.playlists);
  writeJson(join(d, "media-index.json"), Object.fromEntries(Object.entries(n.media).map(([k, v]) => [k, { status: v.status, bytes: v.bytes.length, sha1: sha1(v.bytes) }])));
  if (n.recording !== undefined) {
    const r = n.recording;
    writeJson(join(d, "recording.json"), { counts: r.counts, top: r.top, inits: r.inits, segments: r.segments, messages: r.messages, media: Object.fromEntries(Object.entries(r.media).map(([k, v]) => [k, { bytes: v.length, sha1: sha1(v) }])) });
    if (withMedia) for (const [k, v] of Object.entries(r.media)) writeBytes(join(d, "recording-media", k), v);
  }
  if (withMedia) {
    for (const [k, v] of Object.entries(n.media)) {
      const p = join(d, "media", k.replace(/\//g, "_"));
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, v.bytes);
    }
  }
}

function writeBytes(path: string, b: Buffer): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, b);
}

const skip = (sc: Scenario): string | undefined => {
  if (PARAMS.only.length > 0 && !PARAMS.only.includes(sc.id)) return "not selected by DIFF_SCENARIOS";
  if (sc.realTimeOnly === true && (PARAMS.speedA === "max" || PARAMS.speedB === "max")) return "real-time only scenario, a side replays at max speed";
  return undefined;
};

describe("differential: engine A vs engine B", () => {
  for (const sc of SCENARIOS) {
    it.skipIf(skip(sc) !== undefined)(
      `${sc.id} ${sc.title}`,
      async () => {
        const dir = join(PARAMS.out, sc.id);
        mkdirSync(dir, { recursive: true });
        sc.prepare();
        // One hook server per side: only engine B's ladder can be replaced (DIFF_LADDER_B).
        const hookKeys = (side: "A" | "B"): Record<string, never> => {
          const ladder = side === "B" && PARAMS.ladderB !== undefined ? PARAMS.ladderB : sc.ladder;
          const plain = ladder === undefined && sc.recording !== true;
          return { [STREAM_KEY]: plain ? STREAM_ID : { streamId: STREAM_ID, ...(ladder === undefined ? {} : { transcode: ladder }), ...(sc.recording === true ? { record: true } : {}) } } as never;
        };
        const hookA = await startHookServer({ secret: HOOK_SECRET, keys: hookKeys("A"), port: 0, host: "127.0.0.1" });
        const hookB = await startHookServer({ secret: HOOK_SECRET, keys: hookKeys("B"), port: 0, host: "127.0.0.1" });
        // Recording scenarios: one fresh store directory per side, deleted at the end (also on failure).
        const recDirs = sc.recording === true ? { A: mkdtempSync(join(tmpdir(), "diff-rec-A-")), B: mkdtempSync(join(tmpdir(), "diff-rec-B-")) } : undefined;
        let sides: Array<Awaited<ReturnType<typeof runSide>>> = [];
        try {
          const settled = await Promise.allSettled([runSide(sc, "A", hookA.port, dir, recDirs?.A), runSide(sc, "B", hookB.port, dir, recDirs?.B)]);
          sides = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
          const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
          if (rejected.length > 0) throw new Error(`scenario ${sc.id} failed to run: ${rejected.map((r) => String(r.reason instanceof Error ? r.reason.message : r.reason)).join(" | ")}`);
          const [a, b] = sides as [typeof sides[number], typeof sides[number]];
          const norm = (side: "A" | "B", r: (typeof sides)[number]): Normalized => {
            try {
              return normalize(r);
            } catch (e) {
              // Keep the raw material of a failed normalization (e.g. an unexpected event sequence) for the analysis.
              writeJson(join(dir, `raw-${side}.json`), { eventBatches: r.eventBatches, closeLogs: r.closeLogs, messages: r.collector.messages.filter((m) => m.type !== "heartbeat"), stderr: r.engine.stderr() });
              throw e;
            }
          };
          if (sc.transcoded !== undefined) {
            // The engines' JSON log lines (transcoder start / failure / restart messages) for the analysis of a failure.
            writeJson(join(dir, "engine-A-log.json"), a.engine.logs());
            writeJson(join(dir, "engine-B-log.json"), b.engine.logs());
          }
          const na = norm("A", a);
          const nb = norm("B", b);
          let ca = na;
          let cb = nb;
          let rules: unknown;
          if (sc.transcoded !== undefined) {
            const r = reconcile(na, nb, sc.transcoded);
            ca = r.a;
            cb = r.b;
            rules = r.report;
            writeJson(join(dir, "transcoded-rules.json"), rules);
          }
          const diffs = compare(ca, cb, sc.compare);
          const kinds = sc.compare?.kinds ?? ALL_KINDS;
          const header = { scenario: sc.id, title: sc.title, engineA: PARAMS.binA ?? "node dist/main.js", engineB: PARAMS.binB ?? "node dist/main.js", speedA: PARAMS.speedA, speedB: PARAMS.speedB, configB: PARAMS.configB, comparedKinds: kinds };
          const failed = Object.keys(diffs).length > 0;
          dump(dir, "A", na, failed);
          dump(dir, "B", nb, failed);
          if (sc.transcoded !== undefined) {
            dump(join(dir, "compared"), "A", ca, true);
            dump(join(dir, "compared"), "B", cb, true);
          }
          if (failed) {
            writeJson(join(dir, "report.json"), { ...header, result: "DIFFERENT", differences: diffs, ...(rules === undefined ? {} : { transcodedRules: rules }), countsA: na.counts, countsB: nb.counts, duplicateEventsIgnoredA: a.duplicateEvents, duplicateEventsIgnoredB: b.duplicateEvents });
            throw new Error(`${sc.id}: outputs differ in ${Object.keys(diffs).join(", ")}; see ${join(dir, "report.json")}\n${JSON.stringify(diffs, null, 1).slice(0, 3000)}`);
          }
          writeJson(join(dir, "summary.json"), { ...header, result: "IDENTICAL", ...(rules === undefined ? {} : { transcodedRules: rules }), countsA: na.counts, countsB: nb.counts, duplicateEventsIgnoredA: a.duplicateEvents, duplicateEventsIgnoredB: b.duplicateEvents });
          console.log(`[diff] ${sc.id} identical (speed A=${PARAMS.speedA} B=${PARAMS.speedB}) A=${JSON.stringify(na.counts)} B=${JSON.stringify(nb.counts)}`);
        } finally {
          await Promise.all(sides.map((s) => s.stop()));
          await Promise.all([hookA.close(), hookB.close()]);
          if (recDirs !== undefined) for (const d of Object.values(recDirs)) rmSync(d, { recursive: true, force: true });
        }
      },
      600000,
    );
  }
});
