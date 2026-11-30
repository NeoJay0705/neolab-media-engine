import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderPlaylist } from "../src/hls/playlist.js";
import { HlsStore } from "../src/hls/store.js";
import { parseAudioSpecificConfig } from "../src/media/aac.js";
import { codecString, createMediaPipeline, type PipelineOutput } from "../src/media/pipeline.js";
import {
  digest, feed, ffmpegDecode, ffmpegFlv, ffprobeStreams, HLS, readFlv, recorder, type Ev, type FlvTag,
} from "./helpers/media.js";

const NOW = 1_700_000_000_000;
let dir: string;
let a: FlvTag[];
let b: FlvTag[];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "media-pipeline-"));
  ffmpegFlv(join(dir, "a.flv"), { size: "320x240", fps: 30, rate: 44100, seconds: 6, gop: 60 });
  ffmpegFlv(join(dir, "b.flv"), { size: "640x360", fps: 30, rate: 48000, seconds: 5, gop: 60 });
  ffmpegFlv(join(dir, "g250.flv"), { size: "320x240", fps: 30, rate: 44100, seconds: 20, gop: 250 });
  ffmpegFlv(join(dir, "g600.flv"), { size: "320x240", fps: 30, rate: 44100, seconds: 25, gop: 600 });
  a = readFlv(join(dir, "a.flv"));
  b = readFlv(join(dir, "b.flv"));
}, 120_000);

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function run(tags: FlvTag[], close = true) {
  const rec = recorder();
  const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, rec.ctl);
  feed(sink, tags);
  if (close) sink.close("unpublished");
  return { rec, sink };
}

const segmentBytes = (events: Ev[], msn: number): Buffer =>
  Buffer.concat(events.flatMap((e) => (e.e === "part" && e.msn === msn ? [e.bytes] : [])));

describe("ffprobe / ffmpeg decodability (V1-style)", () => {
  it("init + one part and init + one full segment decode as h264 320x240 + aac", () => {
    const { rec } = run(a);
    const init = rec.of("init")[0]!.bytes;
    const part0 = rec.of("part")[0]!;
    expect(part0.msn).toBe(0);
    expect(part0.independent).toBe(true);
    const partFile = join(dir, "init+part.mp4");
    const segFile = join(dir, "init+segment.mp4");
    writeFileSync(partFile, Buffer.concat([init, part0.bytes]));
    const seg0Parts = rec.of("part").filter((p) => p.msn === 0);
    expect(seg0Parts.length).toBeGreaterThan(3);
    writeFileSync(segFile, Buffer.concat([init, segmentBytes(rec.events, 0)]));
    for (const f of [partFile, segFile]) {
      const probe = ffprobeStreams(f);
      const v = probe.streams.find((s) => s.codec_name === "h264")!;
      const au = probe.streams.find((s) => s.codec_name === "aac")!;
      expect(v).toMatchObject({ width: 320, height: 240 });
      expect(au).toMatchObject({ sample_rate: "44100" });
      const dec = ffmpegDecode(f);
      expect(dec.stderr).toBe("");
      expect(dec.status).toBe(0);
    }
  });

  it("every segment decodes with init and the whole stream is emitted in order", () => {
    const { rec } = run(a);
    const inits = rec.of("init");
    expect(inits).toHaveLength(1);
    const segs = rec.of("segmentEnd");
    expect(segs.length).toBeGreaterThanOrEqual(3);
    for (const s of segs.slice(0, 3)) {
      const f = join(dir, `seg-${s.msn}.mp4`);
      writeFileSync(f, Buffer.concat([inits[0]!.bytes, segmentBytes(rec.events, s.msn)]));
      const dec = ffmpegDecode(f);
      expect(dec.stderr).toBe("");
      expect(dec.status).toBe(0);
    }
    expect(segs[0]!.durationSec).toBeCloseTo(2, 1);
  });
});

describe("pipeline events", () => {
  it("emits init -> segmentStart -> part, ready right after the first part, hint after every non-final part", () => {
    const { rec } = run(a);
    const ev = rec.events;
    expect(ev[0]!.e).toBe("init");
    expect(ev[1]).toMatchObject({ e: "segmentStart", msn: 0, initVersion: 0, discontinuity: false, programDateTime: NOW });
    expect(ev[2]!.e).toBe("part");
    expect(ev[3]!.e).toBe("ready");
    expect(rec.of("ready")).toHaveLength(1);
    const flat = ev.filter((e) => e.e === "part" || e.e === "hint");
    flat.forEach((e, i) => {
      if (e.e === "hint") expect(flat[i + 1]).toMatchObject({ e: "part", msn: e.msn, index: e.index });
    });
    expect(rec.of("hint")).toHaveLength(rec.of("part").length - 1);
    // programDateTime = wall clock at first sample + DTS offset of the segment start
    const starts = rec.of("segmentStart");
    expect(starts[1]!.programDateTime - starts[0]!.programDateTime).toBeGreaterThanOrEqual(1999);
    expect(starts[1]!.programDateTime - starts[0]!.programDateTime).toBeLessThanOrEqual(2001);
    expect(rec.of("end")).toHaveLength(1);
    expect(ev.at(-1)!.e).toBe("end");
  });

  it("close after ready: final part, segmentEnd, end, and no trailing hint", () => {
    const { rec } = run(a.filter((t) => t.ts <= 1300));
    const tail = rec.events.slice(-3);
    expect(tail.map((e) => e.e)).toEqual(["part", "segmentEnd", "end"]);
    const lastHint = rec.of("hint").at(-1)!;
    const finalPart = tail[0] as Extract<Ev, { e: "part" }>;
    expect({ msn: lastHint.msn, index: lastHint.index }).toEqual({ msn: finalPart.msn, index: finalPart.index });
    expect(rec.events.at(-4)!.e).toBe("hint");
    const seg = tail[1] as Extract<Ev, { e: "segmentEnd" }>;
    const sum = rec.of("part").filter((p) => p.msn === seg.msn).reduce((n, p) => n + p.durationSec, 0);
    expect(seg.durationSec).toBeCloseTo(sum, 9);
  });

  it("close before ready emits only end", () => {
    const { rec } = run(a.filter((t) => t.ts <= 100));
    expect(rec.events.map((e) => e.e)).toEqual(["end"]);
    const { rec: empty } = run([]);
    expect(empty.events.map((e) => e.e)).toEqual(["end"]);
  });

  it("drops video before the first keyframe and audio before the first segment; needs both configs", () => {
    const videoCfg = a.find((t) => t.type === 9 && t.body[1] === 0)!;
    const audioCfg = a.find((t) => t.type === 8 && t.body[1] === 0)!;
    const frames = a.filter((t) => t.type === 9 && t.body[1] === 1);
    // video-only stream never becomes ready
    const { rec } = run([videoCfg, ...frames], true);
    expect(rec.events.map((e) => e.e)).toEqual(["end"]);
    // a non-key frame before the first keyframe is dropped
    const rec2 = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec2.logger, output: rec2.output, now: () => NOW }, rec2.ctl);
    sink.onVideo(0, videoCfg.body);
    sink.onAudio(0, audioCfg.body);
    const inter = Buffer.from(frames.find((f) => f.body[0] === 0x27)!.body);
    sink.onVideo(0, inter);
    sink.close("unpublished");
    expect(rec2.events.map((e) => e.e)).toEqual(["end"]);
  });

  it("the same input produces byte-identical output (deterministic)", () => {
    expect(digest(run(a).rec.events)).toEqual(digest(run(a).rec.events));
  });
});

describe("V4: maximum segment duration", () => {
  it("accepts -g 250 at 30 fps with the default config", () => {
    const { rec } = run(readFlv(join(dir, "g250.flv")));
    expect(rec.of("fail")).toEqual([]);
    const ends = rec.of("segmentEnd");
    expect(ends.length).toBeGreaterThanOrEqual(2);
    expect(ends[0]!.durationSec).toBeCloseTo(250 / 30, 1);
    for (const e of ends) expect(e.durationSec).toBeLessThanOrEqual(12);
  });

  it("-g 600 at 30 fps fails with segment_too_long when the open segment plus one frame passes 12 s, before the 2nd keyframe", () => {
    const tags = readFlv(join(dir, "g600.flv"));
    const rec = recorder();
    let lastTs = -1;
    let failTs = -1;
    const ctl = { ready: rec.ctl.ready, limitExceeded: rec.ctl.limitExceeded, fail: (d: string) => { failTs = lastTs; rec.ctl.fail(d); } };
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, ctl);
    for (const t of tags) {
      lastTs = t.ts;
      if (t.type === 9) sink.onVideo(t.ts, t.body);
      else if (t.type === 8) sink.onAudio(t.ts, t.body);
    }
    expect(rec.of("fail")).toEqual([{ e: "fail", detail: "segment_too_long" }]);
    // the last frame could end the segment at ts + 1 frame (33 ms): rejected as soon as that passes 12 s
    expect(failTs).toBeGreaterThan(11_900);
    expect(failTs).toBeLessThanOrEqual(12_000);
    expect(rec.of("segmentStart")).toHaveLength(1); // the 2nd keyframe (20 s) never started a segment
    // input after fail() is ignored
    expect(rec.of("part").every((p) => p.msn === 0)).toBe(true);
    sink.close("protocol_error");
    expect(rec.events.at(-1)!.e).toBe("end");
  });
});

describe("V5: codec config change", () => {
  const offset = () => Math.max(...a.map((t) => t.ts)) + 100;

  it("a->b gives exactly one new init version and one discontinuity; both sides decode", () => {
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, rec.ctl);
    feed(sink, a);
    feed(sink, b, offset());
    sink.close("unpublished");
    expect(rec.of("fail")).toEqual([]);
    const inits = rec.of("init");
    expect(inits.map((i) => i.version)).toEqual([0, 1]);
    const starts = rec.of("segmentStart");
    const discont = starts.filter((s) => s.discontinuity);
    expect(discont).toHaveLength(1);
    expect(discont[0]!.initVersion).toBe(1);
    for (const s of starts) expect(s.initVersion).toBe(s.msn < discont[0]!.msn ? 0 : 1);
    // order: init(1) comes right before the discontinuity segment start, after the previous segment ended and the
    // hint of the new segment's part 0 (so the live playlist keeps a PRELOAD-HINT while waiting for the keyframe)
    const iInit1 = rec.events.findIndex((e) => e.e === "init" && e.version === 1);
    expect(rec.events[iInit1 + 1]).toMatchObject({ e: "segmentStart", discontinuity: true, msn: discont[0]!.msn });
    expect(rec.events[iInit1 - 1]).toMatchObject({ e: "hint", msn: discont[0]!.msn, index: 0 });
    expect(rec.events[iInit1 - 2]).toMatchObject({ e: "segmentEnd", msn: discont[0]!.msn - 1 });
    // msn is continuous across the change
    expect(starts.map((s) => s.msn)).toEqual(starts.map((_, i) => i));

    // pre-change side
    const f0 = join(dir, "v5-a.mp4");
    writeFileSync(f0, Buffer.concat([inits[0]!.bytes, segmentBytes(rec.events, 0)]));
    expect(ffmpegDecode(f0)).toEqual({ status: 0, stderr: "" });

    // post-change side: init alone reports 640x360 / 48000, and its first segment decodes
    const initFile = join(dir, "v5-init1.mp4");
    writeFileSync(initFile, inits[1]!.bytes);
    const probe = ffprobeStreams(initFile);
    expect(probe.streams.find((s) => s.codec_name === "h264")).toMatchObject({ width: 640, height: 360 });
    expect(probe.streams.find((s) => s.codec_name === "aac")).toMatchObject({ sample_rate: "48000" });
    const f1 = join(dir, "v5-b.mp4");
    writeFileSync(f1, Buffer.concat([inits[1]!.bytes, segmentBytes(rec.events, discont[0]!.msn)]));
    expect(ffmpegDecode(f1)).toEqual({ status: 0, stderr: "" });
    expect(ffprobeStreams(f1).streams.find((s) => s.codec_name === "h264")).toMatchObject({ width: 640, height: 360 });
  });

  it("re-feeding a's identical config mid-stream changes nothing", () => {
    const baseline = run(a).rec.events;
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, rec.ctl);
    const vcfg = a.find((t) => t.type === 9 && t.body[1] === 0)!;
    const acfg = a.find((t) => t.type === 8 && t.body[1] === 0)!;
    let lastV = 0;
    let lastA = 0;
    let n = 0;
    for (const t of a) {
      if (t.type === 9) { sink.onVideo(t.ts, t.body); lastV = t.ts; }
      else if (t.type === 8) { sink.onAudio(t.ts, t.body); lastA = t.ts; }
      if (++n % 40 === 0) {
        sink.onVideo(lastV, vcfg.body);
        sink.onAudio(lastA, acfg.body);
      }
    }
    sink.close("unpublished");
    expect(rec.of("init")).toHaveLength(1);
    expect(rec.of("segmentStart").some((s) => s.discontinuity)).toBe(false);
    expect(digest(rec.events)).toEqual(digest(baseline));
  });

  it("before ready, a changed config just replaces the stored one (no discontinuity, one init)", () => {
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, rec.ctl);
    // b's configs first, then a's configs + frames, all before the first part is produced
    feed(sink, b.filter((t) => t.ts === 0 && (t.body[1] === 0)).slice(0, 2));
    feed(sink, a);
    sink.close("unpublished");
    expect(rec.of("init")).toHaveLength(1);
    expect(rec.of("segmentStart").every((s) => !s.discontinuity && s.initVersion === 0)).toBe(true);
    const f = join(dir, "v5-prebuilt.mp4");
    writeFileSync(f, Buffer.concat([rec.of("init")[0]!.bytes, segmentBytes(rec.events, 0)]));
    expect(ffprobeStreams(f).streams.find((s) => s.codec_name === "h264")).toMatchObject({ width: 320, height: 240 });
    expect(ffmpegDecode(f)).toEqual({ status: 0, stderr: "" });
  });

  it("before ready, a changed config after the first keyframe restarts the first segment silently (msn 0, one init, no discontinuity)", () => {
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, rec.ctl);
    feed(sink, a.filter((t) => t.ts <= 100)); // opens segment 0 internally; nothing published yet
    feed(sink, b, 200);
    sink.close("unpublished");
    expect(rec.of("fail")).toEqual([]);
    expect(rec.of("init")).toHaveLength(1);
    expect(rec.of("segmentStart")[0]).toMatchObject({ msn: 0, initVersion: 0, discontinuity: false });
    expect(rec.of("segmentStart").every((s) => !s.discontinuity)).toBe(true);
    const f = join(dir, "v5-prereset.mp4");
    writeFileSync(f, Buffer.concat([rec.of("init")[0]!.bytes, segmentBytes(rec.events, 0)]));
    expect(ffprobeStreams(f).streams.find((s) => s.codec_name === "h264")).toMatchObject({ width: 640, height: 360 });
    expect(ffmpegDecode(f)).toEqual({ status: 0, stderr: "" });
  });
});

describe("V8: codec string", () => {
  const avcc = (p: number, c: number, l: number) => ({ raw: Buffer.from([1, p, c, l, 0xff, 0xe1]) });
  const aac = (asc: number[]) => parseAudioSpecificConfig(Buffer.from(asc));

  it("avc1 from profile / compatibility / level, zero-padded lowercase hex", () => {
    expect(codecString(avcc(0x64, 0x00, 0x1f), aac([0x12, 0x10]))).toBe("avc1.64001f,mp4a.40.2");
    expect(codecString(avcc(0x42, 0xe0, 0x0a), aac([0x12, 0x10]))).toBe("avc1.42e00a,mp4a.40.2");
  });

  it("mp4a.40.<objectType>: plain and escaped (objectType 31 -> 32 + 10 = 42)", () => {
    expect(aac([0x12, 0x10]).objectType).toBe(2);
    expect(codecString(avcc(0x64, 0, 0x1f), aac([0x12, 0x10]))).toBe("avc1.64001f,mp4a.40.2");
    // 11111 001010 0100 0010: escape, 6-bit extension 10, 44100 Hz, 2 channels
    const ext = aac([0xf9, 0x48, 0x40]);
    expect(ext.objectType).toBe(42);
    expect(codecString(avcc(0x64, 0, 0x1f), ext)).toBe("avc1.64001f,mp4a.40.42");
  });
});

describe("V8: pipeline init info", () => {
  const CODECS = /^avc1\.[0-9a-f]{6},mp4a\.40\.\d+$/;

  it("the first init carries codecs and the SPS size", () => {
    const { rec } = run(a);
    const inits = rec.of("init");
    expect(inits).toHaveLength(1);
    expect(inits[0]!.info.codecs).toMatch(CODECS);
    expect(inits[0]!.info).toMatchObject({ width: 320, height: 240 });
  });

  it("a codec config change passes the info of the new init", () => {
    const rec = recorder();
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: rec.output, now: () => NOW }, rec.ctl);
    feed(sink, a);
    feed(sink, b, Math.max(...a.map((t) => t.ts)) + 100);
    sink.close("unpublished");
    const inits = rec.of("init");
    expect(inits.map((i) => i.version)).toEqual([0, 1]);
    expect(inits[0]!.info).toMatchObject({ width: 320, height: 240 });
    expect(inits[1]!.info).toMatchObject({ width: 640, height: 360 });
    for (const i of inits) expect(i.info.codecs).toMatch(CODECS);
  });
});

describe("V5: live playlist across a codec config change (pipeline -> store -> renderer)", () => {
  const SEG_TAGS = ["#EXT-X-DISCONTINUITY", "#EXT-X-MAP:", "#EXT-X-PROGRAM-DATE-TIME:"];

  it("every live playlist has exactly one PRELOAD-HINT and no segment tags without a following part; the hint is produced", async () => {
    const store = new HlsStore({ hls: HLS, now: () => NOW });
    const out = store.output("c1", "s1");
    const rec = recorder();
    const hinted: { msn: number; index: number }[] = [];
    const produced = new Set<string>();
    let checks = 0;
    let sawHintAtDiscontinuity = false;

    const check = (what: string): void => {
      const st = store.get("c1");
      if (!st || st.ended) return;
      const l = renderPlaylist(st.primary.view()).split("\n").filter((x) => x !== "");
      const hints = l.filter((x) => x.startsWith("#EXT-X-PRELOAD-HINT"));
      expect(hints, `${what}: hints`).toHaveLength(1);
      expect(l.at(-1), what).toBe(hints[0]);
      const body = l.slice(0, -1);
      const hintUri = /URI="part-(\d+)\.(\d+)\.m4s"/.exec(hints[0]!)!;
      const hint = { msn: Number(hintUri[1]), index: Number(hintUri[2]) };
      const seq = Number(/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(l.join("\n"))![1]);
      const complete = body.filter((x) => x.startsWith("seg-")).length;
      const last = body.at(-1)!;
      if (SEG_TAGS.some((t) => last.startsWith(t))) {
        // the open segment has no part yet: only its part 0 (the hint) may follow its tags
        expect(hint, `${what}: hint after segment tags`).toEqual({ msn: seq + complete, index: 0 });
        if (last.startsWith("#EXT-X-PROGRAM-DATE-TIME:") && body.some((x) => x === "#EXT-X-DISCONTINUITY")) sawHintAtDiscontinuity = true;
      } else if (last.startsWith("#EXT-X-PART:")) {
        const m = /URI="part-(\d+)\.(\d+)\.m4s"/.exec(last)!;
        const cur = { msn: Number(m[1]), index: Number(m[2]) };
        expect([{ msn: cur.msn, index: cur.index + 1 }, { msn: cur.msn + 1, index: 0 }], `${what}: hint follows the last part`).toContainEqual(hint);
      } else {
        // last segment complete, next one not started yet (stream is between two segments)
        expect(last, what).toMatch(/^seg-\d+\.m4s$/);
        expect(hint, `${what}: hint after a complete segment`).toEqual({ msn: seq + complete, index: 0 });
      }
      checks++;
    };

    const wrapped: PipelineOutput = {
      init: (v, b, i) => { rec.output.init(v, b, i); out.init(v, b, i); },
      segmentStart: (e) => { rec.output.segmentStart(e); out.segmentStart(e); },
      part: (e) => { rec.output.part(e); out.part(e); produced.add(`${e.msn}.${e.index}`); },
      hint: (e) => { rec.output.hint(e); hinted.push(e); out.hint(e); },
      segmentEnd: (e) => { rec.output.segmentEnd(e); out.segmentEnd(e); },
      end: () => { rec.output.end(); out.end(); },
    };
    const sink = createMediaPipeline({ hls: HLS, logger: rec.logger, output: wrapped, now: () => NOW }, rec.ctl);
    // The store notifies HTTP waiters once per pipeline operation (microtask), so that is the state a client can see:
    // check it there, and also after every input tag.
    let tagNo = 0;
    // (the store swallows listener errors, so failures are collected and asserted below)
    const failures: unknown[] = [];
    store.subscribe(() => {
      try {
        check(`after tag ${tagNo}`);
      } catch (e) {
        failures.push(e);
      }
    });
    const offsetB = Math.max(...a.map((x) => x.ts)) + 100;
    for (const t of a) { tagNo++; feed(sink, [t]); await Promise.resolve(); }
    for (const t of b) { tagNo++; feed(sink, [t], offsetB); await Promise.resolve(); }
    sink.close("unpublished");
    await Promise.resolve();
    expect(failures).toEqual([]);
    expect(rec.of("fail")).toEqual([]);
    expect(checks).toBeGreaterThan(20);

    // the config change closed segment N-1 and hinted part 0 of N, the discontinuity segment
    const discont = rec.of("segmentStart").find((s) => s.discontinuity)!;
    const iDisc = rec.events.findIndex((e) => e.e === "segmentStart" && e.discontinuity);
    const iEnd = rec.events.findIndex((e) => e.e === "segmentEnd" && e.msn === discont.msn - 1);
    expect(rec.events[iEnd + 1]).toMatchObject({ e: "hint", msn: discont.msn, index: 0 });
    expect(iDisc).toBeGreaterThan(iEnd + 1);
    expect(sawHintAtDiscontinuity).toBe(true);
    // every hinted part is eventually produced
    expect(hinted.length).toBeGreaterThan(10);
    for (const h of hinted) expect(produced.has(`${h.msn}.${h.index}`), `hinted ${h.msn}.${h.index} produced`).toBe(true);
    // ended playlist: no hint
    expect(renderPlaylist(store.get("c1")!.primary.view())).not.toContain("PRELOAD-HINT");
  });
});
