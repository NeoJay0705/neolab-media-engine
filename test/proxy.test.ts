import { describe, expect, it } from "vitest";
import { ProtocolError } from "../src/rtmp/errors.js";
import { ProxyParser, type ProxyResult } from "../src/rtmp/proxy.js";
import { v1, v2Inet, v2Inet6, v2Local, v2Raw, v2Unspec } from "./helpers/proxy.js";

const REST = Buffer.from("RTMP-after-header");

function parse(...chunks: Buffer[]): ProxyResult {
  const p = new ProxyParser();
  let r: ProxyResult = { done: false };
  for (const c of chunks) r = p.push(c);
  return r;
}

function done(r: ProxyResult): { address: string | null; rest: string } {
  if (!r.done) throw new Error("not done");
  return { address: r.address, rest: r.rest.toString() };
}

const bad = (...chunks: Buffer[]): void => expect(() => parse(...chunks)).toThrow(ProtocolError);

describe("V7 PROXY parser: v1", () => {
  it("TCP4 returns the source address; bytes after the line are rest", () => {
    expect(done(parse(Buffer.concat([v1("PROXY TCP4 203.0.113.7 10.0.0.1 56324 1935"), REST])))).toEqual({ address: "203.0.113.7", rest: "RTMP-after-header" });
  });

  it("TCP6 returns the source address in Node's form", () => {
    expect(done(parse(v1("PROXY TCP6 2001:0DB8:0:0:0:0:0:1 ::1 5 6")))).toEqual({ address: "2001:db8::1", rest: "" });
    expect(done(parse(v1("PROXY TCP6 ::ffff:1.2.3.4 ::1 5 6"))).address).toBe("::ffff:1.2.3.4");
  });

  it("UNKNOWN (bare, with text) -> null", () => {
    expect(done(parse(Buffer.concat([v1("PROXY UNKNOWN"), REST])))).toEqual({ address: null, rest: "RTMP-after-header" });
    expect(done(parse(v1("PROXY UNKNOWN 1.2.3.4 5.6.7.8 1 2 anything")))).toEqual({ address: null, rest: "" });
  });

  it("split across chunks, byte by byte", () => {
    const all = Buffer.concat([v1("PROXY TCP4 1.2.3.4 5.6.7.8 1 2"), REST]);
    const p = new ProxyParser();
    let r: ProxyResult = { done: false };
    for (let i = 0; i < all.length && !r.done; i++) r = p.push(all.subarray(i, i + 1));
    expect(r.done).toBe(true);
    expect(r.done && r.address).toBe("1.2.3.4");
    expect(r.done && r.rest.length).toBe(0); // done is reached at the LF: nothing was fed beyond it
  });

  it("a line of exactly 107 bytes including CRLF is accepted, 108 is not", () => {
    const base = "PROXY UNKNOWN ";
    const line107 = base + "x".repeat(107 - 2 - base.length);
    expect(done(parse(v1(line107))).address).toBeNull();
    bad(v1(line107 + "x"));
    // no LF within 107 bytes
    bad(Buffer.from(base + "x".repeat(200), "latin1"));
  });

  it("invalid: bare LF, wrong family, bad address, bad port, wrong field count, garbage signature", () => {
    bad(Buffer.from("PROXY TCP4 1.2.3.4 5.6.7.8 1 2\n"));
    bad(v1("PROXY UDP4 1.2.3.4 5.6.7.8 1 2"));
    bad(v1("PROXY TCP4 1.2.3 5.6.7.8 1 2"));
    bad(v1("PROXY TCP4 ::1 5.6.7.8 1 2"));
    bad(v1("PROXY TCP6 1.2.3.4 ::1 1 2"));
    bad(v1("PROXY TCP4 1.2.3.4 5.6.7.8 65536 2"));
    bad(v1("PROXY TCP4 1.2.3.4 5.6.7.8 x 2"));
    bad(v1("PROXY TCP4 1.2.3.4 5.6.7.8 1"));
    bad(v1("PROXY TCP4 1.2.3.4 5.6.7.8 1 2 3"));
    bad(Buffer.from("GET / HTTP/1.1\r\n"));
    bad(Buffer.from("PROXX "));
    bad(Buffer.from([0x03])); // an RTMP C0
  });
});

describe("V7 PROXY parser: v2", () => {
  it("INET with a TLV -> source address; rest after the TLV", () => {
    expect(done(parse(Buffer.concat([v2Inet("198.51.100.9"), REST])))).toEqual({ address: "198.51.100.9", rest: "RTMP-after-header" });
  });

  it("INET6 with a TLV -> Node's textual form", () => {
    expect(done(parse(Buffer.concat([v2Inet6([0x2001, 0xdb8, 0, 0, 0, 0, 0, 0x42]), REST])))).toEqual({ address: "2001:db8::42", rest: "RTMP-after-header" });
    expect(done(parse(v2Inet6([0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304]))).address).toBe("::ffff:1.2.3.4");
  });

  it("LOCAL (with TLV) and UNSPEC (with TLV) -> null", () => {
    expect(done(parse(Buffer.concat([v2Local(), REST])))).toEqual({ address: null, rest: "RTMP-after-header" });
    expect(done(parse(Buffer.concat([v2Unspec(), REST])))).toEqual({ address: null, rest: "RTMP-after-header" });
    expect(done(parse(v2Local(false))).address).toBeNull();
  });

  it("UNIX family (216 bytes) -> null", () => {
    expect(done(parse(Buffer.concat([v2Raw(0x21, 0x31, Buffer.alloc(216)), REST])))).toEqual({ address: null, rest: "RTMP-after-header" });
  });

  it("split across chunks at every position", () => {
    const all = Buffer.concat([v2Inet("198.51.100.9"), REST]);
    for (let cut = 1; cut < all.length; cut++) {
      const r = parse(all.subarray(0, cut), all.subarray(cut));
      expect(done(r)).toEqual({ address: "198.51.100.9", rest: "RTMP-after-header" });
    }
  });

  it("incomplete input is not done", () => {
    const h = v2Inet("198.51.100.9");
    expect(parse(h.subarray(0, 10)).done).toBe(false);
    expect(parse(h.subarray(0, 20)).done).toBe(false);
    expect(parse(h.subarray(0, h.length - 1)).done).toBe(false);
  });

  it("invalid: version, command, family, protocol, too-short blocks, oversized length", () => {
    bad(v2Raw(0x11, 0x11, Buffer.alloc(12))); // version 1
    bad(v2Raw(0x22, 0x11, Buffer.alloc(12))); // command 2
    bad(v2Raw(0x21, 0x41, Buffer.alloc(12))); // family 4
    bad(v2Raw(0x21, 0x13, Buffer.alloc(12))); // protocol 3
    bad(v2Raw(0x21, 0x11, Buffer.alloc(11))); // INET < 12
    bad(v2Raw(0x21, 0x21, Buffer.alloc(35))); // INET6 < 36
    bad(v2Raw(0x21, 0x31, Buffer.alloc(215))); // UNIX < 216
    bad(v2Raw(0x21, 0x11, Buffer.alloc(0), 4097)); // length > 4096, rejected before the body arrives
  });

  it("a length of 4096 is accepted once the body is complete", () => {
    const body = Buffer.concat([Buffer.alloc(12), Buffer.alloc(4096 - 12)]);
    expect(parse(v2Raw(0x21, 0x11, body)).done).toBe(true);
    expect(parse(v2Raw(0x21, 0x11, body.subarray(0, 4000), 4096)).done).toBe(false);
  });

  it("a truncated signature that diverges is invalid", () => {
    bad(Buffer.from([0x0d, 0x0a, 0x0d, 0x0b]));
  });
});
