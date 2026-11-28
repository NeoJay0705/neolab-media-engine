import { afterAll, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { startPlayerServer } from "../../examples/player/serve.mjs";
import { playlistPath, startFull, waitAccepted, waitPlaylist, type Full } from "../helpers/e2e.js";
import { killChildren, spawnFfmpeg, STREAM_KEY } from "../helpers/harness.js";

let full: Full | undefined;
let player: { close(): Promise<void> } | undefined;
let browser: Browser | undefined;

afterAll(async () => {
  await browser?.close().catch(() => {});
  await killChildren();
  await player?.close();
  await full?.stop();
});


it("Chrome plays the LL-HLS stream via hls.js with low-latency parts", async () => {
  full = await startFull();
  const f = full;
  const srv = await startPlayerServer({ port: 0, host: "127.0.0.1" });
  player = srv;

  spawnFfmpeg(f.rtmpPort, STREAM_KEY); // -re, testsrc 320x240 30 fps, -g 60, aac
  const [id] = await waitAccepted(f);
  await waitPlaylist(f.base, id!, (t) => t.includes("#EXTINF:") && t.includes("#EXT-X-PRELOAD-HINT"));

  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  const src = `${f.base}${playlistPath(id!)}`;
  await page.goto(`http://127.0.0.1:${srv.port}/?src=${encodeURIComponent(src)}`);

  const time = (): Promise<number> => page.evaluate(() => (document.getElementById("video") as HTMLVideoElement).currentTime);
  // Wait for playback to start, then observe ~10 s.
  await page.waitForFunction(() => (document.getElementById("video") as HTMLVideoElement).currentTime > 0, undefined, { timeout: 30000 });
  const t0 = await time();
  await page.waitForTimeout(10000);
  const t1 = await time();

  const s = await page.evaluate(() => ({
    width: (document.getElementById("video") as HTMLVideoElement).videoWidth,
    fatalErrors: window.__player.fatalErrors,
    partLoads: window.__player.partLoads,
    latency: window.__player.latency,
  }));
  const msg = `observed hls.latency: ${s.latency === null ? "n/a" : s.latency.toFixed(2) + " s"}; currentTime advanced ${(t1 - t0).toFixed(2)} s; partLoads ${s.partLoads}`;
  console.log(msg);

  expect(t1 - t0).toBeGreaterThanOrEqual(7);
  expect(s.width).toBe(320);
  expect(s.fatalErrors).toEqual([]);
  expect(s.partLoads).toBeGreaterThan(0);
});

declare global {
  interface Window {
    __player: { fatalErrors: unknown[]; partLoads: number; latency: number | null };
  }
}
