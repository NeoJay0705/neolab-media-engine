import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { attr, fetchOk, ffprobe, playlistPath, startFull, waitAccepted, waitPlaylist, writeBuf, type Full } from "./helpers/e2e.js";
import { get } from "./helpers/hls.js";
import { killChildren, spawnFfmpeg, STREAM_KEY, waitFor } from "./helpers/harness.js";
import { ffmpegDecode } from "./helpers/media.js";

let full: Full | undefined;
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "e2e-"));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  await killChildren();
  await full?.stop();
  full = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const lines = (t: string): string[] => t.split("\n").filter((l) => l !== "");
const extinfs = (t: string): number[] => lines(t).filter((l) => l.startsWith("#EXTINF:")).map((l) => parseFloat(l.slice(8)));

describe("V1 RTMP end to end", () => {
  it("ffmpeg publish -> playlist; init + part and init + segment decode as avc1 / mp4a", async () => {
    full = await startFull();
    const f = full;
    spawnFfmpeg(f.rtmpPort, STREAM_KEY); // 320x240, 30 fps, -g 60, aac
    const [id] = await waitAccepted(f);
    const text = await waitPlaylist(f.base, id!, (t) => t.includes("#EXTINF:") && t.includes("#EXT-X-PRELOAD-HINT"));

    expect(text).toContain("#EXT-X-VERSION:6");
    expect(text).toContain("#EXT-X-TARGETDURATION:12");
    const init = await fetchOk(f.base, `/live/${id}/${attr(text, /#EXT-X-MAP:URI="([^"]+)"/)}`);
    const part = await fetchOk(f.base, `/live/${id}/${attr(text, /#EXT-X-PART:[^\n]*URI="([^"]+)"/)}`);
    const seg = await fetchOk(f.base, `/live/${id}/${attr(text, /\n(seg-\d+\.m4s)\n/)}`);
    expect(init.headers.get("content-type")).toBe("video/mp4");
    expect(init.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

    const d = tmp();
    for (const [name, media] of [["part", part], ["seg", seg]] as const) {
      const file = join(d, `${name}.mp4`);
      writeBuf(file, init.body, media.body);
      const probe = ffprobe(file);
      const v = probe.streams.find((s) => s.codec_type === "video")!;
      const a = probe.streams.find((s) => s.codec_type === "audio")!;
      expect(v.codec_tag_string, name).toBe("avc1");
      expect(v.codec_name).toBe("h264");
      expect(v.width).toBe(320);
      expect(v.height).toBe(240);
      expect(a.codec_tag_string, name).toBe("mp4a");
      expect(a.codec_name).toBe("aac");
      const dec = ffmpegDecode(file);
      expect(dec.stderr, name).toBe("");
      expect(dec.status).toBe(0);
    }

    // blocking reload for the hinted part returns once it exists; the playlist then lists it
    const hint = /#EXT-X-PRELOAD-HINT:TYPE=PART,URI="part-(\d+)\.(\d+)\.m4s"/.exec(text)!;
    const t0 = Date.now();
    const r = await get(f.base, playlistPath(id!, `?_HLS_msn=${hint[1]}&_HLS_part=${hint[2]}`));
    expect(r.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(r.text).toContain(`URI="part-${hint[1]}.${hint[2]}.m4s"`);
    expect(r.headers.get("cache-control")).toBe("public, max-age=1");
    // parts honor PART-TARGET; segments honor TARGETDURATION after rounding
    for (const m of r.text.matchAll(/#EXT-X-PART:DURATION=([0-9.]+)/g)) expect(parseFloat(m[1]!)).toBeLessThanOrEqual(0.5);
    for (const e of extinfs(r.text)) expect(Math.round(e)).toBeLessThanOrEqual(12);
  }, 40000);
});

describe("V4 over RTMP", () => {
  it("-g 250 at 30 fps is accepted: a ~8.33 s segment appears", async () => {
    full = await startFull();
    const f = full;
    spawnFfmpeg(f.rtmpPort, STREAM_KEY, [], { gop: 250 });
    const [id] = await waitAccepted(f);
    const text = await waitPlaylist(f.base, id!, (t) => extinfs(t).length > 0, 30000, "first segment");
    const d = extinfs(text)[0]!;
    expect(d).toBeGreaterThan(8.2);
    expect(d).toBeLessThan(8.5);
    expect(f.closedLogs()).toHaveLength(0);
  }, 50000);

  it("-g 600 closes with protocol_error segment_too_long; the playlist ends with ENDLIST", async () => {
    full = await startFull();
    const f = full;
    spawnFfmpeg(f.rtmpPort, STREAM_KEY, [], { gop: 600 });
    const [id] = await waitAccepted(f);
    const closed = await waitFor(() => f.closedLogs()[0], 30000, "close");
    expect(closed).toMatchObject({ reason: "protocol_error", detail: "segment_too_long", connectionId: id });
    const text = (await get(f.base, playlistPath(id!))).text;
    expect(lines(text).at(-1)).toBe("#EXT-X-ENDLIST");
    expect(text).not.toContain("EXT-X-PRELOAD-HINT");
    for (const e of extinfs(text)) expect(Math.round(e)).toBeLessThanOrEqual(12);
    expect(extinfs(text).length).toBeGreaterThan(0);
  }, 50000);
});

describe("V6 full", () => {
  it("a normal publish does not hit the startup timeout (real ready from the pipeline)", async () => {
    full = await startFull({ rtmp: { startupTimeoutMs: 1500 } });
    const f = full;
    spawnFfmpeg(f.rtmpPort, STREAM_KEY);
    const [id] = await waitAccepted(f);
    await waitPlaylist(f.base, id!, (t) => t.includes("#EXT-X-PART"));
    await new Promise((r) => setTimeout(r, 2500)); // well past startupTimeoutMs
    expect(f.closedLogs()).toHaveLength(0);
    expect((await get(f.base, playlistPath(id!))).status).toBe(200);
  }, 40000);

  it("a video-only publish (-an) closes with timeout / startup and leaves no output", async () => {
    full = await startFull({ rtmp: { startupTimeoutMs: 1500 } });
    const f = full;
    spawnFfmpeg(f.rtmpPort, STREAM_KEY, ["-an"]);
    const [id] = await waitAccepted(f);
    const closed = await waitFor(() => f.closedLogs()[0], 20000, "close");
    expect(closed).toMatchObject({ reason: "timeout", detail: "startup", connectionId: id });
    const r = await get(f.base, playlistPath(id!));
    expect(r.status).toBe(404);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(f.store.size).toBe(0);
  }, 40000);
});

describe("V8 two publishers with the same key", () => {
  it("get distinct connectionIds and isolated outputs; killing one leaves the other producing", async () => {
    full = await startFull({ hls: { retentionMs: 60000 } });
    const f = full;
    const ff1 = spawnFfmpeg(f.rtmpPort, STREAM_KEY, [], { size: "320x240" });
    const [a] = await waitAccepted(f, 1);
    spawnFfmpeg(f.rtmpPort, STREAM_KEY, [], { size: "640x360" });
    const ids = await waitAccepted(f, 2);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]).toBe(a);
    const texts = await Promise.all(ids.map((id) => waitPlaylist(f.base, id, (t) => t.includes("#EXT-X-PART") && t.includes("#EXT-X-MAP"))));
    const d = tmp();
    const widths: number[] = [];
    for (const [i, id] of ids.entries()) {
      const init = await fetchOk(f.base, `/live/${id}/${attr(texts[i]!, /#EXT-X-MAP:URI="([^"]+)"/)}`);
      const file = join(d, `init-${i}.mp4`);
      writeBuf(file, init.body);
      widths.push(ffprobe(file).streams.find((s) => s.codec_type === "video")!.width!);
    }
    expect(widths).toEqual([320, 640]);
    expect(texts[0]).not.toBe(texts[1]);

    // kill the first (no unpublish: disconnected); the second keeps producing
    const lastPart = (t: string): string => /#EXT-X-PRELOAD-HINT:TYPE=PART,URI="([^"]+)"/.exec(t)?.[1] ?? "";
    const before = lastPart((await get(f.base, playlistPath(ids[1]!))).text);
    ff1.proc.kill("SIGKILL");
    const closed = await waitFor(() => f.closedLogs().find((l) => l.connectionId === ids[0]), 20000, "first closed");
    expect(closed).toMatchObject({ reason: "disconnected" });
    const first = await waitPlaylist(f.base, ids[0]!, (t) => t.includes("#EXT-X-ENDLIST"));
    expect(first).not.toContain("EXT-X-PRELOAD-HINT");
    await waitPlaylist(f.base, ids[1]!, (t) => lastPart(t) !== before && lastPart(t) !== "", 10000, "second keeps producing");
    const after = (await get(f.base, playlistPath(ids[1]!))).text;
    expect(after).not.toContain("#EXT-X-ENDLIST");
    expect(f.closedLogs().filter((l) => l.connectionId === ids[1])).toHaveLength(0);
  }, 60000);
});

describe("V10 over RTMP", () => {
  it("unsupported video codec (-c:v flv) -> protocol_error unsupported_video_codec", async () => {
    full = await startFull();
    const f = full;
    spawnFfmpeg(f.rtmpPort, STREAM_KEY, [], { videoCodec: ["-c:v", "flv"] });
    const closed = await waitFor(() => f.closedLogs()[0], 20000, "close");
    expect(closed).toMatchObject({ reason: "protocol_error", detail: "unsupported_video_codec" });
  }, 40000);

  it("unsupported audio codec (-c:a libmp3lame) -> protocol_error unsupported_audio_codec", async () => {
    full = await startFull();
    const f = full;
    spawnFfmpeg(f.rtmpPort, STREAM_KEY, [], { audioCodec: ["-c:a", "libmp3lame"] });
    const closed = await waitFor(() => f.closedLogs()[0], 20000, "close");
    expect(closed).toMatchObject({ reason: "protocol_error", detail: "unsupported_audio_codec" });
  }, 40000);
});
