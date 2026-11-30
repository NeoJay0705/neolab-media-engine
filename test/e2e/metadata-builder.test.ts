import { rmSync } from "node:fs";
import { afterAll, afterEach, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { startPlayerServer } from "../../examples/player/serve.mjs";
import { startPlaylistBuilder } from "../../examples/playlist-builder/server.mjs";
import { killChildren, STREAM_KEY } from "../helpers/harness.js";
import { playLevel, report, startHls } from "../helpers/hls-page.js";
import { cleanupProcesses, closers, dir, METADATA_SECRET, publish, setup, waitEvent } from "../helpers/process.js";
import { ent, HLS as TC_HLS, publish as publishLadder } from "../helpers/transcode-e2e.js";

/**
 * Design P3 §8 V1 (metadata protocol v2, P9 V7): FFmpeg -> engine process -> metadata stream -> playlist builders -> hls.js;
 * final playlists equal the engine's. hls.js plays builder A's multivariant playlist (master.m3u8) and follows it to the
 * builder's media playlist. The first case is a single rendition (no transcoding); the second runs the engine with the real
 * transcoder (`encoder: cpu`) and a 480 + 360 ladder: a three-rendition master, `llhls.m3u8` and `r1/`, `r2/` playlists equal to
 * the engine's, and hls.js switching levels. Gaps and a removal are covered with byte equality in-process (test/metadata-v2.test.ts).
 */

let browser: Browser | undefined;

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(async () => {
  await browser?.close().catch(() => {});
  browser = undefined;
  await cleanupProcesses();
  await killChildren();
});

const text = async (url: string): Promise<{ status: number; text: string }> => {
  const r = await fetch(url);
  return { status: r.status, text: await r.text() };
};

async function waitText(url: string, pred: (t: string) => boolean, label: string, ms = 20000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    const r = await text(url).catch(() => ({ status: 0, text: "" }));
    if (r.status === 200 && pred(r.text)) return r.text;
    if (Date.now() > end) throw new Error(`timeout waiting for ${label}; last: ${r.status}\n${r.text}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

/** Every `uri` and `base` string anywhere in a message. */
function uriFields(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) uriFields(x, out);
  else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if ((k === "uri" || k === "base") && typeof x === "string") out.push(x);
      else uriFields(x, out);
    }
  }
  return out;
}

it("V1: hls.js plays builder A's playlist; both builders' final playlists equal the engine's (prefix removed); metadata URIs are relative", async () => {
  const env = await setup();
  const node = env.node;
  const received: Array<Record<string, unknown>> = [];
  const builderConfig = (filter: { streamIds: string[] } | { shard: { k: number; n: number } }) => ({
    listen: { host: "127.0.0.1", port: 0 },
    metadataUrl: `http://127.0.0.1:${node.control}/v1/metadata/subscribe`,
    metadataSecret: METADATA_SECRET,
    mediaUrl: node.mediaBase,
    filter,
    log: () => {},
    onBatch: (b: Array<Record<string, unknown>>) => void received.push(...b),
  });

  // Builder A subscribes before the publish.
  const a = await startPlaylistBuilder(builderConfig({ streamIds: ["stream-p2"] }));
  closers.push(() => a.close());

  const { ff, connectionId: cid } = await publish(env);
  const listed = await node.api("GET", "/v1/connections");
  expect(listed.status).toBe(200);
  const conns = (listed.json as { connections: Array<{ connectionId: string; streamId: string }> }).connections;
  expect(conns.map((c) => c.connectionId)).toEqual([cid]);

  // Builder B subscribes after ready: its snapshot is not empty.
  const b = await startPlaylistBuilder(builderConfig({ shard: { k: 0, n: 1 } }));
  closers.push(() => b.close());

  const urlA = `http://127.0.0.1:${a.port}/live/${cid}/llhls.m3u8`;
  const urlB = `http://127.0.0.1:${b.port}/live/${cid}/llhls.m3u8`;
  const urlEngine = `${node.mediaBase}/live/${cid}/llhls.m3u8`;
  const masterA = `http://127.0.0.1:${a.port}/live/${cid}/master.m3u8`;
  const masterB = `http://127.0.0.1:${b.port}/live/${cid}/master.m3u8`;
  const masterEngine = `${node.mediaBase}/live/${cid}/master.m3u8`;
  await waitText(urlA, (t) => t.includes("#EXTINF:") && t.includes("#EXT-X-PRELOAD-HINT"), "builder A live playlist");
  await waitText(urlB, (t) => t.includes("#EXT-X-PART:"), "builder B live playlist");
  // the multivariant playlist: the builders' equal the engine's byte for byte (relative URIs, one variant)
  const engineMaster = await waitText(masterEngine, (t) => t.includes("#EXT-X-STREAM-INF"), "engine master playlist");
  expect(engineMaster).toMatch(/^#EXTM3U\n#EXT-X-VERSION:\d+\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=\d+,CODECS="[^"]+",RESOLUTION=320x\d+(,FRAME-RATE=[\d.]+)?\nllhls\.m3u8\n$/);
  expect(await waitText(masterA, (t) => t.includes("#EXT-X-STREAM-INF"), "builder A master playlist")).toBe(await waitText(masterEngine, () => true, "engine master"));
  expect((await text(masterB)).text).toBe((await text(masterEngine)).text);
  const liveA = (await text(urlA)).text;
  console.log(`builder A live playlist excerpt:\n${liveA.split("\n").slice(0, 10).join("\n")}`);
  expect(liveA).toContain(`URI="${node.mediaBase}/live/${cid}/`);

  // hls.js (Chrome) plays builder A's multivariant playlist (-> its media playlist).
  const player = await startPlayerServer({ port: 0, host: "127.0.0.1" });
  closers.push(() => player.close());
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${player.port}/?src=${encodeURIComponent(masterA)}`);
  const time = (): Promise<number> => page.evaluate(() => (document.getElementById("video") as HTMLVideoElement).currentTime);
  await page.waitForFunction(() => (document.getElementById("video") as HTMLVideoElement).currentTime > 0, undefined, { timeout: 30000 });
  const t0 = await time();
  await page.waitForTimeout(10000);
  const t1 = await time();
  const s = await page.evaluate(() => ({
    width: (document.getElementById("video") as HTMLVideoElement).videoWidth,
    fatalErrors: window.__player.fatalErrors,
    partLoads: window.__player.partLoads,
  }));
  console.log(`hls.js currentTime t0=${t0.toFixed(2)} t1=${t1.toFixed(2)} (advanced ${(t1 - t0).toFixed(2)} s); partLoads ${s.partLoads}`);
  expect(t1 - t0).toBeGreaterThanOrEqual(7);
  expect(s.width).toBe(320);
  expect(s.fatalErrors).toEqual([]);
  expect(s.partLoads).toBeGreaterThan(0);
  await browser.close();
  browser = undefined;

  // Stop FFmpeg normally; everything ends with ENDLIST.
  ff.proc.kill("SIGINT");
  await ff.exit;
  const engineFinal = await waitText(urlEngine, (t) => t.includes("#EXT-X-ENDLIST"), "engine ENDLIST");
  // an ended connection keeps its variant (BANDWIDTH follows the segments completed since, so compare final to final)
  const engineMasterFinal = (await text(masterEngine)).text;
  expect(engineMasterFinal).toMatch(/#EXT-X-STREAM-INF/);
  expect((await text(masterA)).text).toBe(engineMasterFinal);
  expect((await text(masterB)).text).toBe(engineMasterFinal);
  const finalA = await waitText(urlA, (t) => t.includes("#EXT-X-ENDLIST"), "builder A ENDLIST");
  const finalB = await waitText(urlB, (t) => t.includes("#EXT-X-ENDLIST"), "builder B ENDLIST");

  // Metadata URIs are relative (R5.4): no scheme, no host, not rooted.
  const uris = received.flatMap((m) => uriFields(m));
  console.log(`checked ${received.length} metadata messages, ${uris.length} uri/base fields`);
  expect(received.some((m) => m.type === "stream")).toBe(true);
  expect(uris.length).toBeGreaterThan(0);
  for (const u of uris) {
    expect(u, u).not.toContain("://");
    expect(u.startsWith("/"), u).toBe(false);
  }

  // Final playlists minus the prefix are byte-identical to the engine's.
  const prefix = `${node.mediaBase}/live/${cid}/`;
  expect(finalA).toContain(prefix);
  for (const [name, final] of [["A", finalA], ["B", finalB]] as const) {
    const stripped = final.split(prefix).join("");
    console.log(`builder ${name} final playlist: ${Buffer.byteLength(final)} bytes (${Buffer.byteLength(stripped)} after prefix removal); engine ${Buffer.byteLength(engineFinal)} bytes; identical: ${stripped === engineFinal}`);
    expect(stripped, `builder ${name}`).toBe(engineFinal);
  }
});

declare global {
  interface Window {
    __player: { fatalErrors: unknown[]; partLoads: number; latency: number | null };
  }
}

it("V7: transcoded renditions (720p source, 480 + 360 ladder, 2 encoders): hls.js plays the builder's master.m3u8 and switches levels; the builders' llhls.m3u8, r1 and r2 equal the engine's", async () => {
  const env = await setup(undefined, { hls: TC_HLS, transcode: { encoder: "cpu", maxEncoders: 2 } }, { [STREAM_KEY]: { streamId: "stream-p2", transcode: [ent(480, 1_200_000), ent(360, 700_000)] } });
  const node = env.node;
  const received: Array<Record<string, unknown>> = [];
  const builderConfig = (filter: { streamIds: string[] } | { shard: { k: number; n: number } }) => ({
    listen: { host: "127.0.0.1", port: 0 },
    metadataUrl: `http://127.0.0.1:${node.control}/v1/metadata/subscribe`,
    metadataSecret: METADATA_SECRET,
    mediaUrl: node.mediaBase,
    filter,
    log: () => {},
    onBatch: (b: Array<Record<string, unknown>>) => void received.push(...b),
  });
  const a = await startPlaylistBuilder(builderConfig({ streamIds: ["stream-p2"] }));
  closers.push(() => a.close());
  const b = await startPlaylistBuilder(builderConfig({ shard: { k: 0, n: 1 } }));
  closers.push(() => b.close());

  const pub = publishLadder(env, { size: "1280x720", fps: 30, gop: 30, key: STREAM_KEY });
  const cid = (await waitEvent(env, (e) => e.type === "ready", "ready event", 30000)).connectionId as string;
  const paths = ["llhls.m3u8", "r1/llhls.m3u8", "r2/llhls.m3u8"];
  const urlOf = (base: string, path: string): string => `${base}/live/${cid}/${path}`;
  const engineBase = node.mediaBase;
  const aBase = `http://127.0.0.1:${a.port}`;
  const bBase = `http://127.0.0.1:${b.port}`;
  const streamInf = (t: string): number => (t.match(/#EXT-X-STREAM-INF/g) ?? []).length;
  for (const base of [aBase, bBase]) {
    await waitText(urlOf(base, "master.m3u8"), (t) => streamInf(t) === 3, `three variants in the master playlist of ${base}`, 45000);
    for (const path of paths) await waitText(urlOf(base, path), (t) => t.includes("#EXTINF:") && t.includes("#EXT-X-PART:"), `${path} of ${base}`, 45000);
  }
  const masterEngine = await waitText(urlOf(engineBase, "master.m3u8"), (t) => streamInf(t) === 3, "engine master playlist");
  expect(masterEngine).toMatch(/^#EXTM3U\n#EXT-X-VERSION:\d+\n#EXT-X-INDEPENDENT-SEGMENTS\n(#EXT-X-STREAM-INF:BANDWIDTH=\d+,CODECS="[^"]+",RESOLUTION=\d+x\d+(,FRAME-RATE=[\d.]+)?\n(r\d\/)?llhls\.m3u8\n){3}$/);
  const resolutions = [...masterEngine.matchAll(/RESOLUTION=(\d+x\d+)/g)].map((m) => m[1]);
  expect(resolutions.sort()).toEqual(["1280x720", "640x360", "854x480"].sort());

  // hls.js plays builder A's multivariant playlist and switches levels (forced), every level plays
  const player = await startPlayerServer({ port: 0, host: "127.0.0.1" });
  closers.push(() => player.close());
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${player.port}/`);
  await startHls(page, urlOf(aBase, "master.m3u8"));
  const levels = (await report(page)).levels;
  expect(levels).toHaveLength(3);
  const order = [0, 2, 1, 0];
  for (const i of order) await playLevel(page, i);
  const played = await report(page);
  console.log(`V7 hls.js levels ${JSON.stringify(played.levels.map((l) => `${l.index}:${l.height}p`))}; FRAG_CHANGED per level ${JSON.stringify(played.played)}; fatal ${JSON.stringify(played.fatal)}`);
  expect(played.fatal).toEqual([]);
  for (const i of [0, 1, 2]) expect(played.played[String(i)]).toBeGreaterThan(0);
  await browser.close();
  browser = undefined;

  // Stop FFmpeg normally: every rendition ends.
  pub.proc.kill("SIGINT");
  await new Promise((res) => pub.proc.once("exit", res));
  const engineFinal: Record<string, string> = {};
  for (const path of paths) engineFinal[path] = await waitText(urlOf(engineBase, path), (t) => t.includes("#EXT-X-ENDLIST"), `engine ${path} ENDLIST`, 30000);
  const engineMasterFinal = (await text(urlOf(engineBase, "master.m3u8"))).text;
  expect(streamInf(engineMasterFinal)).toBe(3);

  // Final playlists minus the per-rendition prefix are byte-identical to the engine's; so are the master playlists.
  for (const [name, base] of [["A", aBase], ["B", bBase]] as const) {
    expect((await text(urlOf(base, "master.m3u8"))).text, `builder ${name} master`).toBe(engineMasterFinal);
    for (const path of paths) {
      const final = await waitText(urlOf(base, path), (t) => t.includes("#EXT-X-ENDLIST"), `builder ${name} ${path} ENDLIST`, 30000);
      const dirPrefix = `${node.mediaBase}/live/${cid}/${path.includes("/") ? path.slice(0, path.indexOf("/") + 1) : ""}`;
      expect(final, `builder ${name} ${path}`).toContain(dirPrefix);
      const stripped = final.split(dirPrefix).join("");
      console.log(`V7 builder ${name} ${path}: ${Buffer.byteLength(final)} bytes (${Buffer.byteLength(stripped)} after prefix removal); engine ${Buffer.byteLength(engineFinal[path]!)} bytes; identical: ${stripped === engineFinal[path]}`);
      expect(stripped, `builder ${name} ${path}`).toBe(engineFinal[path]);
    }
  }
  const uris = received.flatMap((m) => uriFields(m));
  expect(uris.length).toBeGreaterThan(0);
  for (const u of uris) {
    expect(u, u).not.toContain("://");
    expect(u.startsWith("/"), u).toBe(false);
  }
}, 180000);
