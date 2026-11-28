import { readFileSync } from "node:fs";

export interface RtmpConfig {
  readonly host: string;
  readonly port: number;
  readonly idleTimeoutMs: number;
  readonly startupTimeoutMs: number;
  readonly noMediaTimeoutMs: number;
  readonly maxMessageBytes: number;
}

export interface HookConfig {
  readonly url: string;
  readonly secret: string;
  readonly timeoutMs: number;
}

export interface HttpConfig {
  readonly host: string;
  readonly port: number;
}

export interface HlsConfig {
  readonly partTargetMs: number;
  readonly segmentTargetMs: number;
  readonly maxSegmentDurationSec: number;
  readonly extraWindowSegments: number;
  /** Absent means "derived later". */
  readonly holdTimeoutMs?: number;
  readonly retentionMs: number;
}

export interface Config {
  readonly nodeId: string;
  readonly rtmp: RtmpConfig;
  readonly hook: HookConfig;
  readonly http: HttpConfig;
  readonly hls: HlsConfig;
}

export class ConfigError extends Error {
  readonly problems: readonly string[];
  constructor(problems: readonly string[]) {
    super(`invalid config:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const NODE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Reads a JSON config file, applies defaults, validates, returns a deeply frozen object. */
export function loadConfig(path: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new ConfigError([`cannot read config file ${path}: ${(e as Error).message}`]);
  }
  return parseConfig(raw);
}

export function parseConfig(raw: unknown): Config {
  const problems: string[] = [];
  if (!isObj(raw)) throw new ConfigError(["config must be a JSON object"]);

  const topKeys = ["nodeId", "rtmp", "hook", "http", "hls"];
  for (const k of Object.keys(raw)) {
    if (!topKeys.includes(k)) problems.push(`${k}: unknown key`);
  }

  const section = (name: string, allowed: string[]): Obj => {
    const v = raw[name];
    if (v === undefined) return {};
    if (!isObj(v)) {
      problems.push(`${name}: must be an object`);
      return {};
    }
    for (const k of Object.keys(v)) {
      if (!allowed.includes(k)) problems.push(`${name}.${k}: unknown key`);
    }
    return v;
  };

  const str = (o: Obj, sec: string, key: string, def: string | undefined): string => {
    const v = o[key];
    const f = `${sec}.${key}`;
    if (v === undefined) {
      if (def === undefined) problems.push(`${f}: required`);
      return def ?? "";
    }
    if (typeof v !== "string" || v === "") {
      problems.push(`${f}: must be a non-empty string`);
      return def ?? "";
    }
    return v;
  };

  const int = (o: Obj, sec: string, key: string, def: number, min: number, max = Infinity): number => {
    const v = o[key];
    const f = `${sec}.${key}`;
    if (v === undefined) return def;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      const range = max === Infinity ? `>= ${min}` : `${min}..${max}`;
      problems.push(`${f}: must be an integer ${range}`);
      return def;
    }
    return v;
  };

  // nodeId
  let nodeId = "";
  if (raw.nodeId === undefined) problems.push("nodeId: required");
  else if (typeof raw.nodeId !== "string" || !NODE_ID_RE.test(raw.nodeId)) {
    problems.push("nodeId: must match /^[A-Za-z0-9._-]{1,64}$/");
  } else nodeId = raw.nodeId;

  // rtmp
  const r = section("rtmp", ["host", "port", "idleTimeoutMs", "startupTimeoutMs", "noMediaTimeoutMs", "maxMessageBytes"]);
  const rtmp: RtmpConfig = {
    host: str(r, "rtmp", "host", "0.0.0.0"),
    port: int(r, "rtmp", "port", 1935, 0, 65535),
    idleTimeoutMs: int(r, "rtmp", "idleTimeoutMs", 10000, 1),
    startupTimeoutMs: int(r, "rtmp", "startupTimeoutMs", 15000, 1),
    noMediaTimeoutMs: int(r, "rtmp", "noMediaTimeoutMs", 10000, 1),
    maxMessageBytes: int(r, "rtmp", "maxMessageBytes", 8388608, 1),
  };

  // hook
  const h = section("hook", ["url", "secret", "timeoutMs"]);
  const hookUrl = str(h, "hook", "url", undefined);
  if (hookUrl !== "") {
    let ok = false;
    try {
      const u = new URL(hookUrl);
      ok = u.protocol === "http:" || u.protocol === "https:";
    } catch {
      ok = false;
    }
    if (!ok) problems.push("hook.url: must be an http(s) URL");
  }
  const hook: HookConfig = {
    url: hookUrl,
    secret: str(h, "hook", "secret", undefined),
    timeoutMs: int(h, "hook", "timeoutMs", 3000, 1),
  };

  // http
  const ht = section("http", ["host", "port"]);
  const http: HttpConfig = {
    host: str(ht, "http", "host", "0.0.0.0"),
    port: int(ht, "http", "port", 8080, 0, 65535),
  };

  // hls
  const l = section("hls", [
    "partTargetMs",
    "segmentTargetMs",
    "maxSegmentDurationSec",
    "extraWindowSegments",
    "holdTimeoutMs",
    "retentionMs",
  ]);
  const partTargetMs = int(l, "hls", "partTargetMs", 500, 1);
  const segmentTargetMs = int(l, "hls", "segmentTargetMs", 2000, 1);
  const maxSegmentDurationSec = int(l, "hls", "maxSegmentDurationSec", 12, 1);
  if (partTargetMs > segmentTargetMs) {
    problems.push("hls.partTargetMs: must be <= hls.segmentTargetMs");
  }
  if (maxSegmentDurationSec < segmentTargetMs / 1000) {
    problems.push("hls.maxSegmentDurationSec: must be >= hls.segmentTargetMs / 1000");
  }
  const holdTimeoutMs = l.holdTimeoutMs === undefined ? undefined : int(l, "hls", "holdTimeoutMs", 0, 1);
  const hls: HlsConfig = {
    partTargetMs,
    segmentTargetMs,
    maxSegmentDurationSec,
    extraWindowSegments: int(l, "hls", "extraWindowSegments", 0, 0),
    ...(holdTimeoutMs === undefined ? {} : { holdTimeoutMs }),
    retentionMs: int(l, "hls", "retentionMs", 60000, 1),
  };

  if (problems.length > 0) throw new ConfigError(problems);

  return Object.freeze({
    nodeId,
    rtmp: Object.freeze(rtmp),
    hook: Object.freeze(hook),
    http: Object.freeze(http),
    hls: Object.freeze(hls),
  });
}
