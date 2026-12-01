import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../src/log/index.js";
import { createEngineMetrics } from "../src/metrics/engine.js";
import { TranscodeCapacity } from "../src/transcode/capacity.js";
import { checkEncoderAtStart, EncoderProbe, START_PROBE_TIMEOUT_MS, type ProbeOutcome, type ProbeRunner } from "../src/transcode/probe.js";
import { planTranscode, planUnits, updatePlan, type PlanSource } from "../src/transcode/plan.js";
import { ac3Frame, flacHeader, opusHead, type SourceAudio } from "./helpers/audio-source.js";
import { exAudio } from "./helpers/codec-vectors.js";
import { fixture } from "./helpers/codec-vectors.js";
import { startFull, type Full, type FullOptions } from "./helpers/e2e.js";
import { FakeTranscoder } from "./helpers/fake-transcoder.js";
import { waitFor } from "./helpers/harness.js";
import { parseProm, type Prom } from "./helpers/prom.js";
import { RawRtmpClient } from "./helpers/rtmp-client.js";

/** P9c T7, V9 (design §6): T1 / T2 capacity, release on close and removal, probe, metrics, readiness; in-process with the fake transcoder. */

const E = (height: number) => ({ height, bitrate: 1_000_000, maxFrameRate: 30 });
const LADDER_2 = [E(480), E(360)];
const LADDER_3 = [E(720), E(480), E(360)];
/** Hook allow file: one stream key per scenario. */
const KEYS = {
  plain: "s-plain",
  ladder2: { streamId: "s-ladder2", transcode: LADDER_2 },
  ladder3: { streamId: "s-ladder3", transcode: LADDER_3 },
};

let full: Full | undefined;
let client: RawRtmpClient | undefined;
const stopFull = async (): Promise<void> => {
  client?.destroy();
  client = undefined;
  const f = full;
  full = undefined;
  await f?.stop();
};
afterEach(stopFull);

const cpu = (maxEncoders: number) => ({ encoder: "cpu", maxEncoders });
const aacConfig = Buffer.from([0xaf, 0x00, 0x12, 0x10]);
const aacFrame = Buffer.from([0xaf, 0x01, 0x21, 0x00]);

async function start(o: FullOptions): Promise<{ f: Full; fake: FakeTranscoder }> {
  const fake = new FakeTranscoder();
  const f = await startFull({ keys: KEYS, factory: fake.factory, metrics: true, ...o });
  full = f;
  return { f, fake };
}

/** Connects and publishes `key`; resolves when the engine answered the publish (admitted or rejected). */
async function connect(f: Full, key: string): Promise<RawRtmpClient> {
  const c = await RawRtmpClient.connect(f.rtmpPort);
  client = c;
  await c.handshake();
  c.startPublish(key);
  await c.until(() => c.onStatus() !== undefined, "publish status");
  return c;
}

/**
 * The audio configuration (AAC by default; `audio`: real E-RTMP enhanced Opus / FLAC / AC-3, whose first AC-3 frame is the
 * configuration), then the fixture's video tags (SequenceStart, keyframe, ...): T2 happens at the keyframe.
 */
function sendMedia(c: RawRtmpClient, name: string, audio?: SourceAudio): void {
  if (audio === undefined) c.sendMessage(6, 8, 1, 0, aacConfig);
  else if (audio === "opus") c.sendMessage(6, 8, 1, 0, exAudio(0, "Opus", opusHead(2)));
  else if (audio === "flac") c.sendMessage(6, 8, 1, 0, exAudio(0, "fLaC", flacHeader(48000, 2)));
  else c.sendMessage(6, 8, 1, 0, exAudio(1, "ac-3", ac3Frame({ fscod: 0, acmod: 2, lfeon: 0 })));
  const v = fixture(name).video;
  for (const t of v) c.sendMessage(7, 9, 1, t.ts, t.body);
  if (audio === undefined) c.sendMessage(6, 8, 1, 10, aacFrame);
  else if (audio === "opus") c.sendMessage(6, 8, 1, 10, exAudio(1, "Opus", Buffer.from([0xfc, 0xff, 0xfe])));
  else if (audio === "flac") c.sendMessage(6, 8, 1, 10, exAudio(1, "fLaC", Buffer.from([0xff, 0xf8, 0xc9, 0x18, 0, 0])));
  else c.sendMessage(6, 8, 1, 10, exAudio(1, "ac-3", ac3Frame({ fscod: 0, acmod: 2, lfeon: 0 })));
}

const scrape = (f: Full): Prom => parseProm(f.metrics!.registry.render());
const inUse = (f: Full): number => f.transcode.capacity.inUse;
const closedEvent = (f: Full) => f.events.find((e) => e.type === "closed");

describe("V9 T1 (D20, R4.8)", () => {
  it("a ladder longer than the free units is rejected: closed carries the streamId, reason rejected, detail transcode_capacity; admissions{transcode_capacity} counts it; nothing is held", async () => {
    const { f, fake } = await start({ transcode: cpu(2) });
    const c = await connect(f, "ladder3");
    expect(c.onStatus()).toMatchObject({ code: "NetStream.Publish.BadName" });
    await waitFor(() => closedEvent(f), 5000, "closed event");
    expect(closedEvent(f)).toMatchObject({ reason: "rejected", snapshot: { streamId: "s-ladder3" } });
    expect(f.closedLogs()[0]).toMatchObject({ reason: "rejected", detail: "transcode_capacity", streamId: "s-ladder3" });
    const p = scrape(f);
    expect(p.get("engine_admissions_total", { result: "transcode_capacity" })).toBe(1);
    expect(p.get("engine_admissions_total", { result: "allowed" }) ?? 0).toBe(0);
    expect(p.get("engine_connections_closed_total", { reason: "rejected" })).toBe(1);
    expect(inUse(f)).toBe(0);
    expect(fake.hosts).toHaveLength(0);
  });

  it("the reservation counts against later publishes: a second ladder does not fit while the first is held, and fits after the first closes", async () => {
    const { f } = await start({ transcode: cpu(3), keys: { ...KEYS, ladder2b: { streamId: "s-2b", transcode: LADDER_2 } } });
    const c1 = await connect(f, "ladder2");
    expect(c1.onStatus()).toMatchObject({ code: "NetStream.Publish.Start" });
    expect(inUse(f)).toBe(2);
    expect(scrape(f).get("engine_transcode_encoders_in_use")).toBe(2);

    const c2 = await connect(f, "ladder2b");
    expect(c2.onStatus()).toMatchObject({ code: "NetStream.Publish.BadName" });
    expect(scrape(f).get("engine_admissions_total", { result: "transcode_capacity" })).toBe(1);
    c2.destroy();

    c1.destroy();
    await waitFor(() => inUse(f) === 0, 5000, "release on close");
    const c3 = await connect(f, "ladder2b");
    expect(c3.onStatus()).toMatchObject({ code: "NetStream.Publish.Start" });
    expect(inUse(f)).toBe(2);
    c3.destroy();
  });

  it("units are released when the connection closes before T2 (no media was sent)", async () => {
    const { f, fake } = await start({ transcode: cpu(5) });
    const c = await connect(f, "ladder3");
    expect(inUse(f)).toBe(3);
    expect(scrape(f).get("engine_transcode_encoders_limit")).toBe(5);
    c.destroy();
    await waitFor(() => inUse(f) === 0, 5000, "units released");
    expect(scrape(f).get("engine_transcode_encoders_in_use")).toBe(0);
    expect(fake.hosts).toHaveLength(0);
  });

  it("encoder none means limit 0: every non-empty ladder is rejected; a stream without a ladder is admitted", async () => {
    const { f } = await start({});
    expect(f.transcode.capacity.limit).toBe(0);
    expect(scrape(f).get("engine_transcode_encoders_limit")).toBe(0);
    const c = await connect(f, "ladder2");
    expect(c.onStatus()).toMatchObject({ code: "NetStream.Publish.BadName" });
    expect(scrape(f).get("engine_admissions_total", { result: "transcode_capacity" })).toBe(1);
    c.destroy();
    const ok = await connect(f, "plain");
    expect(ok.onStatus()).toMatchObject({ code: "NetStream.Publish.Start" });
  });

  it("maxEncoders is ignored for encoder none (limit stays 0)", async () => {
    const { f } = await start({ transcode: { encoder: "none", maxEncoders: 4 } });
    expect(f.transcode.capacity.limit).toBe(0);
  });
});

describe("V9 T2 (D19, D20)", () => {
  it("a 360p H.264 + AAC source with a 480/360 list needs 0 units: the reservation of 2 is released, no transcoder starts", async () => {
    const { f, fake } = await start({ transcode: cpu(2) });
    const c = await connect(f, "ladder2");
    expect(inUse(f)).toBe(2);
    sendMedia(c, "h264_bt709"); // 640x360
    await waitFor(() => inUse(f) === 0, 5000, "T2 release");
    expect(scrape(f).get("engine_transcode_encoders_in_use")).toBe(0);
    expect(fake.hosts).toHaveLength(0);
    // the freed units are usable by another publish
    const c2 = await connect(f, "ladder2");
    expect(c2.onStatus()).toMatchObject({ code: "NetStream.Publish.Start" });
  });

  it("a 480p source with a 480/360 list keeps 1 unit (360 only), and hands the plan to the transcoder with the commands flowing", async () => {
    const { f, fake } = await start({ transcode: cpu(2) });
    const c = await connect(f, "ladder2");
    sendMedia(c, "h264_8_854x480");
    await waitFor(() => fake.hosts.length === 1, 5000, "transcoder started");
    expect(inUse(f)).toBe(1);
    const host = fake.hosts[0]!;
    expect(host).toMatchObject({ streamId: "s-ladder2", lease: { units: 1 } });
    expect(host.plan.renditions.map((r) => [r.role, r.height])).toEqual([["transcode", 360]]);
    expect(host.plan.audio.transcode).toBe(false);
    expect(host.source.video).toMatchObject({ codec: "avc1", height: 480 });
    await waitFor(() => fake.commands.some((x) => x.type === "start"), 5000, "scheduler start reaches the transcoder"); // subscribed before the first start
    c.destroy();
    await waitFor(() => fake.closes === 1, 5000, "transcoder closed");
    expect(inUse(f)).toBe(0);
  });

  it("HEVC without a ladder needs the compat unit: taken at T2 when free (the transcoder gets role compat), released on close", async () => {
    const { f, fake } = await start({ transcode: cpu(1) });
    const c = await connect(f, "plain");
    expect(inUse(f)).toBe(0);
    sendMedia(c, "hevc_8_1080p");
    await waitFor(() => fake.hosts.length === 1, 5000, "transcoder started");
    expect(inUse(f)).toBe(1);
    expect(scrape(f).get("engine_transcode_encoders_in_use")).toBe(1);
    expect(fake.hosts[0]!.plan.renditions).toMatchObject([{ role: "compat", height: 1080, bitrate: 6_000_000 }]);
    expect(f.events.filter((e) => e.type === "closed")).toHaveLength(0);
    c.destroy();
    await waitFor(() => inUse(f) === 0, 5000, "release on close");
    await waitFor(() => fake.closes === 1, 5000, "transcoder closed");
  });

  it("HEVC without free units closes with limit_exceeded / transcode_capacity (also with encoder none); counted in closed_total; the transcoder never starts", async () => {
    for (const transcode of [cpu(0), undefined]) {
      const { f, fake } = await start(transcode === undefined ? {} : { transcode });
      const c = await connect(f, "plain");
      sendMedia(c, "hevc_8_1080p");
      const ev = await waitFor(() => closedEvent(f), 5000, "closed event");
      expect(ev).toMatchObject({ reason: "limit_exceeded", snapshot: { streamId: "s-plain" } });
      expect(f.closedLogs()[0]).toMatchObject({ reason: "limit_exceeded", detail: "transcode_capacity", level: "warn" });
      expect(scrape(f).get("engine_connections_closed_total", { reason: "limit_exceeded" })).toBe(1);
      expect(scrape(f).get("engine_admissions_total", { result: "allowed" })).toBe(1); // T1 passed: it was admitted
      expect(inUse(f)).toBe(0);
      expect(fake.hosts).toHaveLength(0);
      c.destroy();
      await stopFull();
    }
  });

  it("an increase that does not fit while the units are held: 1 free unit already taken by another stream -> limit_exceeded; the other stream is untouched", async () => {
    const { f, fake } = await start({ transcode: cpu(1) });
    const a = await connect(f, "plain");
    sendMedia(a, "hevc_8_1080p");
    await waitFor(() => fake.hosts.length === 1, 5000, "first transcoder started");
    client = undefined;
    const b = await connect(f, "plain");
    sendMedia(b, "hevc_8_1080p");
    await waitFor(() => closedEvent(f), 5000, "second closed");
    expect(closedEvent(f)).toMatchObject({ reason: "limit_exceeded" });
    expect(inUse(f)).toBe(1);
    expect(fake.closes).toBe(0);
    a.destroy();
    b.destroy();
  });

  it("non-AAC source audio (a real Opus, FLAC or AC-3 stream, no injection) needs the AAC unit: limit_exceeded without a free unit, +1 unit with one", async () => {
    for (const audio of ["opus", "flac", "ac3"] as SourceAudio[]) {
      {
        const { f, fake } = await start({ transcode: cpu(0) });
        const c = await connect(f, "plain");
        sendMedia(c, "h264_bt709", audio);
        const ev = await waitFor(() => closedEvent(f), 5000, "closed event");
        expect(ev).toMatchObject({ reason: "limit_exceeded" });
        expect(f.closedLogs()[0]).toMatchObject({ detail: "transcode_capacity" });
        expect(fake.hosts).toHaveLength(0);
        c.destroy();
        await stopFull();
      }
      const { f, fake } = await start({ transcode: cpu(1) });
      const c = await connect(f, "plain");
      sendMedia(c, "h264_bt709", audio);
      await waitFor(() => fake.hosts.length === 1, 5000, "transcoder started");
      expect(inUse(f)).toBe(1);
      expect(fake.hosts[0]!.plan).toMatchObject({ renditions: [], audio: { transcode: true, bitrate: 128_000 } });
      c.destroy();
      await waitFor(() => inUse(f) === 0, 5000, "release on close");
      await stopFull();
    }
  });

  it("an extra rendition ladder + compat + audio sum up: HEVC 1080p, 3-entry ladder, Opus -> 5 units", async () => {
    const { f, fake } = await start({ transcode: cpu(5) });
    const c = await connect(f, "ladder3");
    expect(inUse(f)).toBe(3);
    sendMedia(c, "hevc_8_1080p", "opus");
    await waitFor(() => fake.hosts.length === 1, 5000, "transcoder started");
    expect(inUse(f)).toBe(5);
    expect(fake.hosts[0]!.lease.units).toBe(5);
    expect(planUnits(fake.hosts[0]!.plan)).toBe(5);
    c.destroy();
  });

  it("removal of a planned rendition releases its unit (the API T8 calls with updatePlan): 4 -> 2 units after a resolution drop", async () => {
    const { f, fake } = await start({ transcode: cpu(4), keys: { ...KEYS, big: { streamId: "s-big", transcode: LADDER_3 } } });
    const c = await connect(f, "big");
    sendMedia(c, "hevc_8_1080p");
    await waitFor(() => fake.hosts.length === 1, 5000, "transcoder started");
    const host = fake.hosts[0]!;
    expect(inUse(f)).toBe(4); // compat + 720 + 480 + 360
    const u = updatePlan(host.plan, { ...host.plan.source, width: 854, height: 480 });
    expect(u.removed.map((r) => r.height)).toEqual([720, 480]);
    host.lease.releaseUnits(u.removed.length);
    expect(inUse(f)).toBe(2);
    expect(scrape(f).get("engine_transcode_encoders_in_use")).toBe(2);
    c.destroy();
    await waitFor(() => inUse(f) === 0, 5000, "release on close");
    host.lease.releaseUnits(1); // after the close: no effect, no negative count
    expect(inUse(f)).toBe(0);
  });
});

describe("V9 capacity accounting (D20)", () => {
  it("lease / resize / releaseUnits / release: units are exact, a failed increase changes nothing, release is idempotent, a released lease cannot grow", () => {
    const cap = new TranscodeCapacity(3);
    const a = cap.lease(2)!;
    expect([cap.inUse, cap.free, cap.limit]).toEqual([2, 1, 3]);
    expect(cap.lease(2)).toBeUndefined();
    expect(cap.inUse).toBe(2);
    expect(a.resize(4)).toBe(false);
    expect(a.units).toBe(2);
    expect(a.resize(3)).toBe(true);
    expect(cap.inUse).toBe(3);
    expect(a.resize(1)).toBe(true);
    expect(cap.inUse).toBe(1);
    a.releaseUnits(5); // more than held: only what is held
    expect([a.units, cap.inUse]).toEqual([0, 0]);
    const b = cap.lease(3)!;
    b.release();
    b.release();
    expect(cap.inUse).toBe(0);
    expect(b.resize(1)).toBe(false);
    expect(cap.lease(0)).toBeDefined(); // 0 units always fit
    expect(new TranscodeCapacity(0).lease(0)).toBeDefined();
    expect(new TranscodeCapacity(0).lease(1)).toBeUndefined();
  });

  it("the plan's unit count equals what T2 asks for (compat + ladder + audio)", () => {
    const s: PlanSource = { width: 1920, height: 1080, videoCodec: "hvc1", audioCodec: "opus", multitrack: false, h264Tracks: [] };
    expect(planUnits(planTranscode(LADDER_3, s, { compatBitrateKbps: 6000, audioBitrateKbps: 128 }))).toBe(5);
  });
});

describe("V9 encoder probe (D21)", () => {
  const logger = createLogger(() => undefined);
  const cfg = (encoder: "cpu" | "gpu" | "none", gpuProbeIntervalMs = 20) => ({ encoder, ffmpegPath: "ffmpeg", gpuProbeIntervalMs });
  /** A runner that answers from a queue; records its calls. */
  const runner = (...answers: ProbeOutcome[]): { run: ProbeRunner; calls: { path: string; args: readonly string[]; timeout: number }[]; gate: { release: () => void } } => {
    const calls: { path: string; args: readonly string[]; timeout: number }[] = [];
    const gate = { release: () => undefined as void };
    const run: ProbeRunner = async (path, args, timeout) => {
      calls.push({ path, args, timeout });
      await new Promise<void>((r) => (gate.release = r));
      return answers[Math.min(calls.length - 1, answers.length - 1)]!;
    };
    return { run, calls, gate };
  };

  it("a failed probe sets the effective limit to 0 (running leases stay, new ones do not fit); the periodic probe restores it after a success", async () => {
    const cap = new TranscodeCapacity(4);
    const held = cap.lease(1)!;
    const r = runner({ ok: false, detail: "nvenc gone" }, { ok: false }, { ok: true });
    const probe = new EncoderProbe(cfg("gpu"), cap, logger, r.run);
    const first = probe.requestProbe();
    await waitFor(() => r.calls.length === 1, 1000, "probe run");
    r.gate.release();
    expect(await first).toBe(false);
    expect(cap.limit).toBe(0);
    expect(cap.lease(1)).toBeUndefined();
    expect(cap.inUse).toBe(1);
    expect(held.units).toBe(1);
    // the periodic probe: fails once more, then succeeds
    await waitFor(() => r.calls.length === 2, 2000, "periodic probe 1");
    r.gate.release();
    expect(cap.limit).toBe(0);
    await waitFor(() => r.calls.length === 3, 2000, "periodic probe 2");
    r.gate.release();
    await waitFor(() => cap.limit === 4, 2000, "limit restored");
    expect(cap.lease(3)).toBeDefined();
    await new Promise((res) => setTimeout(res, 100));
    expect(r.calls).toHaveLength(3); // no further probes after a success
    probe.stop();
  });

  it("concurrent requests share one in-flight process; a request after it finished runs again", async () => {
    const cap = new TranscodeCapacity(1);
    const r = runner({ ok: true });
    const probe = new EncoderProbe(cfg("gpu"), cap, logger, r.run);
    const all = [probe.requestProbe(), probe.requestProbe(), probe.requestProbe()];
    await waitFor(() => r.calls.length === 1, 1000, "probe run");
    r.gate.release();
    expect(await Promise.all(all)).toEqual([true, true, true]);
    expect(r.calls).toHaveLength(1);
    const again = probe.requestProbe();
    await waitFor(() => r.calls.length === 2, 1000, "second run");
    r.gate.release();
    await again;
    expect(r.calls[0]).toMatchObject({ path: "ffmpeg", timeout: 10_000 });
    expect(r.calls[0]!.args).toEqual([
      "-hide_banner", "-init_hw_device", "cuda=cu", "-filter_hw_device", "cu", "-f", "lavfi", "-i", "testsrc=size=512x288:rate=30", "-frames:v", "1",
      "-vf", "format=nv12,hwupload_cuda,scale_cuda=256:144:format=nv12", "-c:v", "h264_nvenc", "-f", "null", "-",
    ]);
  });

  it("after stop() requestProbe starts no process and answers the last known state; stop() also ends the periodic probe", async () => {
    const cap = new TranscodeCapacity(2);
    const r = runner({ ok: false, detail: "gone" });
    const probe = new EncoderProbe(cfg("gpu"), cap, logger, r.run);
    probe.stop();
    expect(await probe.requestProbe()).toBe(true); // usable (never probed)
    expect(r.calls).toHaveLength(0);
    expect(cap.limit).toBe(2);
    // a failed state stays what it was: still no run
    const first = new EncoderProbe(cfg("gpu"), cap, logger, r.run);
    const p = first.requestProbe();
    await waitFor(() => r.calls.length === 1, 1000, "probe run");
    r.gate.release();
    expect(await p).toBe(false);
    first.stop();
    expect(await first.requestProbe()).toBe(false);
    await new Promise((res) => setTimeout(res, 80));
    expect(r.calls).toHaveLength(1); // neither a new request nor the periodic probe ran
  });

  it("encoder none never probes; cpu probes `ffmpeg -version`", async () => {
    const cap = new TranscodeCapacity(0);
    const r = runner({ ok: true });
    expect(await new EncoderProbe(cfg("none"), cap, logger, r.run).requestProbe()).toBe(true);
    expect(r.calls).toHaveLength(0);
    const cpuProbe = new EncoderProbe(cfg("cpu"), new TranscodeCapacity(1), logger, r.run);
    const p = cpuProbe.requestProbe();
    await waitFor(() => r.calls.length === 1, 1000, "probe run");
    r.gate.release();
    await p;
    expect(r.calls[0]!.args).toEqual(["-version"]);
  });

  it("a runner that throws counts as a failed probe", async () => {
    const cap = new TranscodeCapacity(2);
    const probe = new EncoderProbe(cfg("gpu", 600000), cap, logger, async () => {
      throw new Error("boom");
    });
    expect(await probe.requestProbe()).toBe(false);
    expect(cap.limit).toBe(0);
    probe.stop();
  });

  it("start check: none passes without running anything; cpu and gpu fail with a clear message when the runner fails", async () => {
    const r = runner({ ok: false, detail: "exit 1: Unknown encoder 'h264_nvenc'" });
    await checkEncoderAtStart({ encoder: "none", ffmpegPath: "x", gpuProbeIntervalMs: 1000 }, r.run);
    expect(r.calls).toHaveLength(0);
    const g = checkEncoderAtStart({ encoder: "gpu", ffmpegPath: "/x/ffmpeg", gpuProbeIntervalMs: 1000 }, r.run);
    await waitFor(() => r.calls.length === 1, 1000, "probe run");
    r.gate.release();
    await expect(g).rejects.toThrow(/"gpu".*NVENC probe failed.*\/x\/ffmpeg.*Unknown encoder/);
    expect(r.calls[0]!.timeout).toBe(START_PROBE_TIMEOUT_MS); // D13: the start check waits for a cold CUDA compile
    const c = checkEncoderAtStart({ encoder: "cpu", ffmpegPath: "/x/ffmpeg", gpuProbeIntervalMs: 1000 }, r.run);
    await waitFor(() => r.calls.length === 2, 1000, "probe run");
    r.gate.release();
    await expect(c).rejects.toThrow(/"cpu".*cannot run/);
  });

  it("through the engine: a failed runtime probe zeroes the limit gauge and T1 rejects; a later success restores both", async () => {
    let ok = false;
    const { f } = await start({ transcode: { encoder: "gpu", maxEncoders: 4, gpuProbeIntervalMs: 600000 }, runner: async () => ({ ok }) });
    expect(scrape(f).get("engine_transcode_encoders_limit")).toBe(4);
    expect(await f.transcode.probe.requestProbe()).toBe(false);
    expect(scrape(f).get("engine_transcode_encoders_limit")).toBe(0);
    const c = await connect(f, "ladder2");
    expect(c.onStatus()).toMatchObject({ code: "NetStream.Publish.BadName" });
    expect(scrape(f).get("engine_admissions_total", { result: "transcode_capacity" })).toBe(1);
    c.destroy();
    ok = true;
    expect(await f.transcode.probe.requestProbe()).toBe(true);
    expect(scrape(f).get("engine_transcode_encoders_limit")).toBe(4);
    const c2 = await connect(f, "ladder2");
    expect(c2.onStatus()).toMatchObject({ code: "NetStream.Publish.Start" });
  });
});

describe("V9 metrics (§5) and readiness (R9.3)", () => {
  it("the failure and restart counters are exported with value 0 (incremented in T8); the capacity gauges read 0 without a source", () => {
    const m = createEngineMetrics({ connections: () => 0, drainMode: () => null, subscriptions: () => [] });
    let p = parseProm(m.registry.render());
    expect(p.get("engine_transcoder_failures_total")).toBe(0);
    expect(p.get("engine_transcoder_restarts_total")).toBe(0);
    expect(p.get("engine_transcode_encoders_in_use")).toBe(0);
    expect(p.get("engine_transcode_encoders_limit")).toBe(0);
    m.transcoderFailure();
    m.transcoderRestart();
    m.transcoderRestart();
    p = parseProm(m.registry.render());
    expect([p.get("engine_transcoder_failures_total"), p.get("engine_transcoder_restarts_total")]).toEqual([1, 2]);
  });

  it("full capacity does not make the node not-ready (rtmp.isFull stays false, which is all /health/ready reads besides draining)", async () => {
    const { f } = await start({ transcode: cpu(2) });
    const c = await connect(f, "ladder2");
    expect(f.transcode.capacity.free).toBe(0);
    expect(f.rtmp.isFull()).toBe(false);
    c.destroy();
  });
});
