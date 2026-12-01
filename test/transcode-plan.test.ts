import type { ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { callHook } from "../src/admission/hook.js";
import { planHasWork, planTranscode, planUnits, updatePlan, type PlanSource } from "../src/transcode/plan.js";
import type { LadderEntry } from "../src/transcode/types.js";
import { startStubHook, type Stub } from "./helpers/harness.js";

/** P9c T7: V8 (hook ladder validation, T2 plan, compatibility rendition, resolution change). */

const stubs: Stub[] = [];
afterEach(async () => {
  for (const s of stubs.splice(0)) await s.close();
});

const reply = (res: ServerResponse, body: unknown): void => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};

async function hook(body: unknown) {
  const s = await startStubHook((_q, res) => reply(res, body));
  stubs.push(s);
  return callHook({ url: s.url, secret: "s", timeoutMs: 2000, maxConcurrent: 100 }, { connectionId: "c", nodeId: "n", bootId: "b", app: "live", streamKey: "k", remoteAddress: "r" });
}

const E = { height: 720, bitrate: 2_500_000, maxFrameRate: 30 };
const allow = (transcode: unknown) => ({ allow: true, streamId: "s1", transcode });

describe("V8 hook ladder (R4.6, D19)", () => {
  it("a valid ladder is returned as parsed; absent and [] mean no transcoding", async () => {
    const ladder = [E, { height: 480, bitrate: 1_200_000, maxFrameRate: 30 }];
    expect(await hook(allow(ladder))).toEqual({ allowed: true, streamId: "s1", transcode: ladder, record: false });
    expect(await hook({ allow: true, streamId: "s1" })).toEqual({ allowed: true, streamId: "s1", transcode: [], record: false });
    expect(await hook(allow([]))).toEqual({ allowed: true, streamId: "s1", transcode: [], record: false });
  });

  it("the bounds themselves are valid: heights 144 and 4320, bitrates 100000 and 50000000, frame rates 1 and 120, 8 entries", async () => {
    const edge = [
      { height: 144, bitrate: 100_000, maxFrameRate: 1 },
      { height: 4320, bitrate: 50_000_000, maxFrameRate: 120 },
    ];
    expect(await hook(allow(edge))).toMatchObject({ allowed: true, transcode: edge });
    const eight = Array.from({ length: 8 }, () => E);
    expect(await hook(allow(eight))).toMatchObject({ allowed: true });
  });

  const invalid: [string, unknown][] = [
    ["not an array (object)", {}],
    ["not an array (string)", "720"],
    ["null", null],
    ["a number", 3],
    ["9 entries", Array.from({ length: 9 }, () => E)],
    ["entry null", [null]],
    ["entry number", [720]],
    ["entry array", [[720, 1, 1]]],
    ["height missing", [{ bitrate: 1_000_000, maxFrameRate: 30 }]],
    ["bitrate missing", [{ height: 720, maxFrameRate: 30 }]],
    ["maxFrameRate missing", [{ height: 720, bitrate: 1_000_000 }]],
    ["height fractional", [{ ...E, height: 720.5 }]],
    ["height string", [{ ...E, height: "720" }]],
    ["height odd", [{ ...E, height: 721 }]],
    ["height below 144", [{ ...E, height: 142 }]],
    ["height above 4320", [{ ...E, height: 4322 }]],
    ["bitrate fractional", [{ ...E, bitrate: 1_000_000.5 }]],
    ["bitrate below 100000", [{ ...E, bitrate: 99_999 }]],
    ["bitrate above 50000000", [{ ...E, bitrate: 50_000_001 }]],
    ["bitrate null", [{ ...E, bitrate: null }]],
    ["maxFrameRate 0", [{ ...E, maxFrameRate: 0 }]],
    ["maxFrameRate 121", [{ ...E, maxFrameRate: 121 }]],
    ["maxFrameRate fractional (29.97)", [{ ...E, maxFrameRate: 29.97 }]],
    ["one bad entry among good ones", [E, { ...E, height: 143 }, E]],
  ];
  for (const [name, ladder] of invalid) {
    it(`invalid: ${name} -> deny hook_invalid`, async () => {
      expect(await hook(allow(ladder))).toEqual({ allowed: false, detail: "hook_invalid" });
    });
  }
});

const OPTS = { compatBitrateKbps: 6000, audioBitrateKbps: 128 };
const LADDER: LadderEntry[] = [
  { height: 720, bitrate: 2_500_000, maxFrameRate: 30 },
  { height: 480, bitrate: 1_200_000, maxFrameRate: 30 },
  { height: 360, bitrate: 700_000, maxFrameRate: 30 },
];
const src = (o: Partial<PlanSource> = {}): PlanSource => ({ width: 1280, height: 720, videoCodec: "avc1", audioCodec: "aac", multitrack: false, h264Tracks: [], ...o });

describe("V8 T2 plan (D19, R5.9, R5.10)", () => {
  it("a 720p H.264 source drops the 720 entry and keeps 480 and 360 (widths follow the source aspect, even); no compat, AAC passes", () => {
    const p = planTranscode(LADDER, src(), OPTS);
    expect(p.renditions).toEqual([
      { key: "t1", role: "transcode", width: 854, height: 480, bitrate: 1_200_000, maxFrameRate: 30 },
      { key: "t2", role: "transcode", width: 640, height: 360, bitrate: 700_000, maxFrameRate: 30 },
    ]);
    expect(p.audio.transcode).toBe(false);
    expect(planUnits(p)).toBe(2);
  });

  it("entries at or above the source height are dropped (equal height too); nothing above the source is ever produced", () => {
    const p = planTranscode([{ height: 1080, bitrate: 5_000_000, maxFrameRate: 30 }, ...LADDER], src({ width: 1920, height: 1080 }), OPTS);
    expect(p.renditions.map((r) => r.height)).toEqual([720, 480, 360]);
    expect(planTranscode(LADDER, src({ width: 640, height: 360 }), OPTS).renditions).toEqual([]);
    expect(planUnits(planTranscode(LADDER, src({ width: 640, height: 360 }), OPTS))).toBe(0);
  });

  it("HEVC and AV1 sources get a compat rendition at the source size with compatBitrateKbps and the source frame rate (first, then the ladder)", () => {
    for (const videoCodec of ["hvc1", "av01"] as const) {
      const p = planTranscode(LADDER, src({ width: 1920, height: 1080, videoCodec }), { ...OPTS, compatBitrateKbps: 4000 });
      expect(p.renditions[0]).toEqual({ key: "compat", role: "compat", width: 1920, height: 1080, bitrate: 4_000_000, maxFrameRate: null });
      expect(p.renditions.slice(1).map((r) => [r.role, r.height])).toEqual([["transcode", 720], ["transcode", 480], ["transcode", 360]]);
      expect(planUnits(p)).toBe(4);
    }
    expect(planTranscode([], src({ videoCodec: "hvc1" }), OPTS).renditions.map((r) => r.role)).toEqual(["compat"]);
  });

  it("non-AAC audio needs the AAC encoder: +1 unit and audio.transcode, at the configured bitrate", () => {
    for (const audioCodec of ["opus", "flac", "ac3"] as const) {
      const p = planTranscode([], src({ audioCodec }), { ...OPTS, audioBitrateKbps: 96 });
      expect(p.audio).toEqual({ transcode: true, bitrate: 96_000 });
      expect(planUnits(p)).toBe(1);
      expect(planHasWork(p)).toBe(true);
    }
    expect(planHasWork(planTranscode([], src(), OPTS))).toBe(false);
  });

  it("multitrack input ignores the ladder (R5.9); H.264 primary: nothing to do", () => {
    const p = planTranscode(LADDER, src({ width: 1920, height: 1080, multitrack: true }), OPTS);
    expect(p.renditions).toEqual([]);
    expect(planHasWork(p)).toBe(false);
  });

  it("multitrack whose top-resolution track is not H.264 gets compat; an H.264 track at the primary's size makes it unnecessary", () => {
    const hevcTop = src({ width: 1920, height: 1080, videoCodec: "hvc1", multitrack: true });
    expect(planTranscode(LADDER, hevcTop, OPTS).renditions.map((r) => [r.role, r.height])).toEqual([["compat", 1080]]);
    expect(planTranscode(LADDER, { ...hevcTop, h264Tracks: [{ width: 1280, height: 720 }] }, OPTS).renditions.map((r) => r.role)).toEqual(["compat"]); // a lower H.264 track is not at the top resolution
    expect(planTranscode(LADDER, { ...hevcTop, h264Tracks: [{ width: 1920, height: 1080 }] }, OPTS).renditions).toEqual([]);
  });
});

describe("V8 source resolution change (D19 plan.update)", () => {
  it("compat follows the new resolution; renditions no longer below the source are removed (they release units); none are added", () => {
    const plan = planTranscode(LADDER, src({ width: 1920, height: 1080, videoCodec: "hvc1" }), OPTS); // compat 1080 + 720 + 480 + 360
    expect(planUnits(plan)).toBe(4);

    const down = updatePlan(plan, src({ width: 854, height: 480, videoCodec: "hvc1" }));
    expect(down.removed.map((r) => r.height)).toEqual([720, 480]);
    expect(down.retargeted).toEqual({ key: "compat", role: "compat", width: 854, height: 480, bitrate: 6_000_000, maxFrameRate: null });
    expect(down.plan.renditions.map((r) => [r.role, r.height, r.width])).toEqual([["compat", 480, 854], ["transcode", 360, 640]]);
    expect(planUnits(down.plan)).toBe(2);
    expect(down.plan.source.height).toBe(480);

    // back up: the removed ones do not come back; compat follows
    const up = updatePlan(down.plan, src({ width: 3840, height: 2160, videoCodec: "hvc1" }));
    expect(up.removed).toEqual([]);
    expect(up.plan.renditions.map((r) => [r.role, r.height])).toEqual([["compat", 2160], ["transcode", 360]]);
  });

  it("a plan without compat only loses renditions; the audio decision is kept", () => {
    const plan = planTranscode(LADDER, src({ audioCodec: "opus" }), OPTS); // 480, 360 + audio
    const u = updatePlan(plan, src({ width: 640, height: 360, audioCodec: "opus" }));
    expect(u.retargeted).toBeNull();
    expect(u.removed.map((r) => r.height)).toEqual([480, 360]);
    expect(u.plan.renditions).toEqual([]);
    expect(u.plan.audio.transcode).toBe(true);
    expect(planUnits(u.plan)).toBe(1);
  });
});
