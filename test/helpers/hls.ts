import { P2_REQUIRED } from "./harness.js";
import { parseConfig, type Config } from "../../src/config/index.js";
import { HlsStore } from "../../src/hls/store.js";
import { createHttpServer, type HttpServer } from "../../src/http/server.js";
import { createLogger } from "../../src/log/index.js";
import type { PipelineOutput } from "../../src/media/pipeline.js";

export const CID = "conn-1";
export const SID = "stream-1";

export interface HlsFixture {
  config: Config;
  store: HlsStore;
  http: HttpServer;
  base: string;
  /** Fake clock used by the store (epoch ms). */
  clock: { now: number };
  lines: string[];
  stop(): Promise<void>;
}

export async function startHls(hls: Record<string, number> = {}): Promise<HlsFixture> {
  const h: Record<string, number> = { partTargetMs: 500, segmentTargetMs: 2000, maxSegmentDurationSec: 4, extraWindowSegments: 0, holdTimeoutMs: 300, retentionMs: 60000, ...hls };
  if (h.holdTimeoutMs === 0) delete h.holdTimeoutMs; // 0 = absent: the derived default applies
  const config = parseConfig({
    nodeId: "node-test",
    hook: { url: "http://127.0.0.1:1/hook", secret: "s" },
    http: { host: "127.0.0.1", port: 0 },
    hls: h,
    ...P2_REQUIRED,
  });
  const lines: string[] = [];
  const logger = createLogger((l) => lines.push(l));
  const clock = { now: 1_000_000 };
  const store = new HlsStore({ hls: config.hls, logger, now: () => clock.now });
  const http = createHttpServer({ config, logger, store });
  const { port } = await http.listen();
  return {
    config,
    store,
    http,
    base: `http://127.0.0.1:${port}`,
    clock,
    lines,
    stop: async () => {
      store.close();
      await http.close();
    },
  };
}

export const bytesOf = (msn: number, index: number): Buffer => Buffer.from(`PART-${msn}.${index}`);

/** Drives a PipelineOutput in the same order as the real pipeline / cutter. */
export class Producer {
  private nextHint: { msn: number; index: number } | null = null;
  constructor(
    readonly out: PipelineOutput,
    readonly partSec = 0.5,
  ) {}

  init(version: number): void {
    this.out.init(version, Buffer.from(`INIT-${version}`), { codecs: "avc1.64001f,mp4a.40.2", width: 640 + version, height: 360, channels: 2, sampleRate: 48000 });
  }

  /** The first segment is announced together with its first part, like the pipeline does. */
  segmentStart(msn: number, o: { initVersion?: number; discontinuity?: boolean; pdt?: number } = {}): void {
    this.out.segmentStart({ msn, initVersion: o.initVersion ?? 0, discontinuity: o.discontinuity ?? false, programDateTime: o.pdt ?? Date.UTC(2026, 0, 1, 0, 0, msn * 2) });
  }

  part(msn: number, index: number, o: { independent?: boolean; durationSec?: number } = {}): void {
    this.out.part({ msn, index, durationSec: o.durationSec ?? this.partSec, independent: o.independent ?? index === 0, bytes: bytesOf(msn, index) });
  }

  hint(msn: number, index: number): void {
    this.out.hint({ msn, index });
  }

  segmentEnd(msn: number, durationSec: number, frameRate = 0): void {
    this.out.segmentEnd({ msn, durationSec, frameRate });
  }

  /**
   * Produces segment `msn` with `parts` parts (hint after each non-final part), ends it, and starts msn+1 with its hint
   * unless `last`. Assumes `msn` was already started.
   */
  complete(msn: number, parts: number, o: { durationSec?: number; last?: boolean; next?: { initVersion?: number; discontinuity?: boolean } } = {}): void {
    for (let i = 0; i < parts; i++) {
      this.part(msn, i);
      if (i < parts - 1) this.hint(msn, i + 1);
    }
    this.segmentEnd(msn, o.durationSec ?? parts * this.partSec);
    if (!o.last) {
      this.segmentStart(msn + 1, o.next ?? {});
      this.hint(msn + 1, 0);
    }
  }

  /** init + segments 0..n-1 complete, segment n open without parts and hinted (msn n, part 0). */
  upTo(n: number, partsPerSegment = 4): void {
    this.init(0);
    this.segmentStart(0);
    for (let m = 0; m < n; m++) this.complete(m, partsPerSegment);
  }
}

export interface Res {
  status: number;
  headers: Headers;
  text: string;
  body: Buffer;
}

export async function get(base: string, path: string, init: RequestInit = {}): Promise<Res> {
  const r = await fetch(base + path, init);
  const body = Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, text: body.toString("utf8"), body };
}

export const lines = (text: string): string[] => text.split("\n").filter((l) => l !== "");

export const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));
