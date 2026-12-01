import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Browser } from "playwright-core";
import { killChildren } from "../helpers/harness.js";
import { cleanupProcesses, setup, waitEvent, type Env } from "../helpers/process.js";
import { buildVod, launchChrome, playVod, publishFor, readIndexes, startPlayerServer, startStaticServer, unionOf } from "../helpers/recording-vod.js";
import { ent, HLS, LADDER_KEY, TRANSCODE, waitAsync } from "../helpers/transcode-e2e.js";

/**
 * P10 design §5 V7: FFmpeg publish (source + one CPU-transcoded rendition) with `record: true` to a `dir` store; after the connection
 * closed, one VOD playlist per rendition built from the index objects only plays in hls.js to the end.
 */

const PUBLISHED_S = 20;
const PREFIX = "rec/";

let root = "";
let browser: Browser | undefined;
const closeables: Array<() => Promise<void>> = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "v7-rec-"));
});

afterAll(async () => {
  for (const c of closeables.splice(0)) await c().catch(() => {});
  await browser?.close().catch(() => {});
  await cleanupProcesses();
  await killChildren();
  if (root !== "") rmSync(root, { recursive: true, force: true });
  expect(existsSync(root)).toBe(false);
  console.log(`V7 temp dir ${root} deleted: ${!existsSync(root)}`);
}, 60000);

it("V7: recorded source + transcoded rendition: VOD playlists built from the index objects play to the end in hls.js", async () => {
  const env: Env = await setup(
    undefined,
    { hls: HLS, transcode: TRANSCODE, recording: { storage: { type: "dir", path: root, prefix: "rec" }, indexIntervalMs: 1000 } },
    { [LADDER_KEY]: { streamId: "stream-v7", transcode: [ent(360, 700_000)], record: true } },
  );
  const pub = publishFor(env, { size: "1280x720", fps: 30, gop: 30, seconds: PUBLISHED_S });
  const cid = (await waitEvent(env, (e) => e.type === "ready", "ready event", 30000)).connectionId as string;
  expect(await pub.exit).toBe(0);
  expect(pub.stderr()).toBe("");
  await waitEvent(env, (e) => e.type === "closed" && e.connectionId === cid, "closed event", 30000);

  // the final index (complete: true) appears after the uploads settled
  const indexes = await waitAsync(async () => {
    const ix = readIndexes(root, PREFIX, cid);
    return ix.some((i) => i.complete) ? ix : undefined;
  }, 60000, "final index").catch((e: unknown) => {
    console.log(env.node.out().filter((l) => l.level !== "debug").map((l) => JSON.stringify(l).slice(0, 300)).join("\n"));
    throw e;
  });
  const finals = indexes.filter((i) => i.complete);
  expect(finals).toHaveLength(1);
  expect(finals[0]!.seq).toBe(Math.max(...indexes.map((i) => i.seq)));
  expect(indexes.map((i) => i.seq)).toEqual(indexes.map((_, n) => n)); // seq 0..n without a hole
  for (const i of indexes) expect(i).toMatchObject({ version: 1, connectionId: cid, streamId: "stream-v7", nodeId: "node-p2" });

  const u = unionOf(indexes);
  const total = finals[0]!.total!;
  console.log(`V7 index objects: ${indexes.length}; segment entries ${u.segments.length} (raw ${u.rawSegments}), total=${total}; inits ${u.inits.length}`);
  expect(u.segments).toHaveLength(total);
  expect(u.rawSegments).toBe(total);
  const renditions = [...new Set(u.segments.map((s) => s.rendition))].sort();
  expect(renditions).toHaveLength(2);
  expect(new Set(u.inits.map((i) => i.rendition))).toEqual(new Set(renditions));
  for (const s of u.segments) {
    expect(s.status, `${s.rendition}/${s.msn}`).toBe("uploaded");
    expect(s.key).toBeDefined();
    expect(existsSync(join(root, s.key!)), s.key).toBe(true);
  }
  for (const i of u.inits) expect(existsSync(join(root, i.key)), i.key).toBe(true);
  for (const r of renditions) expect(u.segments.filter((s) => s.rendition === r).length).toBeGreaterThanOrEqual(PUBLISHED_S - 3);

  // one VOD playlist per rendition, written next to the objects (not a recorder key)
  const vods = renditions.map((r) => buildVod(u, r));
  for (const v of vods) {
    mkdirSync(join(root, posix.dirname(v.path)), { recursive: true });
    writeFileSync(join(root, v.path), v.text);
  }
  const stat = await startStaticServer(root);
  closeables.push(stat.close);
  const player = await startPlayerServer({ port: 0, host: "127.0.0.1" });
  closeables.push(() => player.close());
  browser = await launchChrome();

  for (const [n, r] of renditions.entries()) {
    const v = vods[n]!;
    const played = await playVod(browser, `http://127.0.0.1:${player.port}`, `${stat.base}/${v.path}`);
    console.log(`V7 rendition ${r}: playlist ${v.path} (${u.segments.filter((s) => s.rendition === r).length} segments, sum EXTINF ${v.sumExtinf.toFixed(3)} s, max EXTINF ${v.maxExtinf.toFixed(3)} s); published ${PUBLISHED_S} s; media duration ${played.duration.toFixed(3)} s; currentTime ${played.currentTime.toFixed(3)}; ended ${played.ended}; fatal ${JSON.stringify(played.fatal)}; errors ${JSON.stringify(played.errors)}`);
    if (n === 0) console.log(`V7 VOD playlist of rendition ${r}:\n${v.text}`);
    expect(played.fatal).toEqual([]);
    expect(played.ended).toBe(true);
    expect(Math.abs(played.duration - PUBLISHED_S)).toBeLessThanOrEqual(Math.ceil(v.maxExtinf * 1000) / 1000);
  }
}, 240000);
