import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { createMediaPipeline } from "../src/media/pipeline.js";
import { buildCompatPlan } from "./helpers/ingest-compat.js";
import { ffmpegFlv, HLS, readFlv, recorder } from "./helpers/media.js";

/**
 * P9 V5, e2e-like replay: the stream of the ingest-compat acceptance test (HE-AAC type 5, 32-bit wrap, small backward step,
 * configuration re-send, +60 s jump, restart at 0) fed to the in-process pipeline (aggregates unwrapped, no timing), with a
 * fixed clock. The event hashes (see helpers/golden.ts) are recorded before the P9b refactor and must stay identical.
 */
const tmp = mkdtempSync(join(tmpdir(), "golden-replay-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

it("V5 replay: ingest-compat stream (wrap, step, config re-send, jump, restart) through the pipeline", () => {
  const flv = join(tmp, "source.flv");
  ffmpegFlv(flv, { size: "320x240", fps: 30, rate: 24000, seconds: 20, gop: 30, channels: 2 });
  const plan = buildCompatPlan(readFlv(flv), {
    backStepAtMs: 4000, backStepMs: 50,
    resendConfigAtMs: 7000,
    jumpAtMs: 10000, jumpMs: 60000,
    restartAtMs: 15000,
    aggFromMs: 3000, aggToMs: 12000, aggBatchMs: 200,
  });
  const rec = recorder();
  const sink = createMediaPipeline(
    { hls: { ...HLS, segmentTargetMs: 1000 }, logger: rec.logger, output: rec.output, now: () => 1_700_000_000_000, timestampToleranceMs: 100, timestampJumpMs: 5000 },
    rec.ctl,
  );
  for (const it of plan) (it.type === 9 ? sink.onVideo : sink.onAudio).call(sink, it.ts, it.body);
  sink.close("unpublished");
  expect(rec.of("fail")).toEqual([]);
  expect(rec.of("init")).toHaveLength(1);
  expect(rec.of("segmentStart").filter((s) => s.discontinuity)).toHaveLength(2);
  expect(rec.of("segmentEnd").length).toBeGreaterThan(15);
});
