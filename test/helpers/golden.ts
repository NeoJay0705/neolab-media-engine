import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { relative } from "node:path";
import { afterAll, afterEach, expect } from "vitest";
import type { PipelineOutput } from "../../src/media/pipeline.js";

/**
 * P9 V5 golden hashes: a SHA-256 over every event the media pipeline / cutter emitted in a test (init, segmentStart,
 * part with all payload bytes, hint, segmentEnd, end, ready, fail), recorded on the code before the P9b scheduler
 * refactor (`test/golden/v5-hashes.json`) and verified after it. Importing this module hooks `afterEach` / `afterAll`
 * of the importing test file; `recorder()` (helpers/media.ts), `goldenTap` and `goldenTrack` register event lists.
 *
 * Record: `GOLDEN_RECORD=1 npx vitest run --no-file-parallelism <files>` after deleting the JSON. Verify: a plain run.
 */

export const GOLDEN_PATH = new URL("../golden/v5-hashes.json", import.meta.url).pathname;
const RECORD = process.env["GOLDEN_RECORD"] === "1";
const ROOT = new URL("../../", import.meta.url).pathname;

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** JSON-able form of an event: Buffers become `{ $buf: sha256, len }`, so every payload byte is covered. */
export function canon(v: unknown): Json {
  if (v === undefined) return null;
  if (Buffer.isBuffer(v)) return { $buf: createHash("sha256").update(v).digest("hex"), len: v.length };
  if (Array.isArray(v)) return v.map(canon);
  if (typeof v === "object" && v !== null) {
    const o: { [k: string]: Json } = {};
    for (const k of Object.keys(v).sort()) {
      const x = (v as Record<string, unknown>)[k];
      if (x !== undefined) o[k] = canon(x);
    }
    return o;
  }
  return v as Json;
}

/**
 * Events -> SHA-256. A `programDateTime` within a day of the real clock comes from a pipeline without an injected clock:
 * it is hashed relative to the first one of the list (the absolute wall time is not reproducible).
 */
export function hashEvents(events: readonly unknown[]): string {
  const h = createHash("sha256");
  const wallNow = Date.now();
  let base: number | undefined;
  for (const ev of events) {
    const c = canon(ev) as { [k: string]: Json };
    const pdt = c["programDateTime"];
    if (typeof pdt === "number" && Math.abs(pdt - wallNow) < 86_400_000) {
      base ??= pdt;
      c["programDateTime"] = { wallRelative: pdt - base };
    }
    h.update(JSON.stringify(c)).update("\n");
  }
  return h.digest("hex");
}

let tracked: (readonly unknown[])[] = [];
const seen = new Map<string, number>();
const fileKeys = new Set<string>();
const recorded: Record<string, string[]> = {};

/** Registers an event list (appended to later) for the running test. */
export function goldenTrack<T extends readonly unknown[]>(events: T): T {
  tracked.push(events);
  return events;
}

/** A PipelineOutput that records into a tracked list, then forwards to `inner` (for pipelines writing to a store). */
export function goldenTap(inner: PipelineOutput): PipelineOutput {
  const events = goldenTrack<unknown[]>([]);
  return {
    init: (version, bytes, info) => { events.push({ e: "init", version, bytes, info }); inner.init(version, bytes, info); },
    segmentStart: (s) => { events.push({ e: "segmentStart", ...s }); inner.segmentStart(s); },
    part: (p) => { events.push({ e: "part", ...p }); inner.part(p); },
    hint: (n) => { events.push({ e: "hint", ...n }); inner.hint(n); },
    segmentEnd: (s) => { events.push({ e: "segmentEnd", ...s }); inner.segmentEnd(s); },
    end: () => { events.push({ e: "end" }); inner.end(); },
  };
}

/**
 * The inputs are FFmpeg-encoded at test time, so the hashes hold only for the FFmpeg build and the CPU model
 * that recorded them (`$ffmpeg` and `$cpu` keys; the encoder output differs between CPUs); otherwise the comparison is skipped.
 */
const FFMPEG_KEY = "$ffmpeg";
const CPU_KEY = "$cpu";
const ffmpegVersion = (): string => spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).stdout?.split("\n")[0]?.trim() ?? "";
const cpuModel = (): string => cpus()[0]?.model.trim() ?? "";
let sameMachine: boolean | undefined;
const verifying = (): boolean => (sameMachine ??= readGolden()[FFMPEG_KEY]?.[0] === ffmpegVersion() && readGolden()[CPU_KEY]?.[0] === cpuModel());

const readGolden = (): Record<string, string[]> => (existsSync(GOLDEN_PATH) ? (JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, string[]>) : {});

afterEach(() => {
  const st = expect.getState();
  const lists = tracked;
  tracked = [];
  if (lists.length === 0) return;
  const base = `${relative(ROOT, st.testPath ?? "")}::${st.currentTestName ?? ""}`;
  const n = (seen.get(base) ?? 0) + 1;
  seen.set(base, n);
  const key = n === 1 ? base : `${base}#${n}`;
  const hashes = lists.map(hashEvents);
  fileKeys.add(key);
  if (RECORD) {
    recorded[key] = hashes;
    return;
  }
  if (!verifying()) return;
  const want = readGolden()[key];
  expect(want, `no golden hashes recorded for "${key}"`).toBeDefined();
  expect(hashes, `golden hashes of "${key}"`).toEqual(want);
});

afterAll(() => {
  const file = relative(ROOT, expect.getState().testPath ?? "");
  if (RECORD) {
    const all: Record<string, string[]> = { ...readGolden(), ...recorded, [FFMPEG_KEY]: [ffmpegVersion()], [CPU_KEY]: [cpuModel()] };
    const sorted = Object.fromEntries(Object.keys(all).sort().map((k) => [k, all[k]!]));
    writeFileSync(GOLDEN_PATH, `${JSON.stringify(sorted, null, 1)}\n`);
    return;
  }
  if (!verifying()) return;
  // Every recorded key of this file must have been exercised (a renamed or removed test would otherwise drop its check).
  const missing = Object.keys(readGolden()).filter((k) => k.startsWith(`${file}::`) && !fileKeys.has(k));
  expect(missing, "golden keys without a matching test").toEqual([]);
});
