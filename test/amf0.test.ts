import { describe, expect, it } from "vitest";
import { Amf0Date, Amf0EcmaArray, Amf0Error, AMF0_OBJECT_END, decodeAll, decodeOne, encode } from "../src/rtmp/amf0.js";

describe("amf0", () => {
  it("round-trips all supported types", () => {
    const long = "x".repeat(70000);
    const values = [
      1.5, true, false, "héllo", long, null, undefined,
      { a: 1, b: { c: "d" } },
      new Amf0EcmaArray({ duration: 0, stereo: true }),
      [1, "two", [3]],
      new Amf0Date(1700000000000, 60),
    ];
    const out = decodeAll(encode(...values));
    expect(out).toHaveLength(values.length);
    expect(out[0]).toBe(1.5);
    expect(out[1]).toBe(true);
    expect(out[2]).toBe(false);
    expect(out[3]).toBe("héllo");
    expect(out[4]).toBe(long);
    expect(out[5]).toBeNull();
    expect(out[6]).toBeUndefined();
    expect({ ...(out[7] as object) }).toEqual({ a: 1, b: { c: "d" } });
    expect(out[8]).toBeInstanceOf(Amf0EcmaArray);
    expect({ ...(out[8] as Amf0EcmaArray).entries }).toEqual({ duration: 0, stereo: true });
    expect(out[9]).toEqual([1, "two", [3]]);
    expect(out[10]).toEqual(new Amf0Date(1700000000000, 60));
  });

  it("uses the long string marker above 65535 bytes", () => {
    expect(encode("x".repeat(65535))[0]).toBe(0x02);
    expect(encode("x".repeat(65536))[0]).toBe(0x0c);
  });

  it("handles the object-end marker", () => {
    expect(decodeOne(encode(AMF0_OBJECT_END)).value).toBe(AMF0_OBJECT_END);
    expect(() => decodeAll(encode(AMF0_OBJECT_END))).toThrow(Amf0Error);
  });

  it("rejects an object-end marker used as a value inside containers", () => {
    const key = Buffer.from([0, 1, 0x61]); // "a"
    const end = Buffer.from([0, 0, 9]);
    expect(() => decodeAll(Buffer.concat([Buffer.from([0x03]), key, Buffer.from([0x09]), end]))).toThrow(Amf0Error); // object
    expect(() => decodeAll(Buffer.concat([Buffer.from([0x08, 0, 0, 0, 1]), key, Buffer.from([0x09]), end]))).toThrow(Amf0Error); // ECMA array
    expect(() => decodeAll(Buffer.from([0x0a, 0, 0, 0, 1, 0x09]))).toThrow(Amf0Error); // strict array
  });

  it("rejects truncated, unsupported and unterminated data", () => {
    expect(() => decodeAll(Buffer.from([0x00, 1, 2]))).toThrow(Amf0Error);
    expect(() => decodeAll(Buffer.from([0x11]))).toThrow(Amf0Error); // AMF3 switch
    expect(() => decodeAll(Buffer.from([0x03, 0, 1, 0x61]))).toThrow(Amf0Error);
    expect(() => decodeAll(Buffer.from([0x0a, 0xff, 0xff, 0xff, 0xff]))).toThrow(Amf0Error);
  });

  it("does not let __proto__ keys pollute", () => {
    const b = Buffer.concat([Buffer.from([0x03, 0, 9]), Buffer.from("__proto__"), encode(1), Buffer.from([0, 0, 9])]);
    const o = decodeAll(b)[0] as Record<string, unknown>;
    expect(Object.getPrototypeOf(o)).toBeNull();
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});
