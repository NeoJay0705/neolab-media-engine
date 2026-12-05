// Transcoding load test (P9 V13, R10.8): `npm run loadtest -- --mode transcode [options]` (run.mjs dispatches here).
// One engine run (hook server, engine with transcode.encoder gpu|cpu and maxEncoders, one metadata subscriber with the D22
// latency tracker, N FFmpeg publishers that stream-copy a 1080p sample). The stream count is stepped (1, 2, 3, ...); each step
// adds one publisher, warms up, then holds a measurement window. Stops at the first stop condition (see README).
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { formatCpuList, hardFdLimit, parseArgs, parseCpuList, percentile, REPO_ROOT, sleep, softFdLimit, spawnPinned, TOOLS_DIR } from "./common.mjs";
import { ensureTranscodeSample } from "./transcode-sample.mjs";

export const TRANSCODE_OPTIONS = {
  mode: "transcode",
  encoder: "gpu | cpu (transcode.encoder; default gpu)",
  "max-encoders": "transcode.maxEncoders (default 8)",
  source: "h264 | hevc (default h264; hevc = E-RTMP, adds the compatibility rendition)",
  "source-fps": "source frame rate (default 60 = R10.5; the P9 runs use 30)",
  ladder: 'hook ladder "height:bitrate:maxFps,..." (default 720:2500000:30,480:1200000:30,360:700000:30); "none" = no ladder',
  counts: "stream counts to step through, comma separated (default 1,2,3,... up to --max-streams)",
  "max-streams": "upper limit of the stream count (default 40)",
  warmup: "warm-up seconds after a stream is admitted (default 15)",
  hold: "measurement window seconds per step (default 60)",
  "latency-limit-ms": "stop when the overall latency p95 exceeds this (default 500)",
  "fps-ratio": "stop when a rendition's output fps falls below this share of the target (default 0.95)",
  t: "metadata.batchMaxWaitMs, also the resolution of the latency measurement (default 1)",
  "tool-cpus": "cpulist of the load tools (default 0,1,8,9)",
  "engine-cpus": "cpulist shared by the engine and its FFmpeg children (default: every other online CPU)",
  out: "output directory (default /tmp/neolab-p9-load/<timestamp>-<encoder>-<source>)",
  label: "free text stored in the results",
  "dump-metadata": "yes: write the raw metadata stream with receive timestamps to <out>/metadata.ndjson (debugging)",
};

const PART_TARGET_MS = 500;
const DEFAULT_LADDER = "720:2500000:30,480:1200000:30,360:700000:30";
const MAX_DRAIN_WAIT_MS = 10000;
const FLUSH_TIMEOUT_MS = 5000;
const CLK_TCK = 100;

const log = (m) => process.stderr.write(`[transcode ${new Date().toISOString().slice(11, 19)}] ${m}\n`);
const r3 = (v) => (v === null || v === undefined || Number.isNaN(v) ? null : Math.round(v * 1000) / 1000);
const r1 = (v) => (v === null || v === undefined || Number.isNaN(v) ? null : Math.round(v * 10) / 10);
const mean = (a) => (a.length === 0 ? null : a.reduce((x, y) => x + y, 0) / a.length);

function intOpt(o, name, def, min = 1) {
  const v = o[name] === undefined ? def : Number(o[name]);
  if (!Number.isInteger(v) || v < min) throw new Error(`--${name} must be an integer >= ${min}`);
  return v;
}

function parseLadder(text) {
  if (text === "none") return [];
  return text.split(",").map((e) => {
    const [h, b, f] = e.split(":").map(Number);
    if (![h, b, f].every((x) => Number.isFinite(x) && x > 0)) throw new Error(`invalid --ladder entry "${e}" (height:bitrate:maxFps)`);
    return { height: h, bitrate: b, maxFrameRate: f };
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function parseProm(text) {
  const out = new Map();
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const i = line.lastIndexOf(" ");
    out.set(line.slice(0, i), Number(line.slice(i + 1)));
  }
  return out;
}

async function scrape(port) {
  const r = await fetch(`http://127.0.0.1:${port}/metrics`);
  if (r.status !== 200) throw new Error(`/metrics status ${r.status}`);
  const m = parseProm(await r.text());
  const get = (k) => m.get(k) ?? 0;
  const prefix = (p) => Object.fromEntries([...m].filter(([k]) => k.startsWith(p)).map(([k, v]) => [k.slice(p.length).replace(/["}]/g, ""), v]));
  return {
    connections: get("engine_rtmp_connections"),
    failures: get("engine_transcoder_failures_total"),
    restarts: get("engine_transcoder_restarts_total"),
    encodersInUse: get("engine_transcode_encoders_in_use"),
    encodersLimit: get("engine_transcode_encoders_limit"),
    admissions: prefix("engine_admissions_total{result="),
    closed: prefix("engine_connections_closed_total{reason="),
    cpuSeconds: get("engine_process_cpu_seconds_total"),
    rss: get('engine_memory_bytes{type="rss"}'),
    active: get("engine_event_loop_active_seconds_total"),
    idle: get("engine_event_loop_idle_seconds_total"),
  };
}
const deltaMap = (a, b) => Object.fromEntries(Object.keys({ ...a, ...b }).map((k) => [k, (b[k] ?? 0) - (a[k] ?? 0)]).filter(([, v]) => v !== 0));

// ------------------------------------------------------------------------------------------------ /proc sampling

function readProcStat() {
  const out = new Map();
  for (const line of readFileSync("/proc/stat", "utf8").split("\n")) {
    const m = /^cpu(\d+) (.*)$/.exec(line);
    if (m === null) continue;
    const f = m[2].trim().split(/\s+/).slice(0, 8).map(Number);
    const total = f.reduce((a, b) => a + b, 0);
    out.set(Number(m[1]), { busy: total - f[3] - f[4], total });
  }
  return out;
}
function cpuUtil(a, b, cpus) {
  let busy = 0;
  let total = 0;
  for (const c of cpus) {
    busy += b.get(c).busy - a.get(c).busy;
    total += b.get(c).total - a.get(c).total;
  }
  return total === 0 ? 0 : busy / total;
}

/** CPU seconds of a process and of its descendants (FFmpeg), accumulated across processes that come and go. */
class TreeSampler {
  constructor(rootPid) {
    this.root = rootPid;
    this.last = new Map(); // pid -> ticks
    this.engine = 0;
    this.children = 0;
    this.maxChildren = 0;
    this.timer = null;
  }
  scan() {
    const procs = new Map(); // pid -> {ppid, ticks, comm}
    for (const d of readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const s = readFileSync(`/proc/${d}/stat`, "utf8");
        const close = s.lastIndexOf(")");
        const f = s.slice(close + 2).split(" ");
        // ticks = utime + stime only (cutime/cstime would count reaped FFmpeg children a second time)
        procs.set(Number(d), { ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]), comm: s.slice(s.indexOf("(") + 1, close) });
      } catch {
        /* process gone */
      }
    }
    return procs;
  }
  snapshot() {
    const procs = this.scan();
    const tree = new Set([this.root]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [pid, p] of procs) if (!tree.has(pid) && tree.has(p.ppid)) (tree.add(pid), (grew = true));
    }
    let alive = 0;
    for (const pid of tree) {
      const p = procs.get(pid);
      const d = p.ticks - (this.last.get(pid) ?? 0);
      this.last.set(pid, p.ticks);
      if (pid === this.root) this.engine += d / CLK_TCK;
      else {
        this.children += d / CLK_TCK;
        alive++;
      }
    }
    this.maxChildren = Math.max(this.maxChildren, alive);
    return { engine: this.engine, children: this.children, alive };
  }
  start(ms = 1000) {
    this.timer = setInterval(() => this.snapshot(), ms);
    this.timer.unref();
  }
  stop() {
    clearInterval(this.timer);
  }
}

/** `nvidia-smi dmon -s um -d 1`: per-second GPU utilization, encoder/decoder utilization and framebuffer MB. */
class GpuMonitor {
  constructor() {
    this.samples = [];
    this.proc = null;
    this.ok = false;
  }
  start() {
    if (spawnSync("nvidia-smi", ["-L"], { encoding: "utf8" }).status !== 0) return;
    this.ok = true;
    this.proc = spawn("nvidia-smi", ["dmon", "-s", "um", "-d", "1"], { stdio: ["ignore", "pipe", "ignore"] });
    let rest = "";
    this.proc.stdout.on("data", (d) => {
      rest += d.toString();
      let nl;
      while ((nl = rest.indexOf("\n")) !== -1) {
        const line = rest.slice(0, nl).trim();
        rest = rest.slice(nl + 1);
        if (line === "" || line.startsWith("#")) continue;
        const f = line.split(/\s+/).map(Number);
        if (f.length >= 8 && f.every((x) => Number.isFinite(x))) this.samples.push({ t: performance.now(), sm: f[1], mem: f[2], enc: f[3], dec: f[4], fb: f[7] });
      }
    });
  }
  window(t0, t1) {
    const s = this.samples.filter((x) => x.t >= t0 && x.t <= t1);
    if (!this.ok || s.length === 0) return null;
    const col = (k) => s.map((x) => x[k]);
    return {
      samples: s.length,
      gpu_util_pct: { mean: r1(mean(col("sm"))), max: Math.max(...col("sm")) },
      mem_util_pct: { mean: r1(mean(col("mem"))), max: Math.max(...col("mem")) },
      enc_util_pct: { mean: r1(mean(col("enc"))), max: Math.max(...col("enc")) },
      dec_util_pct: { mean: r1(mean(col("dec"))), max: Math.max(...col("dec")) },
      fb_used_mb: { mean: r1(mean(col("fb"))), max: Math.max(...col("fb")) },
    };
  }
  nvencSessions() {
    const r = spawnSync("nvidia-smi", ["--query-gpu=encoder.stats.sessionCount,encoder.stats.averageFps,encoder.stats.averageLatency", "--format=csv,noheader,nounits"], { encoding: "utf8" });
    if (r.status !== 0) return null;
    const [n, fps, lat] = r.stdout.trim().split(",").map(Number);
    return { sessions: n, average_fps: fps, average_latency_us: lat };
  }
  stop() {
    this.proc?.kill("SIGKILL");
  }
}

// ------------------------------------------------------------------------------------------------ small process helpers

const children = new Set();
function track(child) {
  children.add(child.proc);
  void child.exit.then(() => children.delete(child.proc));
  return child;
}
process.on("exit", () => {
  for (const p of children) p.kill("SIGKILL");
});

async function stopChild(child, signal = "SIGTERM", timeoutMs = 5000) {
  if (child.proc.exitCode !== null || child.proc.signalCode !== null) return child.exit;
  child.proc.kill(signal);
  const r = await Promise.race([child.exit, sleep(timeoutMs).then(() => null)]);
  if (r !== null) return r;
  child.proc.kill("SIGKILL");
  return child.exit;
}

function ask(tool, msg) {
  return new Promise((resolve, reject) => {
    const onMessage = (m) => {
      if (m.type === "report") {
        cleanup();
        resolve(m);
      }
    };
    const onExit = () => {
      cleanup();
      reject(new Error(`${tool.name} exited`));
    };
    const cleanup = () => {
      tool.proc.off("message", onMessage);
      tool.proc.off("exit", onExit);
    };
    tool.proc.on("message", onMessage);
    tool.proc.on("exit", onExit);
    tool.proc.send(msg);
  });
}

function startSubscriber(cpus, fdLimit) {
  const child = track(spawnPinned(cpus, process.execPath, [join(TOOLS_DIR, "transcode-subscriber.mjs")], { stdio: ["ignore", "inherit", "inherit", "ipc"], fdLimit }));
  const tool = { name: "subscriber", proc: child.proc, exit: child.exit, ended: null };
  child.proc.on("message", (m) => {
    if (m.type === "ended") tool.ended = m.reason;
  });
  return new Promise((resolve, reject) => {
    child.proc.once("message", (m) => (m.type === "started" ? resolve(tool) : reject(new Error("subscriber: unexpected first message"))));
    void child.exit.then((r) => reject(new Error(`subscriber exited at start: ${JSON.stringify(r)}`)));
  });
}

function countLines(path, needle) {
  return readFileSync(path, "utf8").split("\n").filter((l) => l.includes(needle)).length;
}

function dist(values) {
  const s = [...values].sort((a, b) => a - b);
  return { n: s.length, min: s[0] ?? null, p50: percentile(s, 50), p95: percentile(s, 95), max: s.at(-1) ?? null };
}

// ------------------------------------------------------------------------------------------------ main

export async function runTranscode(argv) {
  const o = parseArgs(argv, Object.fromEntries(Object.keys(TRANSCODE_OPTIONS).map((k) => [k, 1])));
  const encoder = o.encoder ?? "gpu";
  if (encoder !== "gpu" && encoder !== "cpu") throw new Error("--encoder must be gpu or cpu");
  const source = o.source ?? "h264";
  const sourceFps = intOpt(o, "source-fps", 60);
  const maxEncoders = intOpt(o, "max-encoders", 8, 0);
  const ladder = parseLadder(o.ladder ?? DEFAULT_LADDER);
  const maxStreams = intOpt(o, "max-streams", 40);
  const counts = o.counts === undefined ? Array.from({ length: maxStreams }, (_, i) => i + 1) : o.counts.split(",").map((c) => (/^\d+$/.test(c.trim()) ? Number(c) : NaN));
  if (counts.length === 0 || counts.some((c, i) => !Number.isSafeInteger(c) || c < 1 || (i > 0 && c <= counts[i - 1]))) throw new Error(`--counts must be strictly increasing positive integers (got ${JSON.stringify(o.counts)})`);
  const warmup = intOpt(o, "warmup", 15, 0);
  const hold = intOpt(o, "hold", 60, 1);
  const latencyLimit = Number(o["latency-limit-ms"] ?? 500);
  const fpsRatio = Number(o["fps-ratio"] ?? 0.95);
  const t = intOpt(o, "t", 1);
  const online = parseCpuList(readFileSync("/sys/devices/system/cpu/online", "utf8"));
  const toolCpus = parseCpuList(o["tool-cpus"] ?? "0,1,8,9");
  const engineCpus = o["engine-cpus"] === undefined ? online.filter((c) => !toolCpus.includes(c)) : parseCpuList(o["engine-cpus"]);
  if (engineCpus.length === 0 || toolCpus.length === 0) throw new Error("no CPU left for the engine or the tools");
  const engineBin = process.env.ENGINE_BIN || undefined; // non-Node engine executable; only the start is adapted (the scrape still needs the Node-only event-loop metrics)
  if (engineBin === undefined) {
    if (!existsSync(join(REPO_ROOT, "dist", "main.js"))) throw new Error("dist/main.js is missing: run `npm run build` first");
  } else if (!existsSync(engineBin)) throw new Error(`ENGINE_BIN ${engineBin} does not exist`);
  spawnSync("taskset", ["-a", "-c", "-p", formatCpuList(toolCpus), String(process.pid)]);
  const need = 8 * Math.max(...counts) + 1024;
  let fdLimit;
  if (softFdLimit() < need && hardFdLimit() >= need) fdLimit = need;

  const sample = ensureTranscodeSample({ codec: source, fps: sourceFps }, toolCpus);
  const srcHeight = 1080;
  const kept = ladder.filter((l) => l.height < srcHeight);
  const expectLabels = [...kept.map((l) => `transcode-${l.height}p`), ...(source === "hevc" ? [`compat-${srcHeight}p`] : [])];
  const targetFps = (label) => {
    const m = /^transcode-(\d+)p$/.exec(label);
    if (m === null) return sourceFps; // compat: the source frame rate
    const l = kept.find((x) => x.height === Number(m[1]));
    return Math.min(l.maxFrameRate, sourceFps);
  };
  const encodersPerStream = expectLabels.length + 0; // the source AAC is passed through (no audio encoder)

  const startedAt = new Date();
  const runDir = o.out ?? `/tmp/neolab-p9-load/${startedAt.toISOString().replace(/[:.]/g, "-")}-${encoder}-${source}${sourceFps}`;
  mkdirSync(runDir, { recursive: true });
  const publisherLogFd = openSync(join(runDir, "publishers.log"), "w");
  const res = {
    mode: "transcode",
    started_at: startedAt.toISOString(),
    label: o.label ?? null,
    machine: { cpu: readFileSync("/proc/cpuinfo", "utf8").match(/model name\s*:\s*(.*)/)?.[1] ?? null, online_cpus: online.length, ffmpeg: spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).stdout.split("\n")[0], gpu: spawnSync("nvidia-smi", ["--query-gpu=name,driver_version", "--format=csv,noheader"], { encoding: "utf8" }).stdout.trim() || null },
    options: {
      encoder, max_encoders: maxEncoders, source, source_fps: sourceFps, ladder, counts, warmup_s: warmup, hold_s: hold, latency_limit_ms: latencyLimit, fps_ratio: fpsRatio,
      batch_wait_ms: t, part_target_ms: PART_TARGET_MS, expected_renditions: expectLabels, encoders_per_stream: encodersPerStream,
    },
    cpus: { tools: formatCpuList(toolCpus), engine_and_ffmpeg: formatCpuList(engineCpus) },
    sample: { path: sample.path, ...sample.meta },
    latency_method:
      "metadata stream (protocol v2) `part` messages, local receive timestamp of the chunk carrying the batch; latency = receive time of a transcoded part's `part` message minus that of the source (rendition 0) part of the same connection with the same msn and the same start offset inside the segment (+-2 ms): every segment's part 0 and any other coincident start; gap parts excluded; resolution = batch wait T",
    steps: [],
    stop: null,
    engine_exit: null,
    errors: [],
  };
  const persist = () => {
    writeFileSync(join(runDir, "results.json"), JSON.stringify(res, null, 2) + "\n");
    writeFileSync(join(runDir, "summary.txt"), summaryText(res));
  };

  const publishers = [];
  const publisherExits = [];
  let stoppingPublishers = false;
  const secrets = { hook: `hook-${Math.random().toString(36).slice(2)}`, control: `control-${Math.random().toString(36).slice(2)}`, metadata: `metadata-${Math.random().toString(36).slice(2)}` };
  let hook = null;
  let engine = null;
  let sub = null;
  let gpu = null;
  let tree = null;

  try {
    const keys = {};
    for (let i = 1; i <= Math.max(...counts); i++) keys[`key-${i}`] = ladder.length === 0 ? `stream-${i}` : { streamId: `stream-${i}`, transcode: ladder };
    const hookCfg = join(runDir, "hook-config.json");
    writeFileSync(hookCfg, JSON.stringify({ secret: secrets.hook, keys, controlSecret: secrets.control }));
    hook = track(spawnPinned(toolCpus, process.execPath, [join(REPO_ROOT, "examples", "hook-server", "server.mjs"), "--config", hookCfg, "--port", "0"], { stdio: ["ignore", "pipe", "inherit"], fdLimit }));
    const hookPort = await new Promise((resolve, reject) => {
      let buf = "";
      hook.proc.stdout.on("data", (d) => {
        buf += d.toString();
        const m = /listening on [^:\s]+:(\d+)/.exec(buf);
        if (m !== null) resolve(Number(m[1]));
      });
      void hook.exit.then(() => reject(new Error("hook server exited at start")));
      setTimeout(() => reject(new Error("hook server start timeout")), 10000).unref();
    });

    const ports = { rtmp: await freePort(), http: await freePort(), control: await freePort(), metrics: await freePort() };
    const cfgPath = join(runDir, "engine-config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          nodeId: "loadtest-node",
          rtmp: { host: "127.0.0.1", port: ports.rtmp },
          hook: { url: `http://127.0.0.1:${hookPort}/hook`, secret: secrets.hook, timeoutMs: 3000 },
          http: { host: "127.0.0.1", port: ports.http },
          hls: { partTargetMs: PART_TARGET_MS },
          control: { host: "127.0.0.1", port: ports.control, secret: secrets.control },
          metadata: { secret: secrets.metadata, batchMaxMessages: 100, batchMaxWaitMs: t },
          events: { url: `http://127.0.0.1:${hookPort}/events`, timeoutMs: 3000 },
          advertise: { mediaUrl: `http://127.0.0.1:${ports.http}`, controlUrl: `http://127.0.0.1:${ports.control}` },
          shutdown: { flushTimeoutMs: FLUSH_TIMEOUT_MS, maxDrainWaitMs: MAX_DRAIN_WAIT_MS },
          metrics: { enabled: true, host: "127.0.0.1", port: ports.metrics },
          transcode: { encoder, ffmpegPath: "ffmpeg", maxEncoders },
        },
        null,
        2,
      ),
    );
    const logPath = join(runDir, "engine.log");
    res.engine_log = logPath;
    const logFd = openSync(logPath, "w");
    const engineSpawn = { stdio: ["ignore", logFd, logFd], cwd: REPO_ROOT, fdLimit };
    engine = track(engineBin !== undefined ? spawnPinned(engineCpus, engineBin, ["--config", cfgPath], engineSpawn) : spawnPinned(engineCpus, process.execPath, [join(REPO_ROOT, "dist", "main.js"), "--config", cfgPath], engineSpawn));
    closeSync(logFd);
    let engineExited = false;
    void engine.exit.then(() => (engineExited = true));
    for (const end = Date.now() + 70000; ; await sleep(100)) {
      if (engineExited) throw new Error(`engine exited at start (see ${logPath})`);
      if (readFileSync(logPath, "utf8").includes('"rtmp listening"')) break;
      if (Date.now() > end) throw new Error("engine start timeout");
    }
    log(`engine up pid ${engine.proc.pid} (rtmp ${ports.rtmp}, metrics ${ports.metrics}); encoder ${encoder} maxEncoders ${maxEncoders}; source ${source} 1080p${sourceFps}; ladder ${JSON.stringify(ladder.map((l) => l.height))}`);
    const control = async (path) => {
      const r = await fetch(`http://127.0.0.1:${ports.control}${path}`, { headers: { Authorization: `Bearer ${secrets.control}` } });
      if (r.status !== 200) throw new Error(`control ${path}: status ${r.status}`);
      return r.json();
    };

    sub = await startSubscriber(toolCpus, fdLimit);
    sub.proc.send({ cmd: "init", control: `http://127.0.0.1:${ports.control}`, secret: secrets.metadata, dump: o["dump-metadata"] === "yes" ? join(runDir, "metadata.ndjson") : undefined });
    gpu = new GpuMonitor();
    gpu.start();
    tree = new TreeSampler(engine.proc.pid);
    tree.start(1000);
    const base0 = await scrape(ports.metrics);
    res.engine_metrics_start = { encoders_limit: base0.encodersLimit };

    for (const count of counts) {
      if (engineExited) throw new Error("engine exited unexpectedly");
      if (sub.proc.exitCode !== null) throw new Error("subscriber exited unexpectedly");
      const step = { streams: count, outcome: "ok", reasons: [] };
      res.steps.push(step);
      const tStep0 = performance.now();
      const mStep0 = await scrape(ports.metrics);
      const failLines0 = countLines(logPath, '"transcoder session failed"');
      const errLines0 = countLines(logPath, '"level":"error"');

      // New publishers: up to `count` of them (a step may add several, e.g. `--counts 1,3`).
      const newIdx = [];
      while (publishers.length < count) {
        const index = publishers.length + 1;
        newIdx.push(index);
        log(`step ${count}: starting publisher key-${index}`);
        const p = track(spawnPinned(toolCpus, "ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-re", "-stream_loop", "-1", "-i", sample.path, ...sample.publishArgs, `rtmp://127.0.0.1:${ports.rtmp}/live/key-${index}`], { stdio: ["ignore", "ignore", publisherLogFd], fdLimit }));
        void p.exit.then((r) => {
          if (!stoppingPublishers) publisherExits.push({ index, at: new Date().toISOString(), ...r, error: r.error?.message });
        });
        publishers.push(p);
      }

      // Admission: wait until every new connection is ready, then the warm-up; a failed admission ends the run.
      let admitted = false;
      const everReady = new Set();
      const deadline = Date.now() + 30000 + warmup * 1000 + 5000 * newIdx.length;
      let readyAt = null;
      for (;;) {
        if (engineExited) throw new Error("engine exited unexpectedly");
        const conns = (await control("/v1/connections")).connections;
        let allReady = true;
        let vanished = false;
        for (const index of newIdx) {
          const mine = conns.find((c) => c.streamId === `stream-${index}`);
          if (mine?.state === "ready") everReady.add(index);
          else allReady = false;
          if (mine === undefined && everReady.has(index)) vanished = true;
        }
        if (allReady) readyAt ??= Date.now();
        else readyAt = null;
        if (publisherExits.length > 0 || vanished || Date.now() > deadline) break;
        if (readyAt !== null && Date.now() - readyAt >= warmup * 1000) {
          admitted = true;
          break;
        }
        await sleep(250);
      }
      const mAdm = await scrape(ports.metrics);
      step.admission = {
        admitted,
        admissions_delta: deltaMap(mStep0.admissions, mAdm.admissions),
        closed_delta: deltaMap(mStep0.closed, mAdm.closed),
        connections: mAdm.connections,
        encoders_in_use: mAdm.encodersInUse,
        encoders_limit: mAdm.encodersLimit,
      };
      if (!admitted) {
        const ad = step.admission;
        step.outcome = "admission_failed";
        const why = ad.admissions_delta.transcode_capacity > 0 ? "T1 rejected: transcode_capacity" : ad.closed_delta.limit_exceeded > 0 ? "T2 closed: limit_exceeded" : ad.closed_delta.rejected > 0 ? "closed: rejected" : "publisher/connection ended";
        step.reasons.push(`admission of stream(s) ${newIdx.join(",")} (step ${count}) failed (${why}); publisher exits ${JSON.stringify(publisherExits)}`);
        res.stop = { condition: "admission_failed", streams: count, detail: step.reasons[0] };
        // Metrics of the failing admission with the previous streams still running (for the failure record).
        step.failures_delta = mAdm.failures - mStep0.failures;
        step.restarts_delta = mAdm.restarts - mStep0.restarts;
        persist();
        break;
      }

      // Measurement window.
      log(`step ${count}: admitted; measuring ${hold} s`);
      const ids0 = (await control("/v1/connections")).connections.map((c) => c.connectionId).sort();
      const cpu0 = readProcStat();
      const tw0 = performance.now();
      const [m0, tr0] = [await scrape(ports.metrics), tree.snapshot()];
      sub.proc.send({ cmd: "window_start" });
      const failWin0 = countLines(logPath, '"transcoder session failed"');
      await sleep(hold * 1000);
      const cpu1 = readProcStat();
      const tw1 = performance.now();
      const tr1 = tree.snapshot();
      const m1 = await scrape(ports.metrics);
      const subRep = await ask(sub, { cmd: "window_end" });
      const ids1 = (await control("/v1/connections")).connections.map((c) => c.connectionId).sort();
      const seconds = (tw1 - tw0) / 1000;
      const failLines1 = countLines(logPath, '"transcoder session failed"');

      // Latency (D22).
      const byLabel = new Map();
      for (const l of subRep.latencies) {
        if (!byLabel.has(l.label)) byLabel.set(l.label, []);
        byLabel.get(l.label).push(l.latencyMs);
      }
      const perRendition = {};
      for (const [label, v] of [...byLabel].sort()) perRendition[label] = dist(v);
      const overall = dist(subRep.latencies.map((l) => l.latencyMs));
      const worst = Object.entries(perRendition).sort((a, b) => b[1].p95 - a[1].p95)[0] ?? null;
      step.latency_ms = { overall, per_rendition: perRendition, worst_rendition_p95: worst === null ? null : { rendition: worst[0], p95: worst[1].p95, max: worst[1].max } };

      // Output fps (segment_end.frameRate, mean of the complete segments of the window) and media rate per rendition.
      const fpsByLabel = {};
      for (const label of new Set(subRep.segEnds.map((s) => s.label))) {
        const perConn = new Map();
        for (const s of subRep.segEnds.filter((x) => x.label === label)) {
          if (!perConn.has(s.connectionId)) perConn.set(s.connectionId, []);
          perConn.get(s.connectionId).push(s.frameRate);
        }
        const connMeans = [...perConn.values()].map(mean);
        const target = label === "source" ? sourceFps : targetFps(label);
        const part = subRep.parts[label] ?? { count: 0, gaps: 0, mediaSec: 0 };
        fpsByLabel[label] = {
          target_fps: target,
          mean_fps: r3(mean(connMeans)),
          min_stream_fps: r3(Math.min(...connMeans)),
          min_segment_fps: r3(Math.min(...[...perConn.values()].flat())),
          ratio_min: r3(Math.min(...connMeans) / target),
          segments: subRep.segEnds.filter((x) => x.label === label).length,
          parts: part.count,
          gap_parts: part.gaps,
          media_seconds_per_s_per_stream: r3(part.mediaSec / seconds / count),
        };
      }
      step.fps = fpsByLabel;

      // Encoder errors, CPU, GPU.
      step.encoder_errors = {
        failures_delta_window: m1.failures - m0.failures,
        restarts_delta_window: m1.restarts - m0.restarts,
        failures_delta_step: m1.failures - mStep0.failures,
        restarts_delta_step: m1.restarts - mStep0.restarts,
        ffmpeg_failure_log_lines_step: failLines1 - failLines0,
        ffmpeg_failure_log_lines_window: failLines1 - failWin0,
        engine_error_log_lines_step: countLines(logPath, '"level":"error"') - errLines0,
        closed_delta: deltaMap(mStep0.closed, m1.closed),
      };
      const cpuSet = cpuUtil(cpu0, cpu1, engineCpus);
      step.cpu = {
        engine_cores: r3((tr1.engine - tr0.engine) / seconds),
        ffmpeg_cores: r3((tr1.children - tr0.children) / seconds),
        total_cores: r3((tr1.engine + tr1.children - tr0.engine - tr0.children) / seconds),
        total_pct_of_one_core: r1(((tr1.engine + tr1.children - tr0.engine - tr0.children) / seconds) * 100),
        engine_pct_of_one_core: r1(((tr1.engine - tr0.engine) / seconds) * 100),
        ffmpeg_pct_of_one_core: r1(((tr1.children - tr0.children) / seconds) * 100),
        engine_cpuset_util_pct: r1(cpuSet * 100),
        engine_cpuset_threads: engineCpus.length,
        ffmpeg_processes_alive: tr1.alive,
        engine_metric_cpu_cores: r3((m1.cpuSeconds - m0.cpuSeconds) / seconds),
        engine_elu: r3((m1.active - m0.active) / (m1.active - m0.active + (m1.idle - m0.idle))),
        tool_cpuset_util_pct: r1(cpuUtil(cpu0, cpu1, toolCpus) * 100),
        subscriber_elu: r3(subRep.elu),
      };
      step.gpu = { ...gpu.window(tw0, tw1), nvenc_at_window_end: gpu.nvencSessions() };
      step.encoders = { in_use_start: m0.encodersInUse, in_use_end: m1.encodersInUse, limit: m1.encodersLimit, expected_in_use: count * encodersPerStream };
      step.engine = { rss_mb: r1(m1.rss / 1e6), connections_start: m0.connections, connections_end: m1.connections };
      step.window = { seconds: r3(seconds), start: new Date(Date.now() - hold * 1000).toISOString() };
      step.metadata_messages = subRep.messages;
      step.playlist_check = await playlistCheck(ports.http, ids1[0]).catch((e) => ({ error: String(e.message ?? e) }));

      // Stop conditions.
      const stop = [];
      if (publisherExits.length > 0) stop.push({ condition: "stream_failed", detail: `publisher exited: ${JSON.stringify(publisherExits[0])}` });
      if (JSON.stringify(ids0) !== JSON.stringify(ids1) || m1.connections !== count) stop.push({ condition: "stream_failed", detail: `connections ${m0.connections} -> ${m1.connections} (expected ${count}), ids same: ${JSON.stringify(ids0) === JSON.stringify(ids1)}` });
      if (subRep.ended !== null || sub.ended !== null) stop.push({ condition: "subscription_ended", detail: subRep.ended ?? sub.ended });
      if (step.encoder_errors.failures_delta_step > 0 || step.encoder_errors.restarts_delta_step > 0 || step.encoder_errors.ffmpeg_failure_log_lines_step > 0) {
        stop.push({ condition: "encoder_errors", detail: `failures +${step.encoder_errors.failures_delta_step}, restarts +${step.encoder_errors.restarts_delta_step}, failure log lines ${step.encoder_errors.ffmpeg_failure_log_lines_step}` });
      }
      const missing = expectLabels.filter((l) => fpsByLabel[l] === undefined || (step.latency_ms.per_rendition[l]?.n ?? 0) === 0);
      if (missing.length > 0) stop.push({ condition: "no_output", detail: `no latency samples or complete segments in the window for ${missing.join(", ")}` });
      if (overall.p95 !== null && overall.p95 > latencyLimit) stop.push({ condition: "latency", detail: `overall p95 ${overall.p95} ms > ${latencyLimit} ms (worst rendition ${worst?.[0]} p95 ${worst?.[1].p95} ms)` });
      for (const [label, f] of Object.entries(fpsByLabel)) if (label !== "source" && f.ratio_min < fpsRatio) stop.push({ condition: "fps", detail: `${label}: min stream fps ${f.min_stream_fps} / target ${f.target_fps} = ${f.ratio_min} < ${fpsRatio}` });
      if (step.cpu.tool_cpuset_util_pct > 90 || subRep.elu > 0.8) step.tools_may_be_limit = true;
      step.stop_conditions = stop;
      if (stop.length > 0) {
        step.outcome = "stop";
        step.reasons = stop.map((s) => `${s.condition}: ${s.detail}`);
        res.stop = { condition: stop[0].condition, streams: count, detail: stop.map((s) => `${s.condition}: ${s.detail}`).join("; "), all: stop };
      }
      persist();
      if (stop.length > 0) break;
    }
    if (res.stop === null) res.stop = { condition: "counts_exhausted", streams: counts.at(-1), detail: "no stop condition within the given counts" };
  } catch (err) {
    res.errors.push(String(err.stack ?? err));
    log(`error: ${err.message}`);
  } finally {
    tree?.stop();
    gpu?.stop();
    stoppingPublishers = true;
    if (sub) void stopChild(sub, "SIGTERM", 2000);
    await Promise.all(publishers.map((p) => stopChild(p, "SIGTERM", 5000)));
    if (engine) {
      engine.proc.kill("SIGTERM");
      const r = await Promise.race([engine.exit, sleep(MAX_DRAIN_WAIT_MS + FLUSH_TIMEOUT_MS + 15000).then(() => null)]);
      if (r === null) {
        engine.proc.kill("SIGKILL");
        res.engine_exit = { code: null, signal: "SIGKILL", clean: false };
      } else res.engine_exit = { code: r.code, signal: r.signal, clean: r.code === 0 };
    }
    if (hook) await stopChild(hook, "SIGTERM", 3000);
    if (res.engine_log) {
      const lines = readFileSync(res.engine_log, "utf8").split("\n");
      const fails = lines.filter((l) => l.includes('"transcoder session failed"'));
      res.engine_log_stats = { transcoder_session_failed_lines: fails.length, error_lines: lines.filter((l) => l.includes('"level":"error"')).length, first_failures: fails.slice(0, 3).map((l) => l.slice(0, 1200)) };
    }
    closeSync(publisherLogFd);
    res.publisher_exits = publisherExits;
    res.max_ffmpeg_children = tree?.maxChildren ?? null;
    persist();
  }
  log(`results: ${join(runDir, "results.json")}`);
  log(`summary: ${join(runDir, "summary.txt")}`);
  if (res.errors.length > 0) process.exitCode = 1;
  return res;
}

async function playlistCheck(httpPort, connectionId) {
  const base = `http://127.0.0.1:${httpPort}/live/${connectionId}/`;
  const m = await fetch(`${base}master.m3u8`);
  const text = await m.text();
  const out = { master_status: m.status, variants: [] };
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const r = await fetch(new URL(line, base));
    const body = await r.text();
    out.variants.push({ uri: line, status: r.status, parts: (body.match(/#EXT-X-PART:/g) ?? []).length, gap_tags: (body.match(/#EXT-X-GAP|GAP=YES/g) ?? []).length, discontinuities: (body.match(/#EXT-X-DISCONTINUITY\b(?!-)/g) ?? []).length });
  }
  out.stream_inf = (text.match(/#EXT-X-STREAM-INF/g) ?? []).length;
  return out;
}

export function summaryText(res) {
  const L = [];
  const o = res.options;
  L.push(`Transcode load test ${res.started_at}${res.label ? ` [${res.label}]` : ""}`);
  L.push(`machine: ${res.machine.cpu}, ${res.machine.online_cpus} threads; ${res.machine.gpu ?? "no GPU"}; ${res.machine.ffmpeg}`);
  L.push(`encoder ${o.encoder}, maxEncoders ${o.max_encoders}, source ${o.source} 1080p${o.source_fps} (${res.sample.totalBitrateBps / 1e6} Mbps), ladder ${o.ladder.map((l) => `${l.height}p@${l.bitrate / 1e6}M/${l.maxFrameRate}fps`).join(" ") || "none"}, ${o.encoders_per_stream} encoders/stream`);
  L.push(`CPUs: tools ${res.cpus.tools}; engine+ffmpeg ${res.cpus.engine_and_ffmpeg}; warm-up ${o.warmup_s} s, hold ${o.hold_s} s, T ${o.batch_wait_ms} ms`);
  L.push(`latency: ${res.latency_method}`, "");
  for (const s of res.steps) {
    L.push(`== ${s.streams} stream(s): ${s.outcome}${s.reasons.length ? " - " + s.reasons.join("; ") : ""}`);
    if (s.admission) L.push(`   admission: admitted=${s.admission.admitted} admissions_delta=${JSON.stringify(s.admission.admissions_delta)} closed_delta=${JSON.stringify(s.admission.closed_delta)} encoders_in_use=${s.admission.encoders_in_use}/${s.admission.encoders_limit}`);
    if (s.latency_ms) {
      const l = s.latency_ms;
      L.push(`   latency ms overall n=${l.overall.n} p50=${l.overall.p50} p95=${l.overall.p95} max=${l.overall.max}`);
      for (const [k, v] of Object.entries(l.per_rendition)) L.push(`     ${k}: n=${v.n} p50=${v.p50} p95=${v.p95} max=${v.max}`);
      L.push(`   fps (mean/min stream, target): ${Object.entries(s.fps).map(([k, f]) => `${k} ${f.mean_fps}/${f.min_stream_fps} (${f.target_fps})${f.gap_parts ? ` gaps=${f.gap_parts}` : ""}`).join("; ")}`);
      const e = s.encoder_errors;
      L.push(`   encoder errors: failures +${e.failures_delta_step}, restarts +${e.restarts_delta_step}, failure log lines ${e.ffmpeg_failure_log_lines_step}, encoders_in_use ${s.encoders.in_use_end}`);
      const c = s.cpu;
      L.push(`   CPU: engine ${c.engine_pct_of_one_core} %, ffmpeg ${c.ffmpeg_pct_of_one_core} % (of one core; total ${c.total_pct_of_one_core} %, cpuset ${c.engine_cpuset_util_pct} % of ${c.engine_cpuset_threads} threads), engine metric CPU ${c.engine_metric_cpu_cores} cores, tools ${c.tool_cpuset_util_pct} %`);
      if (s.gpu?.gpu_util_pct) L.push(`   GPU: util ${s.gpu.gpu_util_pct.mean}/${s.gpu.gpu_util_pct.max} %, enc ${s.gpu.enc_util_pct.mean}/${s.gpu.enc_util_pct.max} %, dec ${s.gpu.dec_util_pct.mean}/${s.gpu.dec_util_pct.max} %, mem ${s.gpu.fb_used_mb.max} MB (mean/max); NVENC sessions ${s.gpu.nvenc_at_window_end?.sessions}`);
    }
  }
  L.push("", `stop: ${res.stop ? `${res.stop.condition} at ${res.stop.streams} stream(s) - ${res.stop.detail}` : "(none)"}`);
  L.push(`engine exit: ${JSON.stringify(res.engine_exit)}; log stats ${JSON.stringify(res.engine_log_stats ?? {}).slice(0, 300)}`);
  for (const e of res.errors ?? []) L.push(`ERROR: ${e.split("\n")[0]}`);
  return L.join("\n") + "\n";
}
