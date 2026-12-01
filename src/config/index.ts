import { readFileSync } from "node:fs";

export interface RtmpConfig {
  readonly host: string;
  readonly port: number;
  readonly idleTimeoutMs: number;
  readonly startupTimeoutMs: number;
  readonly noMediaTimeoutMs: number;
  readonly stallTimeoutMs: number;
  readonly maxConnectionDurationMs: number;
  readonly maxMessageBytes: number;
  /** Open TCP sockets across both listeners. */
  readonly maxConnections: number;
  /** Absent means unlimited. */
  readonly maxStreams?: number;
  /** Bits per second; 0 disables the cap. */
  readonly maxIngestBitrate: number;
  readonly ingestBitrateWindowSec: number;
  readonly proxyProtocol: boolean;
  /** A backward step up to this size is corrected (R3.12). */
  readonly timestampToleranceMs: number;
  /** A forward step beyond this (or a backward one beyond the tolerance) starts a new discontinuity range (R3.13). */
  readonly timestampJumpMs: number;
}

export interface TlsConfig {
  readonly certPath: string;
  readonly keyPath: string;
}

export interface RtmpsConfig extends TlsConfig {
  readonly host: string;
  readonly port: number;
  readonly proxyProtocol: boolean;
}

export interface ControlConfig {
  readonly host: string;
  readonly port: number;
  /** One or more accepted bearer values (R9.7: several during a rotation). */
  readonly secret: readonly string[];
}

export interface MetadataConfig {
  /** One or more accepted bearer values (R9.7). */
  readonly secret: readonly string[];
  /** Batch is written when it holds this many messages (N). */
  readonly batchMaxMessages: number;
  /** ... or this long after the first queued message (T). */
  readonly batchMaxWaitMs: number;
  readonly noProgressTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
}

export interface EventsConfig {
  readonly url: string;
  readonly timeoutMs: number;
  readonly bufferSize: number;
}

export interface AdvertiseConfig {
  readonly mediaUrl: string;
  readonly controlUrl: string;
}

export interface ShutdownConfig {
  /** Absent means unlimited. */
  readonly maxDrainWaitMs?: number;
  readonly flushTimeoutMs: number;
  /** P10 D11: time the recorder gets to upload what is left; 0 abandons at once. */
  readonly recordingFlushTimeoutMs: number;
}

export interface HookConfig {
  readonly url: string;
  readonly secret: string;
  readonly timeoutMs: number;
  readonly maxConcurrent: number;
}

export interface HttpConfig {
  readonly host: string;
  readonly port: number;
  /** One or more accepted bearer values (R9.7). Absent: Shield credential check disabled. */
  readonly shieldSecret?: readonly string[];
  /** Absent: cleartext. */
  readonly tls?: TlsConfig;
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

export interface MetricsConfig {
  readonly enabled: boolean;
  readonly host: string;
  readonly port: number;
}

export type LogLevelName = "debug" | "info" | "warn" | "error";

export interface LogConfig {
  readonly level: LogLevelName;
}

export type TranscodeEncoder = "none" | "cpu" | "gpu";

/** P9 design §3. */
export interface TranscodeConfig {
  readonly encoder: TranscodeEncoder;
  readonly ffmpegPath: string;
  /** Capacity in encoders (D20); `encoder: none` means an effective limit of 0. */
  readonly maxEncoders: number;
  readonly compatBitrateKbps: number;
  readonly audioBitrateKbps: number;
  readonly stallTimeoutMs: number;
  readonly maxInputBufferMs: number;
  readonly restartMaxDelayMs: number;
  readonly gpuProbeIntervalMs: number;
}

/** P10 design §2. `prefix` is normalized: "" or ends with "/". */
export interface S3StorageConfig {
  readonly type: "s3";
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly pathStyle: boolean;
  readonly prefix: string;
}

export interface DirStorageConfig {
  readonly type: "dir";
  readonly path: string;
  readonly prefix: string;
}

export type StorageConfig = S3StorageConfig | DirStorageConfig;

export interface RecordingConfig {
  /** Absent: recording disabled. */
  readonly storage?: StorageConfig;
  readonly maxBufferBytes: number;
  readonly maxConcurrentUploads: number;
  readonly retryTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly indexIntervalMs: number;
}

export interface Config {
  readonly nodeId: string;
  readonly rtmp: RtmpConfig;
  /** Absent: RTMPS disabled. */
  readonly rtmps?: RtmpsConfig;
  readonly hook: HookConfig;
  readonly http: HttpConfig;
  readonly hls: HlsConfig;
  readonly control: ControlConfig;
  readonly metadata: MetadataConfig;
  readonly events: EventsConfig;
  readonly advertise: AdvertiseConfig;
  readonly shutdown: ShutdownConfig;
  readonly metrics: MetricsConfig;
  readonly log: LogConfig;
  readonly transcode: TranscodeConfig;
  readonly recording: RecordingConfig;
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

/** Node.js setTimeout turns larger delays into 1 ms. */
const MAX_TIMER_MS = 2147483647;

/** P10 design §2: no leading "/", no ".." and no "//" are checked separately. */
const PREFIX_RE = /^[A-Za-z0-9._/-]+$/;

const NODE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Reads a JSON config file, applies defaults, validates, returns a deeply frozen object. */
export function loadConfig(path: string): Config {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new ConfigError([`cannot read config file ${path}: ${(e as NodeJS.ErrnoException).code ?? "read error"}`]);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message quotes the input near the error, which can be a secret (P7 design D7, F4).
    throw new ConfigError([`invalid JSON in config file ${path}`]);
  }
  return parseConfig(raw);
}

export function parseConfig(raw: unknown): Config {
  const problems: string[] = [];
  if (!isObj(raw)) throw new ConfigError(["config must be a JSON object"]);

  const topKeys = ["nodeId", "rtmp", "rtmps", "hook", "http", "hls", "control", "metadata", "events", "advertise", "shutdown", "metrics", "log", "transcode", "recording"];
  for (const k of Object.keys(raw)) {
    if (!topKeys.includes(k)) problems.push(`${k}: unknown key`);
  }

  /** Returns the object at `parent[key]` (or {} when absent/invalid). `present` tells whether it was a valid object. */
  const sub = (parent: Obj, parentName: string, key: string, allowed: string[]): { o: Obj; present: boolean } => {
    const name = parentName === "" ? key : `${parentName}.${key}`;
    const v = parent[key];
    if (v === undefined) return { o: {}, present: false };
    if (!isObj(v)) {
      problems.push(`${name}: must be an object`);
      return { o: {}, present: false };
    }
    for (const k of Object.keys(v)) {
      if (!allowed.includes(k)) problems.push(`${name}.${k}: unknown key`);
    }
    return { o: v, present: true };
  };
  const section = (name: string, allowed: string[]): Obj => sub(raw, "", name, allowed).o;
  const requiredSection = (name: string, allowed: string[]): Obj => {
    const r = sub(raw, "", name, allowed);
    if (raw[name] === undefined) problems.push(`${name}: required`);
    return r.o;
  };
  const httpUrl = (o: Obj, sec: string, key: string): string => {
    const u = str(o, sec, key, undefined);
    if (u === "") return u;
    let ok = false;
    try {
      const p = new URL(u).protocol;
      ok = p === "http:" || p === "https:";
    } catch {
      ok = false;
    }
    if (!ok) problems.push(`${sec}.${key}: must be an http(s) URL`);
    return u;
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

  /** A non-empty string or a non-empty array of non-empty strings (P7 design D2). */
  const secrets = (o: Obj, sec: string, key: string): readonly string[] => {
    const v = o[key];
    const f = `${sec}.${key}`;
    if (v === undefined) {
      problems.push(`${f}: required`);
      return [];
    }
    if (typeof v === "string" && v !== "") return Object.freeze([v]);
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x !== "")) return Object.freeze([...(v as string[])]);
    problems.push(`${f}: must be a non-empty string or a non-empty array of non-empty strings`);
    return [];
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

  const bool = (o: Obj, sec: string, key: string): boolean => {
    const v = o[key];
    if (v === undefined) return false;
    if (typeof v !== "boolean") {
      problems.push(`${sec}.${key}: must be a boolean`);
      return false;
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
  const r = section("rtmp", ["host", "port", "idleTimeoutMs", "startupTimeoutMs", "noMediaTimeoutMs", "stallTimeoutMs", "maxConnectionDurationMs", "maxMessageBytes", "maxConnections", "maxStreams", "maxIngestBitrate", "ingestBitrateWindowSec", "proxyProtocol", "timestampToleranceMs", "timestampJumpMs"]);
  const rtmp: { -readonly [K in keyof RtmpConfig]: RtmpConfig[K] } = {
    host: str(r, "rtmp", "host", "0.0.0.0"),
    port: int(r, "rtmp", "port", 1935, 0, 65535),
    idleTimeoutMs: int(r, "rtmp", "idleTimeoutMs", 10000, 1),
    startupTimeoutMs: int(r, "rtmp", "startupTimeoutMs", 15000, 1),
    noMediaTimeoutMs: int(r, "rtmp", "noMediaTimeoutMs", 10000, 1),
    stallTimeoutMs: int(r, "rtmp", "stallTimeoutMs", 5000, 1, MAX_TIMER_MS),
    maxConnectionDurationMs: int(r, "rtmp", "maxConnectionDurationMs", 172800000, 1, MAX_TIMER_MS),
    maxMessageBytes: int(r, "rtmp", "maxMessageBytes", 8388608, 1),
    maxConnections: int(r, "rtmp", "maxConnections", 1000, 1),
    ...(r.maxStreams === undefined ? {} : { maxStreams: int(r, "rtmp", "maxStreams", 1, 1) }),
    maxIngestBitrate: int(r, "rtmp", "maxIngestBitrate", 20000000, 0),
    ingestBitrateWindowSec: int(r, "rtmp", "ingestBitrateWindowSec", 10, 1, 60),
    proxyProtocol: bool(r, "rtmp", "proxyProtocol"),
    timestampToleranceMs: int(r, "rtmp", "timestampToleranceMs", 100, 0, 1000),
    timestampJumpMs: 0, // set after hls (the default depends on hls.maxSegmentDurationSec)
  };

  if (rtmp.stallTimeoutMs >= rtmp.noMediaTimeoutMs) {
    problems.push(
      `rtmp.stallTimeoutMs: must be < rtmp.noMediaTimeoutMs (${r.stallTimeoutMs === undefined ? "default " : ""}${rtmp.stallTimeoutMs} >= ${rtmp.noMediaTimeoutMs})`,
    );
  }

  // rtmps
  const tls = (parent: Obj, parentName: string, key: string, withListen: boolean): { host: string; port: number; proxyProtocol: boolean; certPath: string; keyPath: string } | undefined => {
    const name = parentName === "" ? key : `${parentName}.${key}`;
    const { o, present } = sub(parent, parentName, key, withListen ? ["host", "port", "certPath", "keyPath", "proxyProtocol"] : ["certPath", "keyPath"]);
    if (!present) return undefined;
    return {
      host: withListen ? str(o, name, "host", "0.0.0.0") : "",
      port: withListen ? int(o, name, "port", 443, 0, 65535) : 0,
      proxyProtocol: withListen ? bool(o, name, "proxyProtocol") : false,
      certPath: str(o, name, "certPath", undefined),
      keyPath: str(o, name, "keyPath", undefined),
    };
  };
  const rt = tls(raw, "", "rtmps", true);
  const rtmps: RtmpsConfig | undefined = rt === undefined ? undefined : Object.freeze(rt);

  // hook
  const h = section("hook", ["url", "secret", "timeoutMs", "maxConcurrent"]);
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
    maxConcurrent: int(h, "hook", "maxConcurrent", 100, 1),
  };

  // http
  const ht = section("http", ["host", "port", "shieldSecret", "tls"]);
  const httpTls = tls(ht, "http", "tls", false);
  const http: HttpConfig = {
    host: str(ht, "http", "host", "0.0.0.0"),
    port: int(ht, "http", "port", 8080, 0, 65535),
    ...(ht.shieldSecret === undefined ? {} : { shieldSecret: secrets(ht, "http", "shieldSecret") }),
    ...(httpTls === undefined ? {} : { tls: Object.freeze({ certPath: httpTls.certPath, keyPath: httpTls.keyPath }) }),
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

  // rtmp.timestampJumpMs (P6 design §2): the default needs hls.maxSegmentDurationSec
  rtmp.timestampJumpMs = int(r, "rtmp", "timestampJumpMs", Math.min(5000, maxSegmentDurationSec * 500), 1);
  if (rtmp.timestampJumpMs <= rtmp.timestampToleranceMs) {
    problems.push(
      `rtmp.timestampJumpMs: must be > rtmp.timestampToleranceMs (${r.timestampJumpMs === undefined ? "default " : ""}${rtmp.timestampJumpMs} <= ${rtmp.timestampToleranceMs})`,
    );
  }
  if (rtmp.timestampJumpMs >= maxSegmentDurationSec * 1000) {
    problems.push(
      `rtmp.timestampJumpMs: must be < hls.maxSegmentDurationSec * 1000 (${r.timestampJumpMs === undefined ? "default " : ""}${rtmp.timestampJumpMs} >= ${maxSegmentDurationSec * 1000})`,
    );
  }

  // control, metadata, events, advertise, shutdown
  const c = requiredSection("control", ["host", "port", "secret"]);
  const control: ControlConfig = {
    host: str(c, "control", "host", "0.0.0.0"),
    port: int(c, "control", "port", 8090, 0, 65535),
    secret: raw.control === undefined ? [] : secrets(c, "control", "secret"),
  };
  const m = requiredSection("metadata", ["secret", "batchMaxMessages", "batchMaxWaitMs", "noProgressTimeoutMs", "heartbeatIntervalMs"]);
  const metadata: MetadataConfig = {
    secret: raw.metadata === undefined ? [] : secrets(m, "metadata", "secret"),
    batchMaxMessages: int(m, "metadata", "batchMaxMessages", 100, 1, 10000),
    batchMaxWaitMs: int(m, "metadata", "batchMaxWaitMs", 1, 1, 60000),
    noProgressTimeoutMs: int(m, "metadata", "noProgressTimeoutMs", 30000, 1000, MAX_TIMER_MS),
    heartbeatIntervalMs: int(m, "metadata", "heartbeatIntervalMs", 5000, 100, 60000),
  };
  const e = requiredSection("events", ["url", "timeoutMs", "bufferSize"]);
  const events: EventsConfig = {
    url: raw.events === undefined ? "" : httpUrl(e, "events", "url"),
    timeoutMs: int(e, "events", "timeoutMs", 3000, 1, MAX_TIMER_MS),
    bufferSize: int(e, "events", "bufferSize", 10000, 1),
  };
  const a = requiredSection("advertise", ["mediaUrl", "controlUrl"]);
  const advertise: AdvertiseConfig = {
    mediaUrl: raw.advertise === undefined ? "" : httpUrl(a, "advertise", "mediaUrl"),
    controlUrl: raw.advertise === undefined ? "" : httpUrl(a, "advertise", "controlUrl"),
  };
  const sd = section("shutdown", ["maxDrainWaitMs", "flushTimeoutMs", "recordingFlushTimeoutMs"]);
  const maxDrainWaitMs = sd.maxDrainWaitMs === undefined ? undefined : int(sd, "shutdown", "maxDrainWaitMs", 1, 1, MAX_TIMER_MS);
  const shutdown: ShutdownConfig = {
    ...(maxDrainWaitMs === undefined ? {} : { maxDrainWaitMs }),
    flushTimeoutMs: int(sd, "shutdown", "flushTimeoutMs", 5000, 1, MAX_TIMER_MS),
    recordingFlushTimeoutMs: int(sd, "shutdown", "recordingFlushTimeoutMs", 10000, 0, MAX_TIMER_MS),
  };

  // metrics (P4 design §2)
  const mt = section("metrics", ["enabled", "host", "port"]);
  if (mt.enabled !== undefined && typeof mt.enabled !== "boolean") problems.push("metrics.enabled: must be a boolean");
  const metrics: MetricsConfig = {
    enabled: typeof mt.enabled === "boolean" ? mt.enabled : true,
    host: str(mt, "metrics", "host", "0.0.0.0"),
    port: int(mt, "metrics", "port", 9464, 0, 65535),
  };

  // log (P5 design D8)
  const lg = section("log", ["level"]);
  const LEVELS: readonly LogLevelName[] = ["debug", "info", "warn", "error"];
  let level: LogLevelName = "info";
  if (lg.level !== undefined) {
    if (typeof lg.level === "string" && (LEVELS as readonly string[]).includes(lg.level)) level = lg.level as LogLevelName;
    else problems.push(`log.level: must be one of ${LEVELS.join(", ")}`);
  }
  const log: LogConfig = { level };

  // transcode (P9 design §3)
  const tc = section("transcode", ["encoder", "ffmpegPath", "maxEncoders", "compatBitrateKbps", "audioBitrateKbps", "stallTimeoutMs", "maxInputBufferMs", "restartMaxDelayMs", "gpuProbeIntervalMs"]);
  const ENCODERS: readonly TranscodeEncoder[] = ["none", "cpu", "gpu"];
  let encoder: TranscodeEncoder = "none";
  if (tc.encoder !== undefined) {
    if (typeof tc.encoder === "string" && (ENCODERS as readonly string[]).includes(tc.encoder)) encoder = tc.encoder as TranscodeEncoder;
    else problems.push(`transcode.encoder: must be one of ${ENCODERS.join(", ")}`);
  }
  const transcode: TranscodeConfig = {
    encoder,
    ffmpegPath: str(tc, "transcode", "ffmpegPath", "ffmpeg"),
    maxEncoders: int(tc, "transcode", "maxEncoders", 0, 0),
    compatBitrateKbps: int(tc, "transcode", "compatBitrateKbps", 6000, 100, 50000),
    audioBitrateKbps: int(tc, "transcode", "audioBitrateKbps", 128, 32, 512),
    stallTimeoutMs: int(tc, "transcode", "stallTimeoutMs", 3000, 500, 60000),
    maxInputBufferMs: int(tc, "transcode", "maxInputBufferMs", 2000, 200, 10000),
    restartMaxDelayMs: int(tc, "transcode", "restartMaxDelayMs", 30000, 1000, 600000),
    gpuProbeIntervalMs: int(tc, "transcode", "gpuProbeIntervalMs", 30000, 1000, 600000),
  };

  // recording (P10 design §2)
  const rc = section("recording", ["storage", "maxBufferBytes", "maxConcurrentUploads", "retryTimeoutMs", "requestTimeoutMs", "indexIntervalMs"]);
  const prefixOf = (o: Obj, sec: string): string => {
    const v = o.prefix;
    if (v === undefined || v === "") return "";
    if (typeof v !== "string" || !PREFIX_RE.test(v) || v.startsWith("/") || v.includes("..") || v.includes("//") || v.split("/").includes(".")) {
      problems.push(`${sec}.prefix: must be empty or match [A-Za-z0-9._/-]+ without a leading "/", "..", "//" or a "." segment`);
      return "";
    }
    return v.endsWith("/") ? v : `${v}/`;
  };
  const storageOf = (): StorageConfig | undefined => {
    const v = rc.storage;
    if (v === undefined) return undefined;
    if (!isObj(v)) {
      problems.push("recording.storage: must be an object");
      return undefined;
    }
    const type = v.type;
    if (type !== "s3" && type !== "dir") {
      problems.push('recording.storage.type: must be "s3" or "dir"');
      return undefined;
    }
    const sec = "recording.storage";
    const { o } = sub(rc, "recording", "storage", type === "s3" ? ["type", "endpoint", "region", "bucket", "accessKeyId", "secretAccessKey", "pathStyle", "prefix"] : ["type", "path", "prefix"]);
    if (type === "dir") return Object.freeze({ type, path: str(o, sec, "path", undefined), prefix: prefixOf(o, sec) });
    const bucket = str(o, sec, "bucket", undefined);
    if (bucket !== "" && /[/\s]/.test(bucket)) problems.push(`${sec}.bucket: must not contain "/" or whitespace`);
    return Object.freeze({
      type,
      endpoint: httpUrl(o, sec, "endpoint"),
      region: str(o, sec, "region", undefined),
      bucket,
      accessKeyId: str(o, sec, "accessKeyId", undefined),
      secretAccessKey: str(o, sec, "secretAccessKey", undefined),
      pathStyle: bool(o, sec, "pathStyle"),
      prefix: prefixOf(o, sec),
    });
  };
  const storage = storageOf();
  const recording: RecordingConfig = {
    ...(storage === undefined ? {} : { storage }),
    maxBufferBytes: int(rc, "recording", "maxBufferBytes", 1073741824, 16777216),
    maxConcurrentUploads: int(rc, "recording", "maxConcurrentUploads", 64, 1, 1024),
    retryTimeoutMs: int(rc, "recording", "retryTimeoutMs", 60000, 1000, MAX_TIMER_MS),
    requestTimeoutMs: int(rc, "recording", "requestTimeoutMs", 15000, 1000, MAX_TIMER_MS),
    indexIntervalMs: int(rc, "recording", "indexIntervalMs", 60000, 1000, MAX_TIMER_MS),
  };

  if (problems.length > 0) throw new ConfigError(problems);

  return Object.freeze({
    nodeId,
    rtmp: Object.freeze(rtmp),
    ...(rtmps === undefined ? {} : { rtmps }),
    hook: Object.freeze(hook),
    http: Object.freeze(http),
    hls: Object.freeze(hls),
    control: Object.freeze(control),
    metadata: Object.freeze(metadata),
    events: Object.freeze(events),
    advertise: Object.freeze(advertise),
    shutdown: Object.freeze(shutdown),
    metrics: Object.freeze(metrics),
    log: Object.freeze(log),
    transcode: Object.freeze(transcode),
    recording: Object.freeze(recording),
  });
}
