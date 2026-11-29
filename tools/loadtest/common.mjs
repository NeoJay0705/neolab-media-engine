// Shared helpers of the load tools: Linux cpulists, CPU plan, taskset child spawning, small statistics.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const TOOLS_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(TOOLS_DIR, "..", "..");
export const TMP_DIR = join(REPO_ROOT, ".tmp", "loadtest");
export const SAMPLE_PATH = join(TMP_DIR, "sample-1080p60.flv");
export const SAMPLE_META_PATH = join(TMP_DIR, "sample-1080p60.json");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Parses a Linux cpulist ("0-3,8,10-11") into a sorted array of unique integers. */
export function parseCpuList(text) {
  const out = new Set();
  for (const part of text.trim().split(",")) {
    if (part === "") continue;
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (m === null) throw new Error(`invalid cpulist element "${part}"`);
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    if (b < a) throw new Error(`invalid cpulist range "${part}"`);
    for (let i = a; i <= b; i++) out.add(i);
  }
  return [...out].sort((x, y) => x - y);
}

/** Formats CPU numbers as a compact cpulist. */
export function formatCpuList(cpus) {
  const parts = [];
  for (let i = 0; i < cpus.length; ) {
    let j = i;
    while (j + 1 < cpus.length && cpus[j + 1] === cpus[j] + 1) j++;
    parts.push(j > i ? `${cpus[i]}-${cpus[j]}` : `${cpus[i]}`);
    i = j + 1;
  }
  return parts.join(",");
}

/**
 * CPU plan: the engine on `engineCpu`; all tools on the other online CPUs except the engine CPU's SMT siblings.
 * Fails fast when the engine CPU is offline or no tool CPU remains.
 */
export function planCpus(engineCpu) {
  const online = parseCpuList(readFileSync("/sys/devices/system/cpu/online", "utf8"));
  if (!Number.isInteger(engineCpu) || !online.includes(engineCpu)) throw new Error(`--engine-cpu ${engineCpu} is not an online CPU (online: ${formatCpuList(online)})`);
  const siblings = parseCpuList(readFileSync(`/sys/devices/system/cpu/cpu${engineCpu}/topology/thread_siblings_list`, "utf8"));
  const tools = online.filter((c) => c !== engineCpu && !siblings.includes(c));
  if (tools.length === 0) throw new Error(`no tool CPU remains (online ${formatCpuList(online)}, engine CPU ${engineCpu}, siblings ${formatCpuList(siblings)})`);
  return { online, engine: [engineCpu], engineSiblings: siblings, tools };
}

/** Pins an already running process (all its threads) to `cpus`. */
export function pinSelf(cpus) {
  const r = spawnSync("taskset", ["-a", "-c", "-p", formatCpuList(cpus), String(process.pid)], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`taskset -p failed: ${r.stderr}`);
}

/** Soft limit of open files of a child shell, or Infinity. */
export function softFdLimit() {
  const r = spawnSync("sh", ["-c", "ulimit -Sn"], { encoding: "utf8" });
  const v = r.stdout.trim();
  return v === "unlimited" ? Infinity : Number(v);
}
export function hardFdLimit() {
  const r = spawnSync("sh", ["-c", "ulimit -Hn"], { encoding: "utf8" });
  const v = r.stdout.trim();
  return v === "unlimited" ? Infinity : Number(v);
}

/**
 * Starts `command args` pinned with taskset on `cpus`. With `fdLimit`, the soft RLIMIT_NOFILE is raised first (inside a
 * shell, before exec). Returns the ChildProcess and a promise resolving with {code, signal} on exit.
 */
export function spawnPinned(cpus, command, args, options = {}) {
  const { fdLimit, ...rest } = options;
  const pinned = ["taskset", "-c", formatCpuList(cpus), command, ...args];
  const [file, fileArgs] = fdLimit === undefined ? [pinned[0], pinned.slice(1)] : ["sh", ["-c", `ulimit -Sn ${Math.floor(fdLimit)} && exec "$@"`, "sh", ...pinned]];
  const proc = spawn(file, fileArgs, rest);
  const exit = new Promise((resolve) => {
    proc.on("error", (err) => resolve({ code: null, signal: null, error: err }));
    proc.on("close", (code, signal) => resolve({ code, signal }));
  });
  return { proc, exit };
}

/** Nearest-rank percentile of a sorted array (p in 0..100). */
export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1];
}

export function parseArgs(argv, known) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument "${a}"`);
    const name = a.slice(2);
    if (!(name in known)) throw new Error(`unknown option --${name}`);
    const v = argv[++i];
    if (v === undefined) throw new Error(`--${name} needs a value`);
    out[name] = v;
  }
  return out;
}
