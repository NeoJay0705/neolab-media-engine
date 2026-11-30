import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { startHookServer } from "../../examples/hook-server/server.mjs";
import { parseConfig, type Config } from "../../src/config/index.js";
import { HlsStore } from "../../src/hls/store.js";
import { createHttpServer, type HttpServer } from "../../src/http/server.js";
import { createLogger } from "../../src/log/index.js";
import { createMediaPipeline } from "../../src/media/pipeline.js";
import { createRtmpServer, type RtmpServer } from "../../src/rtmp/server.js";
import { HOOK_SECRET, P2_REQUIRED, STREAM_KEY, waitFor, type LogLine } from "./harness.js";
import { get, type Res } from "./hls.js";

export interface Full {
  config: Config;
  rtmpPort: number;
  base: string;
  http: HttpServer;
  store: HlsStore;
  rtmp: RtmpServer;
  logs(): LogLine[];
  closedLogs(): LogLine[];
  /** connectionIds from "publish accepted" log lines, in order. */
  accepted(): string[];
  stop(): Promise<void>;
}

export interface FullOptions {
  rtmp?: Record<string, number>;
  hls?: Record<string, number>;
  keys?: Record<string, string>;
}

/** In-process RTMP + HTTP servers wired like main.ts, plus the example hook server. */
export async function startFull(o: FullOptions = {}): Promise<Full> {
  const hook = await startHookServer({ secret: HOOK_SECRET, keys: o.keys ?? { [STREAM_KEY]: "stream-1" }, port: 0, host: "127.0.0.1" });
  const config = parseConfig({
    nodeId: "node-test",
    rtmp: { host: "127.0.0.1", port: 0, idleTimeoutMs: 20000, startupTimeoutMs: 20000, noMediaTimeoutMs: 20000, ...o.rtmp },
    hook: { url: `http://127.0.0.1:${hook.port}/`, secret: HOOK_SECRET, timeoutMs: 3000 },
    http: { host: "127.0.0.1", port: 0 },
    hls: o.hls ?? {},
    ...P2_REQUIRED,
  });
  const lines: string[] = [];
  const logger = createLogger((l) => lines.push(l));
  const store = new HlsStore({ hls: config.hls, logger });
  const http = createHttpServer({ config, logger, store });
  const rtmp = createRtmpServer({
    config,
    nodeId: "node-test",
    bootId: "boot-test",
    logger,
    sinkFactory: (info, ctl) => {
      const output = store.output(info.connectionId, info.streamId);
      return createMediaPipeline({ hls: config.hls, timestampToleranceMs: config.rtmp.timestampToleranceMs, timestampJumpMs: config.rtmp.timestampJumpMs, logger, output, addRendition: output.addRendition }, ctl);
    },
  });
  const h = await http.listen();
  const r = await rtmp.listen();
  const logs = (): LogLine[] => lines.map((l) => JSON.parse(l) as LogLine);
  return {
    config,
    rtmpPort: r.port,
    base: `http://127.0.0.1:${h.port}`,
    http,
    store,
    rtmp,
    logs,
    closedLogs: () => logs().filter((l) => l.msg === "connection closed"),
    accepted: () => logs().filter((l) => l.msg === "publish accepted").map((l) => l.connectionId as string),
    stop: async () => {
      await rtmp.close();
      await http.close();
      store.close();
      await hook.close();
    },
  };
}

export const playlistPath = (id: string, q = ""): string => `/live/${id}/llhls.m3u8${q}`;

/** Polls the playlist until `pred` accepts it. */
export async function waitPlaylist(base: string, id: string, pred: (text: string) => boolean, timeoutMs = 20000, label = "playlist"): Promise<string> {
  const start = Date.now();
  for (;;) {
    const r = await get(base, playlistPath(id));
    if (r.status === 200 && pred(r.text)) return r.text;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}; last status ${r.status}\n${r.text}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

export const waitAccepted = (f: Full, n = 1): Promise<string[]> => waitFor(() => (f.accepted().length >= n ? f.accepted() : undefined), 20000, "publish accepted");

export function attr(text: string, re: RegExp): string {
  const m = re.exec(text);
  if (!m) throw new Error(`no match for ${re} in\n${text}`);
  return m[1]!;
}

export interface Probe {
  streams: { codec_type: string; codec_name: string; codec_tag_string: string; width?: number; height?: number }[];
}

export function ffprobe(path: string): Probe {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", path], { encoding: "utf8" });
  if (r.status !== 0 || r.stderr) throw new Error(`ffprobe failed: ${r.stderr}`);
  return JSON.parse(r.stdout) as Probe;
}

export const fetchOk = async (base: string, path: string): Promise<Res> => {
  const r = await get(base, path);
  if (r.status !== 200) throw new Error(`GET ${path} -> ${r.status}`);
  return r;
};

export const writeBuf = (path: string, ...bufs: Buffer[]): void => writeFileSync(path, Buffer.concat(bufs));
