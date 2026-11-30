import type { Page } from "playwright-core";

/** hls.js in a page served by the example player (`hlsPage` of the test): `window.__t` and the video element `#v10`. */

export interface PlayReport {
  levels: { index: number; codecs: string; height: number }[];
  /** FRAG_CHANGED counts per level index. */
  played: Record<string, number>;
  fatal: unknown[];
}

/** Loads the master playlist into hls.js (muted, autoplay). */
export async function startHls(page: Page, url: string): Promise<void> {
  await page.evaluate(async (u) => {
    const w = window as any;
    const video = document.createElement("video");
    video.id = "v10";
    video.muted = true;
    video.playsInline = true;
    document.body.appendChild(video);
    const hls = new w.Hls({ lowLatencyMode: true, capLevelToPlayerSize: false });
    const t = (w.__t = { hls, played: {} as Record<string, number>, fatal: [] as unknown[], errors: [] as string[], parsed: false });
    hls.on(w.Hls.Events.FRAG_CHANGED, (_e: unknown, d: any) => (t.played[d.frag.level] = (t.played[d.frag.level] ?? 0) + 1));
    hls.on(w.Hls.Events.ERROR, (_e: unknown, d: any) => {
      t.errors.push(`${d.type}/${d.details}${d.fatal ? " (fatal)" : ""} ${d.error?.message ?? d.err?.message ?? ""} ${d.frag ? `frag sn ${d.frag.sn} part ${d.part?.index ?? "-"}` : ""} ${d.reason ?? ""}`);
      if (d.fatal) t.fatal.push({ type: d.type, details: d.details });
    });
    hls.on(w.Hls.Events.MANIFEST_PARSED, () => {
      t.parsed = true;
      video.play().catch(() => {});
    });
    hls.loadSource(u);
    hls.attachMedia(video);
  }, url);
  await page.waitForFunction(() => (window as any).__t.parsed === true, undefined, { timeout: 30000 });
}

export const report = (page: Page): Promise<PlayReport> =>
  page.evaluate(() => {
    const t = (window as any).__t;
    return { levels: t.hls.levels.map((l: any, i: number) => ({ index: i, codecs: l.codecSet ?? l.attrs.CODECS, height: l.height })), played: { ...t.played }, fatal: t.fatal };
  });

/** Forces level `i` and waits until a fragment of that level was played and the video time advanced by `advance` s. */
export async function playLevel(page: Page, i: number, advance = 1.5, force = true): Promise<void> {
  await page.evaluate(([lvl, f]) => {
    const t = (window as any).__t;
    t.before = t.played[lvl] ?? 0;
    t.t0 = (document.getElementById("v10") as HTMLVideoElement).currentTime;
    if (f) t.hls.currentLevel = lvl;
  }, [i, force] as [number, boolean]);
  await page.waitForFunction(
    ([lvl, adv]) => {
      const t = (window as any).__t;
      return (t.played[lvl] ?? 0) > t.before && (document.getElementById("v10") as HTMLVideoElement).currentTime - t.t0 >= (adv as number) && (t.hls.currentLevel === lvl || t.hls.levels.length === 1);
    },
    [i, advance],
    { timeout: 25000 },
  ).catch(async (e: unknown) => {
    const d = await page.evaluate(() => {
      const t = (window as any).__t;
      const v = document.getElementById("v10") as HTMLVideoElement;
      return { played: t.played, before: t.before, t0: t.t0, cur: v.currentTime, level: t.hls.currentLevel, loadLevel: t.hls.loadLevel, fatal: t.fatal, errors: t.errors.slice(0, 4), levels: t.hls.levels.map((l: any) => `${l.codecSet}|${l.attrs.CODECS}|${l.bitrate}`), ready: v.readyState, err: v.error?.message, buffered: v.buffered.length > 0 ? [v.buffered.start(0), v.buffered.end(0)] : [] };
    });
    throw new Error(`level ${i} did not play: ${JSON.stringify(d)}; ${String(e).slice(0, 80)}`);
  });
}

