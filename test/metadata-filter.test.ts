import { describe, expect, it } from "vitest";
import { fnv1a32, matchesFilter, parseSubscribeBody } from "../src/metadata/index.js";

describe("V3: FNV-1a filter", () => {
  it("fnv1a32 vectors", () => {
    expect(fnv1a32("")).toBe(0x811c9dc5);
    expect(fnv1a32("a")).toBe(0xe40c292c);
    expect(fnv1a32("foobar")).toBe(0xbf9cf968);
  });

  it("hashes the UTF-8 bytes", () => {
    // "é" is C3 A9 in UTF-8: h = ((0x811c9dc5 ^ 0xc3) * p) ^ 0xa9) * p
    let h = 0x811c9dc5;
    for (const b of [0xc3, 0xa9]) h = Math.imul(h ^ b, 16777619) >>> 0;
    expect(fnv1a32("é")).toBe(h);
  });

  it("matches a streamIds set and a shard", () => {
    expect(matchesFilter({ kind: "streamIds", ids: new Set(["a", "b"]) }, "a")).toBe(true);
    expect(matchesFilter({ kind: "streamIds", ids: new Set(["a", "b"]) }, "c")).toBe(false);
    expect(matchesFilter({ kind: "shard", k: 0, n: 1 }, "anything")).toBe(true);
    const n = 7;
    for (const s of ["a", "foobar", "stream-1", "x"]) {
      const k = fnv1a32(s) % n;
      expect(matchesFilter({ kind: "shard", k, n }, s)).toBe(true);
      expect(matchesFilter({ kind: "shard", k: (k + 1) % n, n }, s)).toBe(false);
    }
  });

  it("parseSubscribeBody accepts exactly the documented shapes", () => {
    expect(parseSubscribeBody('{"streamIds":["a","a","b"]}')).toEqual({ kind: "streamIds", ids: new Set(["a", "b"]) });
    expect(parseSubscribeBody('{"shard":{"k":0,"n":1}}')).toEqual({ kind: "shard", k: 0, n: 1 });
    expect(parseSubscribeBody('{"shard":{"k":65535,"n":65536}}')).toEqual({ kind: "shard", k: 65535, n: 65536 });
    for (const bad of ["", "x", "[]", "null", "{}", '{"streamIds":[]}', '{"streamIds":[""]}', '{"streamIds":[1]}', '{"streamIds":"a"}', '{"shard":{"k":0}}', '{"shard":{"k":0,"n":0}}',
      '{"shard":{"k":1,"n":1}}', '{"shard":{"k":-1,"n":2}}', '{"shard":{"k":0.5,"n":2}}', '{"shard":{"k":0,"n":65537}}', '{"shard":{"k":"0","n":2}}',
      '{"shard":{"k":0,"n":2,"x":1}}', '{"streamIds":["a"],"shard":{"k":0,"n":1}}', '{"streamIds":["a"],"x":1}', `{"streamIds":[${Array.from({ length: 1001 }, (_, i) => `"s${i}"`).join(",")}]}`]) {
      expect(parseSubscribeBody(bad), bad.slice(0, 60)).toBeNull();
    }
    expect(parseSubscribeBody(`{"streamIds":[${Array.from({ length: 1000 }, (_, i) => `"s${i}"`).join(",")}]}`)).not.toBeNull();
  });
});
