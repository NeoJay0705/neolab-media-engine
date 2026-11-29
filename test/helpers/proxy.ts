/** PROXY protocol header builders for tests. */

export const v1 = (line: string): Buffer => Buffer.from(`${line}\r\n`, "latin1");

const SIG = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);

/** A v2 header: `verCmd` byte 13, `famProto` byte 14, then the length and `body`. */
export function v2Raw(verCmd: number, famProto: number, body: Buffer, len = body.length): Buffer {
  const h = Buffer.alloc(16);
  SIG.copy(h);
  h[12] = verCmd;
  h[13] = famProto;
  h.writeUInt16BE(len, 14);
  return Buffer.concat([h, body]);
}

const tlv = (): Buffer => Buffer.from([0x04, 0x00, 0x03, 0xaa, 0xbb, 0xcc]); // an unknown TLV of 3 bytes

/** PROXY command, TCP over IPv4, plus one TLV. */
export function v2Inet(src: string, dst = "10.0.0.1", srcPort = 4000, dstPort = 1935, withTlv = true): Buffer {
  const b = Buffer.alloc(12);
  Buffer.from(src.split(".").map(Number)).copy(b, 0);
  Buffer.from(dst.split(".").map(Number)).copy(b, 4);
  b.writeUInt16BE(srcPort, 8);
  b.writeUInt16BE(dstPort, 10);
  return v2Raw(0x21, 0x11, withTlv ? Buffer.concat([b, tlv()]) : b);
}

/** PROXY command, TCP over IPv6 (addresses given as 8 groups), plus one TLV. */
export function v2Inet6(src: number[], dst = [0, 0, 0, 0, 0, 0, 0, 1], srcPort = 4000, dstPort = 1935): Buffer {
  const b = Buffer.alloc(36);
  src.forEach((g, i) => b.writeUInt16BE(g, i * 2));
  dst.forEach((g, i) => b.writeUInt16BE(g, 16 + i * 2));
  b.writeUInt16BE(srcPort, 32);
  b.writeUInt16BE(dstPort, 34);
  return v2Raw(0x21, 0x21, Buffer.concat([b, tlv()]));
}

export const v2Local = (withTlv = true): Buffer => v2Raw(0x20, 0x00, withTlv ? tlv() : Buffer.alloc(0));
export const v2Unspec = (): Buffer => v2Raw(0x21, 0x00, tlv());
