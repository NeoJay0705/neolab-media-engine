/** FNV-1a, 32 bit, over the UTF-8 bytes of `s`; unsigned (design P3 D2). */
export function fnv1a32(s: string): number {
  let h = 2166136261;
  for (const b of Buffer.from(s, "utf8")) {
    h ^= b;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export type SubscribeFilter = { kind: "streamIds"; ids: ReadonlySet<string> } | { kind: "shard"; k: number; n: number };

/** A stream matches a streamIds filter when it is in the set, a shard filter when fnv1a32(streamId) mod n = k. */
export function matchesFilter(filter: SubscribeFilter, streamId: string): boolean {
  return filter.kind === "streamIds" ? filter.ids.has(streamId) : fnv1a32(streamId) % filter.n === filter.k;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validates a subscribe request body (design P3 §4.1); null when invalid. */
export function parseSubscribeBody(text: string): SubscribeFilter | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1) return null;
  if (keys[0] === "streamIds") {
    const ids = value.streamIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 1000) return null;
    if (!ids.every((x) => typeof x === "string" && x !== "")) return null;
    return { kind: "streamIds", ids: new Set(ids as string[]) };
  }
  if (keys[0] === "shard") {
    const sh = value.shard;
    if (!isObj(sh) || Object.keys(sh).length !== 2) return null;
    const { k, n } = sh;
    if (typeof k !== "number" || typeof n !== "number" || !Number.isInteger(k) || !Number.isInteger(n)) return null;
    if (n < 1 || n > 65536 || k < 0 || k >= n) return null;
    return { kind: "shard", k, n };
  }
  return null;
}
