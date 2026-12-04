// Load-test orchestrator (P4 design §5.5). Usage: npm run loadtest -- --mode smoke|capacity|nt|profile [options]
// See tools/loadtest/README.md. Output: .tmp/loadtest/<timestamp>-<mode>/{results.json,summary.md,engine*.log,...}.
import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { ensureSample } from "./sample.mjs";
import { formatCpuList, hardFdLimit, parseArgs, percentile, pinSelf, planCpus, REPO_ROOT, sleep, softFdLimit, spawnPinned, TMP_DIR, TOOLS_DIR } from "./common.mjs";

const OPTIONS = {
  mode: "smoke | capacity | nt | profile",
  streams: "stream count (smoke default 2; nt and profile: required)",
  steps: "capacity steps, comma separated (default 10,25,50,75,100,150,200,300)",
  "t-values": "nt: batchMaxWaitMs values (default 1,5,20,50,100)",
  t: "batchMaxWaitMs for smoke, capacity, profile (default 20)",
  n: "batchMaxMessages for smoke, capacity, profile (default 100; nt always 10000)",
  warmup: "warm-up seconds (default 20; smoke 5)",
  measure: "measurement window seconds (default 60; smoke 10)",
  "viewer-procs": "number of viewer processes (default 2)",
  "engine-cpu": "CPU of the engine (default 2)",
};
const PART_TARGET_MS = 500;
const STAGGER_MS = 2000;
const DEFAULT_STEPS = [10, 25, 50, 75, 100, 150, 200, 300];
const MAX_DRAIN_WAIT_MS = 10000;
const FLUSH_TIMEOUT_MS = 5000;
const ENGINE_START_TIMEOUT_MS = 20000;

// ------------------------------------------------------------------------------------------------ small helpers

const children = new Set();
function track(child) {
  children.add(child.proc);
  void child.exit.then(() => children.delete(child.proc));
  return child;
}
function killAll() {
  for (const p of children) p.kill("SIGKILL");
}
process.on("exit", killAll);

const num = (v, d = 3) => (v === null || v === undefined || Number.isNaN(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const round = (v) => num(v, 3);
const log = (m) => process.stderr.write(`[loadtest ${new Date().toISOString().slice(11, 19)}] ${m}\n`);

function intArg(o, name, def, min = 1) {
  const v = o[name] === undefined ? def : Number(o[name]);
  if (!Number.isInteger(v) || v < min) throw new Error(`--${name} must be an integer >= ${min}`);
  return v;
}
function listArg(o, name, def) {
  if (o[name] === undefined) return def;
  const v = o[name].split(",").map(Number);
  if (v.length === 0 || v.some((x) => !Number.isInteger(x) || x < 1)) throw new Error(`--${name} must be a comma separated list of positive integers`);
  return v;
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

/** Engine executable under test: `ENGINE_BIN` (a non-Node engine, started as `ENGINE_BIN --config <cfg>`) or the Node engine `node dist/main.js`. */
const ENGINE_BIN = process.env.ENGINE_BIN || undefined;
const engineCommandText = () => (ENGINE_BIN !== undefined ? ENGINE_BIN : "node dist/main.js");

async function scrape(port) {
  const t = performance.now();
  const r = await fetch(`http://127.0.0.1:${port}/metrics`);
  if (r.status !== 200) throw new Error(`/metrics status ${r.status}`);
  const m = parseProm(await r.text());
  const need = (k) => {
    if (!m.has(k)) throw new Error(`metric ${k} missing`);
    return m.get(k);
  };
  // The event-loop metrics are Node-only: optional (null when absent).
  const optional = (k) => (m.has(k) ? m.get(k) : null);
  return {
    t: (t + performance.now()) / 2000,
    connections: need("engine_rtmp_connections"),
    ingestBytes: need("engine_ingest_bytes_total"),
    outputBytes: need("engine_output_bytes_total"),
    active: optional("engine_event_loop_active_seconds_total"),
    idle: optional("engine_event_loop_idle_seconds_total"),
    cpuSeconds: need("engine_process_cpu_seconds_total"),
    rss: need('engine_memory_bytes{type="rss"}'),
  };
}

/** Per-CPU {busy, total} jiffies from /proc/stat. */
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
function cpuUtilization(a, b, cpus) {
  let busy = 0;
  let total = 0;
  for (const c of cpus) {
    busy += b.get(c).busy - a.get(c).busy;
    total += b.get(c).total - a.get(c).total;
  }
  return total === 0 ? 0 : busy / total;
}

function waitForFileLine(path, needle, timeoutMs, exited) {
  return (async () => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (exited()) throw new Error(`process exited before logging "${needle}" (see ${path})`);
      if (existsSync(path) && readFileSync(path, "utf8").includes(needle)) return;
      await sleep(100);
    }
    throw new Error(`timeout waiting for "${needle}" in ${path}`);
  })();
}

/** Sends a command to an IPC child and resolves with its next {type:"report"} reply. */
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

function startTool(name, script, cpus, fdLimit) {
  const child = track(spawnPinned(cpus, process.execPath, [join(TOOLS_DIR, script)], { stdio: ["ignore", "inherit", "inherit", "ipc"], fdLimit }));
  const tool = { name, proc: child.proc, exit: child.exit, ended: null };
  child.proc.on("message", (m) => {
    if (m.type === "ended") tool.ended = m.reason;
  });
  return new Promise((resolve, reject) => {
    child.proc.once("message", (m) => (m.type === "started" ? resolve(tool) : reject(new Error(`${name}: unexpected first message`))));
    void child.exit.then((r) => reject(new Error(`${name} exited at start: ${JSON.stringify(r)}`)));
  });
}

async function stopChild(child, signal = "SIGTERM", timeoutMs = 5000) {
  if (child.proc.exitCode !== null || child.proc.signalCode !== null) return child.exit;
  child.proc.kill(signal);
  const r = await Promise.race([child.exit, sleep(timeoutMs).then(() => null)]);
  if (r !== null) return r;
  child.proc.kill("SIGKILL");
  return child.exit;
}

// ------------------------------------------------------------------------------------------------ profile summary

function summarizeProfile(dir) {
  const file = readdirSync(dir).find((f) => f.endsWith(".cpuprofile"));
  if (file === undefined) return null;
  const prof = JSON.parse(readFileSync(join(dir, file), "utf8"));
  const byId = new Map(prof.nodes.map((n) => [n.id, n]));
  const self = new Map();
  let total = 0;
  let idle = 0;
  prof.samples.forEach((id, i) => {
    const dt = prof.timeDeltas[i + 1] ?? prof.timeDeltas[i] ?? 0;
    const cf = byId.get(id).callFrame;
    total += dt;
    if (cf.functionName === "(idle)") {
      idle += dt;
      return;
    }
    const url = cf.url.startsWith("file://") ? cf.url.replace(`file://${REPO_ROOT}/`, "").replace(/^file:\/\/\//, "/") : cf.url;
    const key = `${cf.functionName || "(anonymous)"}|${url}|${cf.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + dt);
  });
  const busy = total - idle;
  const top = [...self.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([key, us]) => {
      const [fn, url, line] = key.split("|");
      return { function: fn, location: url === "" ? "" : `${url}:${line}`, self_ms: round(us / 1000), self_pct_of_busy: round((us / busy) * 100) };
    });
  return { file, total_ms: round(total / 1000), idle_ms: round(idle / 1000), busy_ms: round(busy / 1000), top20_self_time: top };
}

// ------------------------------------------------------------------------------------------------ engine run

/**
 * One engine run: hook server, engine, subscriber, viewers, and the given steps (stream counts). Returns
 * {steps, engine_exit, ...}. `stopAfter(stepRecord)` returns true to stop the sequence.
 */
async function runEngine(env, plan) {
  const { cpus, opts, sample, runDir, fdLimit } = env;
  const maxStreams = Math.max(...plan.steps);
  const label = plan.label;
  const prefix = label === "" ? "" : `-${label}`;
  const ctx = { publishers: [], publisherExits: [], stoppingPublishers: false, assigned: new Set() };
  const result = { label, n: plan.n, t: plan.t, steps: [], profile: null, engine_exit: null, engine_log: null, errors: [] };
  let engine = null;
  let hook = null;
  let sub = null;
  let viewers = [];
  const secrets = { hook: `hook-${Math.random().toString(36).slice(2)}`, control: `control-${Math.random().toString(36).slice(2)}`, metadata: `metadata-${Math.random().toString(36).slice(2)}` };

  try {
    // Hook server (keys key-1 .. key-M -> stream-1 .. stream-M), pinned to the tool CPUs.
    const keys = {};
    for (let i = 1; i <= maxStreams; i++) keys[`key-${i}`] = `stream-${i}`;
    const hookCfg = join(runDir, `hook-config${prefix}.json`);
    writeFileSync(hookCfg, JSON.stringify({ secret: secrets.hook, keys, controlSecret: secrets.control }));
    hook = track(spawnPinned(cpus.tools, process.execPath, [join(REPO_ROOT, "examples", "hook-server", "server.mjs"), "--config", hookCfg, "--port", "0"], { stdio: ["ignore", "pipe", "inherit"], fdLimit }));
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

    // Engine config with free ports.
    const ports = { rtmp: await freePort(), http: await freePort(), control: await freePort(), metrics: await freePort() };
    const cfgPath = join(runDir, `engine-config${prefix}.json`);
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
          metadata: { secret: secrets.metadata, batchMaxMessages: plan.n, batchMaxWaitMs: plan.t },
          events: { url: `http://127.0.0.1:${hookPort}/events`, timeoutMs: 3000 },
          advertise: { mediaUrl: `http://127.0.0.1:${ports.http}`, controlUrl: `http://127.0.0.1:${ports.control}` },
          shutdown: { flushTimeoutMs: FLUSH_TIMEOUT_MS, maxDrainWaitMs: MAX_DRAIN_WAIT_MS },
          metrics: { enabled: true, host: "127.0.0.1", port: ports.metrics },
        },
        null,
        2,
      ),
    );
    const logPath = join(runDir, `engine${prefix}.log`);
    result.engine_log = logPath.slice(REPO_ROOT.length + 1);
    const logFd = openSync(logPath, "w");
    const nodeArgs = plan.profile ? ["--cpu-prof", `--cpu-prof-dir=${runDir}`] : [];
    const engineSpawn = { stdio: ["ignore", logFd, logFd], cwd: REPO_ROOT, fdLimit };
    engine = track(
      ENGINE_BIN !== undefined
        ? spawnPinned(cpus.engine, ENGINE_BIN, ["--config", cfgPath], engineSpawn)
        : spawnPinned(cpus.engine, process.execPath, [...nodeArgs, join(REPO_ROOT, "dist", "main.js"), "--config", cfgPath], engineSpawn),
    );
    closeSync(logFd);
    let engineExited = false;
    void engine.exit.then(() => (engineExited = true));
    await waitForFileLine(logPath, '"rtmp listening"', ENGINE_START_TIMEOUT_MS, () => engineExited);
    log(`engine up (rtmp ${ports.rtmp}, http ${ports.http}, control ${ports.control}, metrics ${ports.metrics}), N=${plan.n} T=${plan.t}`);
    const mediaBase = `http://127.0.0.1:${ports.http}`;
    const control = async (path) => {
      const r = await fetch(`http://127.0.0.1:${ports.control}${path}`, { headers: { Authorization: `Bearer ${secrets.control}` } });
      if (r.status !== 200) throw new Error(`control ${path}: status ${r.status}`);
      return r.json();
    };
    const listConnections = async () => (await control("/v1/connections")).connections;

    // Tools.
    sub = await startTool("subscriber", "subscriber.mjs", cpus.tools, fdLimit);
    sub.proc.send({ cmd: "init", control: `http://127.0.0.1:${ports.control}`, secret: secrets.metadata });
    for (let i = 0; i < opts.viewerProcs; i++) {
      const v = await startTool(`viewer-${i}`, "viewer.mjs", cpus.tools, fdLimit);
      v.proc.send({ cmd: "init", media: mediaBase });
      viewers.push(v);
    }
    const toolList = () => [sub, ...viewers];
    const checkTools = () => {
      for (const t of toolList()) if (t.proc.exitCode !== null || t.proc.signalCode !== null) throw new Error(`${t.name} exited unexpectedly`);
      if (engineExited) throw new Error(`engine exited unexpectedly (see ${result.engine_log})`);
    };

    // Steps.
    for (const count of plan.steps) {
      checkTools();
      const rec = await runStep();
      result.steps.push(rec);
      env.persist();
      if (plan.stopAfter?.(rec)) break;

      async function runStep() {
        const step = { streams: count, n: plan.n, t: plan.t };
        const reasons = [];
        for (const v of viewers) v.proc.send({ cmd: "warmup_start" });

        // Publishers, staggered uniformly over STAGGER_MS.
        const first = ctx.publishers.length + 1;
        const add = count - ctx.publishers.length;
        log(`step ${count}: starting ${add} publisher(s)`);
        const t0 = performance.now();
        for (let k = 0; k < add; k++) {
          const wait = t0 + (k * STAGGER_MS) / add - performance.now();
          if (wait > 0) await sleep(wait);
          const index = first + k;
          const p = track(
            spawnPinned(
              cpus.tools,
              "ffmpeg",
              ["-hide_banner", "-loglevel", "error", "-nostdin", "-re", "-stream_loop", "-1", "-i", env.samplePath, "-c", "copy", "-f", "flv", `rtmp://127.0.0.1:${ports.rtmp}/live/key-${index}`],
              { stdio: ["ignore", "ignore", env.publisherLogFd], fdLimit },
            ),
          );
          p.index = index;
          void p.exit.then((r) => {
            if (!ctx.stoppingPublishers) ctx.publisherExits.push({ index, at: new Date().toISOString(), ...r, error: r.error?.message });
          });
          ctx.publishers.push(p);
        }

        // Wait until every connection is ready.
        const readyDeadline = Date.now() + 30000 + 200 * count;
        let conns = [];
        for (;;) {
          checkTools();
          conns = await listConnections();
          if (conns.length === count && conns.every((c) => c.state === "ready")) break;
          if (ctx.publisherExits.length > 0) reasons.push(`publisher exited while waiting for connections: ${JSON.stringify(ctx.publisherExits[0])}`);
          if (Date.now() > readyDeadline || ctx.publisherExits.length > 0) {
            reasons.push(`connections not ready: ${conns.filter((c) => c.state === "ready").length}/${count} ready, ${conns.length} listed`);
            return { ...step, outcome: "saturated", reasons };
          }
          await sleep(250);
        }
        // Viewers for the new connections.
        const fresh = conns.filter((c) => !ctx.assigned.has(c.connectionId));
        const perProc = viewers.map(() => []);
        for (const c of fresh) {
          ctx.assigned.add(c.connectionId);
          const idx = Number(/^stream-(\d+)$/.exec(c.streamId ?? "")?.[1]);
          if (!Number.isInteger(idx)) throw new Error(`unexpected streamId ${c.streamId}`);
          perProc[idx % viewers.length].push({ id: c.connectionId, index: idx });
        }
        viewers.forEach((v, i) => v.proc.send({ cmd: "add", streams: perProc[i] }));

        log(`step ${count}: warm-up ${opts.warmup} s`);
        await sleep(opts.warmup * 1000);
        checkTools();

        // Window.
        const ids0 = (await listConnections()).map((c) => c.connectionId).sort();
        const cpu0 = readProcStat();
        const startIso = new Date().toISOString();
        const [m0] = await Promise.all([scrape(ports.metrics), ...toolList().map((t) => t.proc.send({ cmd: "window_start" }))]);
        log(`step ${count}: measuring ${opts.measure} s`);
        await sleep(opts.measure * 1000);
        const cpu1 = readProcStat();
        const [m1, subRep, ...viewRep] = await Promise.all([scrape(ports.metrics), ask(sub, { cmd: "window_end" }), ...viewers.map((v) => ask(v, { cmd: "window_end" }))]);
        const endIso = new Date().toISOString();
        const ids1 = (await listConnections()).map((c) => c.connectionId).sort();

        const seconds = m1.t - m0.t;
        // Engine CPU utilization (both engines): delta engine_process_cpu_seconds_total / delta t of the two scrapes. Decides saturation.
        const engineCpu = (m1.cpuSeconds - m0.cpuSeconds) / seconds;
        // Engine ELU (Node engine only; informational, decides nothing).
        const eluEngine = m0.active !== null && m0.idle !== null && m1.active !== null && m1.idle !== null ? (m1.active - m0.active) / (m1.active - m0.active + (m1.idle - m0.idle)) : null;
        const ingestMbps = ((m1.ingestBytes - m0.ingestBytes) * 8) / seconds / 1e6;
        const outputMbps = ((m1.outputBytes - m0.outputBytes) * 8) / seconds / 1e6;
        const expectedIngestMbps = (count * sample.totalBitrateBps) / 1e6;
        const lateness = viewRep.flatMap((r) => r.latenessMs).sort((a, b) => a - b);
        const viewerParts = viewRep.reduce((n, r) => n + r.parts, 0);
        const viewerErrors = viewRep.reduce((n, r) => n + r.errors, 0);
        const expectedParts = (opts.measure / (PART_TARGET_MS / 1000)) * count;
        const nodeElus = [subRep.elu, ...viewRep.map((r) => r.elu)];
        const toolUtil = cpuUtilization(cpu0, cpu1, cpus.tools);
        const engineUtil = cpuUtilization(cpu0, cpu1, cpus.engine);
        const p99 = percentile(lateness, 99);

        // Outcome (design §5.5).
        const invalid = [];
        viewRep.forEach((r, i) => r.elu > 0.8 && invalid.push(`viewer-${i} ELU ${round(r.elu)} > 0.8`));
        if (subRep.elu > 0.8) invalid.push(`subscriber ELU ${round(subRep.elu)} > 0.8`);
        if (toolUtil > 0.9) invalid.push(`tool CPU utilization ${round(toolUtil)} > 0.9`);
        const saturated = [];
        if (engineCpu > 0.8) saturated.push(`engine CPU ${round(engineCpu)} > 0.8`);
        if (p99 !== null && p99 > 500) saturated.push(`lateness p99 ${p99} ms > 500 ms`);
        if (lateness.length === 0) saturated.push("no part received in the window");
        if (ctx.publisherExits.length > 0) saturated.push(`publisher exited: ${JSON.stringify(ctx.publisherExits[0])}`);
        if (m0.connections !== count || m1.connections !== count) saturated.push(`engine_rtmp_connections ${m0.connections} -> ${m1.connections}, expected ${count}`);
        if (JSON.stringify(ids0) !== JSON.stringify(ids1)) saturated.push("connection ids changed during the window");
        if (viewerErrors > 0) saturated.push(`viewer errors ${viewerErrors}: ${viewRep.flatMap((r) => r.errorSamples).slice(0, 3).join("; ")}`);
        if (ingestMbps < 0.9 * expectedIngestMbps) saturated.push(`ingest ${round(ingestMbps)} Mbps < 90 % of ${round(expectedIngestMbps)} Mbps`);
        if (subRep.ended !== null || sub.ended !== null) saturated.push(`metadata subscription ended: ${subRep.ended ?? sub.ended}`);
        const outcome = invalid.length > 0 ? "invalid" : saturated.length > 0 ? "saturated" : "ok";

        return {
          ...step,
          outcome,
          reasons: [...reasons, ...invalid, ...saturated],
          inputs: { streams: count, warmup_s: opts.warmup, measure_s: opts.measure, part_target_ms: PART_TARGET_MS, batch_max_messages: plan.n, batch_max_wait_ms: plan.t, viewer_procs: viewers.length },
          window: { start: startIso, end: endIso, seconds: round(seconds) },
          engine: {
            cpu_util: round(engineCpu),
            elu: eluEngine === null ? null : round(eluEngine),
            cpu_util_process: round(engineCpu),
            cpu_util_proc_stat: round(engineUtil),
            ingest_mbps: round(ingestMbps),
            ingest_expected_mbps: round(expectedIngestMbps),
            ingest_ratio: round(ingestMbps / expectedIngestMbps),
            output_mbps: round(outputMbps),
            rss_bytes_start: m0.rss,
            rss_bytes_end: m1.rss,
            rtmp_connections_start: m0.connections,
            rtmp_connections_end: m1.connections,
          },
          viewers: {
            procs: viewers.length,
            streams: viewRep.reduce((n, r) => n + r.streams, 0),
            parts_received: viewerParts,
            parts_expected: round(expectedParts),
            parts_ratio: round(viewerParts / expectedParts),
            errors: viewerErrors,
            error_samples: viewRep.flatMap((r) => r.errorSamples).slice(0, 10),
            lateness_ms: { p50: percentile(lateness, 50), p99, max: lateness.length === 0 ? null : lateness[lateness.length - 1], samples: lateness.length },
            elu: viewRep.map((r) => round(r.elu)),
          },
          subscriber: {
            batches: subRep.batches,
            messages: subRep.messages,
            batches_per_s: round(subRep.batchesPerS),
            messages_per_s: round(subRep.messagesPerS),
            mean_batch: round(subRep.meanBatch),
            max_batch: subRep.maxBatch,
            elu: round(subRep.elu),
            ended: subRep.ended,
          },
          tools: { cpu_util: round(toolUtil), node_elu_max: round(Math.max(...nodeElus)), cpus: formatCpuList(cpus.tools) },
          cpus: { engine: formatCpuList(cpus.engine), tools: formatCpuList(cpus.tools) },
          connection_ids: { start: ids0, end: ids1, same: JSON.stringify(ids0) === JSON.stringify(ids1) },
        };
      }
    }
  } catch (err) {
    result.errors.push(String(err.stack ?? err));
    log(`error: ${err.message}`);
  } finally {
    // Shutdown: viewers and subscriber, then publishers, then SIGTERM and exit code 0.
    for (const t of [sub, ...viewers]) if (t) void stopChild(t, "SIGTERM", 2000);
    ctx.stoppingPublishers = true;
    await Promise.all(ctx.publishers.map((p) => stopChild(p, "SIGTERM", 5000)));
    if (engine) {
      engine.proc.kill("SIGTERM");
      const r = await Promise.race([engine.exit, sleep(MAX_DRAIN_WAIT_MS + FLUSH_TIMEOUT_MS + 15000).then(() => null)]);
      if (r === null) {
        engine.proc.kill("SIGKILL");
        result.engine_exit = { code: null, signal: "SIGKILL", clean: false, note: "did not exit after SIGTERM in time" };
      } else {
        result.engine_exit = { code: r.code, signal: r.signal, clean: r.code === 0 };
      }
      if (!result.engine_exit.clean) result.errors.push(`engine did not exit cleanly: ${JSON.stringify(result.engine_exit)}`);
    }
    if (hook) await stopChild(hook, "SIGTERM", 3000);
    if (result.engine_log) {
      const text = readFileSync(join(REPO_ROOT, result.engine_log), "utf8");
      result.engine_log_stats = { timestamp_decreasing_lines: text.split("\n").filter((l) => l.includes("timestamp_decreasing")).length, error_lines: text.split("\n").filter((l) => l.includes('"level":"error"')).length };
    }
    if (plan.profile && result.engine_exit?.clean) result.profile = summarizeProfile(env.runDir);
    else if (plan.profile) result.errors.push("no profile: engine did not exit cleanly");
  }
  return result;
}

// ------------------------------------------------------------------------------------------------ summary

function summaryMd(res) {
  const L = [];
  L.push(`# Load test ${res.mode} (${res.started_at})`, "");
  L.push(`- Sample: ${res.sample.totalBitrateBps / 1e6} Mbps total (video ${res.sample.videoBitrateBps / 1e6} Mbps), ${res.sample.durationS} s loop`);
  L.push(`- CPUs: engine ${res.cpus.engine}, tools ${res.cpus.tools} (engine siblings excluded: ${res.cpus.engine_siblings})`);
  L.push(`- Engine command: ${res.engine_command}`);
  L.push(`- Options: ${JSON.stringify(res.options)}`, "");
  for (const run of res.runs) {
    L.push(`## Engine run ${run.label || "main"} (N=${run.n}, T=${run.t})`, "");
    L.push("| streams | outcome | engine CPU | ingest Mbps (expected) | output Mbps | parts (expected) | viewer errors | lateness p50/p99/max ms | sub batches/s | msgs/s | mean/max batch | tool ELU max | tool CPU | RSS MB |");
    L.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const s of run.steps) {
      if (s.engine === undefined) {
        L.push(`| ${s.streams} | ${s.outcome} | | | | | | | | | | | | |`);
        continue;
      }
      const l = s.viewers.lateness_ms;
      L.push(
        `| ${s.streams} | ${s.outcome} | ${s.engine.cpu_util} | ${s.engine.ingest_mbps} (${s.engine.ingest_expected_mbps}) | ${s.engine.output_mbps} | ${s.viewers.parts_received} (${s.viewers.parts_expected}) | ${s.viewers.errors} | ${l.p50}/${l.p99}/${l.max} | ${s.subscriber.batches_per_s} | ${s.subscriber.messages_per_s} | ${s.subscriber.mean_batch}/${s.subscriber.max_batch} | ${s.tools.node_elu_max} | ${s.tools.cpu_util} | ${round(s.engine.rss_bytes_end / 1e6)} |`,
      );
    }
    L.push("");
    for (const s of run.steps) if (s.reasons?.length) L.push(`- step ${s.streams} ${s.outcome}: ${s.reasons.join("; ")}`);
    L.push(`- engine exit: ${JSON.stringify(run.engine_exit)}; log ${run.engine_log}; ${JSON.stringify(run.engine_log_stats)}`);
    for (const e of run.errors) L.push(`- ERROR: ${e.split("\n")[0]}`);
    if (run.profile) {
      L.push("", `Profile ${run.profile.file}: total ${run.profile.total_ms} ms, idle ${run.profile.idle_ms} ms, busy ${run.profile.busy_ms} ms. Top 20 by self time:`, "", "| # | function | location | self ms | % of busy |", "|---|---|---|---|---|");
      run.profile.top20_self_time.forEach((f, i) => L.push(`| ${i + 1} | ${f.function} | ${f.location} | ${f.self_ms} | ${f.self_pct_of_busy} |`));
    }
    L.push("");
  }
  if (res.capacity) L.push("## Capacity", "", `- last ok step: ${res.capacity.streams ?? "none"}${res.capacity.notes.map((n) => `\n- ${n}`).join("")}`, "");
  if (res.checks) L.push("## Smoke checks", "", ...res.checks.map((c) => `- ${c.ok ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`), "");
  L.push(`Result: ${res.exit_reason}`);
  return L.join("\n") + "\n";
}

// ------------------------------------------------------------------------------------------------ main

async function main() {
  // P9 V13: `--mode transcode` (or a bare `--transcode`) runs the transcoding load test (transcode-run.mjs).
  const argv = process.argv.slice(2).flatMap((a) => (a === "--transcode" ? ["--mode", "transcode"] : [a]));
  const modeAt = argv.indexOf("--mode");
  if (modeAt !== -1 && argv[modeAt + 1] === "transcode") {
    const { runTranscode } = await import("./transcode-run.mjs");
    await runTranscode(argv.filter((_, i) => i !== modeAt && i !== modeAt + 1));
    return;
  }
  const o = parseArgs(process.argv.slice(2), Object.fromEntries(Object.keys(OPTIONS).map((k) => [k, 1])));
  const mode = o.mode ?? "smoke";
  if (!["smoke", "capacity", "nt", "profile"].includes(mode)) throw new Error(`--mode must be one of smoke, capacity, nt, profile\n${Object.entries(OPTIONS).map(([k, v]) => `  --${k}  ${v}`).join("\n")}`);
  if (mode === "profile" && ENGINE_BIN !== undefined) throw new Error("--mode profile needs the Node engine (--cpu-prof) and cannot be used with ENGINE_BIN set");
  const smoke = mode === "smoke";
  const opts = {
    warmup: intArg(o, "warmup", smoke ? 5 : 20, 0),
    measure: intArg(o, "measure", smoke ? 10 : 60),
    viewerProcs: intArg(o, "viewer-procs", 2),
    engineCpu: intArg(o, "engine-cpu", 2, 0),
  };
  const t = intArg(o, "t", 20);
  const n = intArg(o, "n", 100);
  /** @type {Array<{label:string,n:number,t:number,steps:number[],profile?:boolean,stopAfter?:Function}>} */
  if ((mode === "nt" || mode === "profile") && o.streams === undefined) throw new Error(`--streams is required in mode ${mode}`);
  let plans;
  if (mode === "smoke") plans = [{ label: "", n, t: o.t === undefined ? 20 : t, steps: [intArg(o, "streams", 2)] }];
  else if (mode === "capacity")
    plans = [{ label: "", n, t, steps: listArg(o, "steps", DEFAULT_STEPS), stopAfter: (s) => s.outcome !== "ok" }];
  else if (mode === "nt") plans = listArg(o, "t-values", [1, 5, 20, 50, 100]).map((tv) => ({ label: `t${tv}`, n: 10000, t: tv, steps: [intArg(o, "streams", undefined)] }));
  else plans = [{ label: "", n, t, steps: [intArg(o, "streams", undefined)], profile: true }];
  const maxStreams = Math.max(...plans.flatMap((p) => p.steps));

  if (ENGINE_BIN === undefined) {
    if (!existsSync(join(REPO_ROOT, "dist", "main.js"))) throw new Error("dist/main.js is missing: run `npm run build` first");
  } else {
    let ok = false;
    try {
      ok = statSync(ENGINE_BIN).isFile();
      accessSync(ENGINE_BIN, constants.X_OK);
    } catch {
      ok = false;
    }
    if (!ok) throw new Error(`ENGINE_BIN ${ENGINE_BIN} does not exist or is not an executable file`);
  }
  const cpus = planCpus(opts.engineCpu);
  pinSelf(cpus.tools);
  const need = 4 * maxStreams + 1024;
  let fdLimit;
  if (softFdLimit() < need) {
    if (hardFdLimit() < need) throw new Error(`open files hard limit ${hardFdLimit()} is below the ${need} needed for ${maxStreams} streams`);
    fdLimit = need;
    log(`raising the open files soft limit of the child processes to ${need}`);
  }
  const sample = ensureSample(cpus.tools);
  log(`sample: total ${sample.totalBitrateBps} bps (video ${sample.videoBitrateBps} bps); CPUs engine ${formatCpuList(cpus.engine)}, tools ${formatCpuList(cpus.tools)}`);

  const startedAt = new Date();
  const runDir = join(TMP_DIR, `${startedAt.toISOString().replace(/[:.]/g, "-")}-${mode}`);
  mkdirSync(runDir, { recursive: true });
  const publisherLogFd = openSync(join(runDir, "publishers.log"), "w");
  const res = {
    mode,
    started_at: startedAt.toISOString(),
    options: { ...o },
    engine_command: engineCommandText(),
    sample,
    cpus: { engine: formatCpuList(cpus.engine), tools: formatCpuList(cpus.tools), engine_siblings: formatCpuList(cpus.engineSiblings) },
    runs: [],
    capacity: null,
    checks: null,
    exit_reason: "",
  };
  const persist = () => {
    writeFileSync(join(runDir, "results.json"), JSON.stringify(res, null, 2) + "\n");
    writeFileSync(join(runDir, "summary.md"), summaryMd({ ...res, exit_reason: res.exit_reason || "(in progress)" }));
  };
  const env = { cpus, opts, sample, runDir, fdLimit, samplePath: join(TMP_DIR, "sample-1080p60.flv"), publisherLogFd, persist };

  let failure = null;
  for (const plan of plans) {
    const run = await runEngine(env, plan);
    res.runs.push(run);
    persist();
    if (run.errors.length > 0) failure = failure ?? run.errors[0].split("\n")[0];
    const steps = run.steps;
    if (steps.some((s) => s.outcome === "invalid")) failure = failure ?? "a step is invalid (the tools may be the limit)";
  }
  closeSync(publisherLogFd);

  if (mode === "capacity") {
    const steps = res.runs[0].steps;
    const firstBad = steps.findIndex((s) => s.outcome !== "ok");
    const last = (firstBad === -1 ? steps : steps.slice(0, firstBad)).at(-1);
    const notes = [];
    if (steps[0]?.outcome === "saturated") notes.push("the first step is saturated: refine with smaller steps");
    if (firstBad === -1) notes.push("the last step is ok: extend the steps");
    res.capacity = { streams: last?.streams ?? null, notes };
  }
  if (mode === "smoke") {
    const s = res.runs[0].steps[0];
    const checks = [];
    const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
    if (s?.engine === undefined) check("step measured", false, "no measurement");
    else {
      check("outcome ok", s.outcome === "ok", `${s.outcome} ${s.reasons.join("; ")}`);
      check("ingest within +/-20 % of streams x sample bitrate", Math.abs(s.engine.ingest_ratio - 1) <= 0.2, `${s.engine.ingest_mbps} Mbps vs ${s.engine.ingest_expected_mbps} Mbps`);
      check("output > 0", s.engine.output_mbps > 0, `${s.engine.output_mbps} Mbps`);
      check("parts >= 90 % of expected", s.viewers.parts_ratio >= 0.9, `${s.viewers.parts_received}/${s.viewers.parts_expected}`);
      check("viewer errors 0", s.viewers.errors === 0, String(s.viewers.errors));
      check("lateness p99 < 150 ms", s.viewers.lateness_ms.p99 !== null && s.viewers.lateness_ms.p99 < 150, `${s.viewers.lateness_ms.p99} ms`);
      check("subscriber batches > 0", s.subscriber.batches > 0, String(s.subscriber.batches));
      check("same connection ids at window start and end", s.connection_ids.same, `${s.connection_ids.start.length} id(s)`);
    }
    check("no timestamp_decreasing in the engine log", res.runs[0].engine_log_stats?.timestamp_decreasing_lines === 0, String(res.runs[0].engine_log_stats?.timestamp_decreasing_lines));
    res.checks = checks;
    const bad = checks.find((c) => !c.ok);
    if (bad) failure = failure ?? `smoke check failed: ${bad.name} (${bad.detail})`;
  }
  res.exit_reason = failure ?? "completed";
  persist();
  log(`results: ${join(runDir, "results.json")}`);
  log(`summary: ${join(runDir, "summary.md")}`);
  if (failure) {
    log(`FAILED: ${failure}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`loadtest: ${err.message}\n`);
  process.exit(1);
});
