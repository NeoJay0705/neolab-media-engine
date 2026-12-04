import type { FlvTag as AggTag, RawRtmpClient } from "./rtmp-client.js";
import type { FlvTag } from "./media.js";

/** Replay helpers for the P6 ingest-compat acceptance test: timestamp rewriting, configuration replacement, aggregate wrapping. */

/** AudioSpecificConfig, hierarchical HE-AAC (object type 5): core AAC-LC 24 kHz stereo, extension rate 48 kHz. No SBR payload follows in the access units. */
export function heAacAsc(): Buffer {
  // objectType 5 (5 bits) | core rate index 6 = 24000 (4) | channels 2 (4) | extension rate index 3 = 48000 (4) | core objectType 2 (5) | GASpecificConfig: frameLengthFlag, dependsOnCoreCoder, extensionFlag (3)
  const bits = "00101" + "0110" + "0010" + "0011" + "00010" + "000";
  const out = Buffer.alloc(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i++) if (bits[i] === "1") out[i >> 3]! |= 0x80 >> (i & 7);
  return out;
}

export const isVideoConfig = (t: FlvTag): boolean => t.type === 9 && (t.body[0]! & 0x0f) === 7 && t.body[1] === 0;
export const isAudioConfig = (t: FlvTag): boolean => t.type === 8 && t.body[0]! >> 4 === 10 && t.body[1] === 0;

export interface ReplayItem {
  /** Milliseconds after the replay start at which the item is due (the source timeline). */
  at: number;
  /** `agg`: the batch the item is sent in (one aggregate message); undefined: a plain message. */
  agg?: string;
  type: 8 | 9;
  ts: number;
  body: Buffer;
}

export interface CompatPlanOptions {
  /** Source time (ms) at which video timestamps step back by `backStepMs` (stays in effect). */
  backStepAtMs: number;
  backStepMs: number;
  /** Source time at which the configuration tags are re-sent with timestamp 0. */
  resendConfigAtMs: number;
  /** Source time of the +`jumpMs` jump on both tracks. */
  jumpAtMs: number;
  jumpMs: number;
  /** Source time at which both tracks restart at timestamp 0. */
  restartAtMs: number;
  /** Aggregate-wrapped source time range [from, to). */
  aggFromMs: number;
  aggToMs: number;
  aggBatchMs: number;
}

const WRAP = 2 ** 32;

/**
 * Turns the tags of an FFmpeg FLV into replay items: the audio configuration is replaced by the type-5 HE-AAC one;
 * timestamps start 5 s before 2^32; then a small backward video step, the configuration tags re-sent with timestamp 0,
 * a jump forward on both tracks and a restart at 0 on both tracks.
 */
export function buildCompatPlan(tags: FlvTag[], o: CompatPlanOptions): ReplayItem[] {
  const items: ReplayItem[] = [];
  const asc = heAacAsc();
  const audioConfig = Buffer.concat([Buffer.from([tags.find(isAudioConfig)!.body[0]!, 0]), asc]);
  const videoConfig = tags.find(isVideoConfig)!.body;
  let resent = false;
  for (const t of tags) {
    if (t.type !== 8 && t.type !== 9) continue; // script data is not replayed
    if (isVideoConfig(t) || isAudioConfig(t)) {
      if (t.ts === 0 && !resent) items.push({ at: 0, type: t.type, ts: (WRAP - 5000) >>> 0, body: t.type === 8 ? audioConfig : t.body });
      continue;
    }
    if (!resent && t.ts >= o.resendConfigAtMs) {
      resent = true;
      items.push({ at: t.ts, type: 9, ts: 0, body: videoConfig });
      items.push({ at: t.ts, type: 8, ts: 0, body: audioConfig });
    }
    const s = t.ts;
    let ts: number;
    if (s >= o.restartAtMs) ts = s - o.restartAtMs;
    else {
      ts = WRAP - 5000 + s + (s >= o.jumpAtMs ? o.jumpMs : 0);
      if (t.type === 9 && s >= o.backStepAtMs) ts -= o.backStepMs;
    }
    const period = s >= o.restartAtMs ? 2 : s >= o.jumpAtMs ? 1 : 0;
    const agg = s >= o.aggFromMs && s < o.aggToMs ? `${period}:${Math.floor((s + o.aggBatchMs / 2) / o.aggBatchMs)}` : undefined;
    items.push({ at: s, type: t.type as 8 | 9, ts: ts >>> 0, body: t.body, ...(agg === undefined ? {} : { agg }) });
  }
  return items;
}

/**
 * Sends the items in (near) real time on message stream `streamId`; a batch of aggregated items goes out in one type-22 message when its last item is due.
 * `speed` "max" sends without waiting between messages (yielding to the event loop now and then); the default 1 is real time.
 */
export async function replay(client: RawRtmpClient, items: ReplayItem[], streamId: number, stop: () => boolean = () => false, speed: 1 | "max" = 1): Promise<{ plain: number; aggregates: number }> {
  const t0 = performance.now();
  let plain = 0;
  let aggregates = 0;
  for (let i = 0; i < items.length; ) {
    const first = items[i]!;
    let j = i + 1;
    if (first.agg !== undefined) while (j < items.length && items[j]!.agg === first.agg) j++;
    const last = items[j - 1]!;
    if (speed === "max") {
      if ((plain + aggregates) % 64 === 63) await new Promise((r) => setImmediate(r));
    } else {
      const wait = t0 + last.at - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    if (stop() || client.closed) throw new Error("connection closed during replay");
    if (first.agg === undefined) {
      client.sendMessage(first.type === 9 ? 7 : 6, first.type, streamId, first.ts, first.body);
      plain++;
    } else {
      const tags: AggTag[] = items.slice(i, j).map((x) => ({ type: x.type, ts: x.ts, payload: x.body }));
      client.sendAggregate(streamId, tags[0]!.ts, tags);
      aggregates++;
    }
    i = j;
  }
  return { plain, aggregates };
}
