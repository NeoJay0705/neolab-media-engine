import net from "node:net";
import { ProtocolError } from "./errors.js";

/** PROXY protocol v1/v2 header parser (P5 design §3.3). Pure and incremental. */

export type ProxyResult =
  | { done: false }
  /** `address` is null when the header carries no client address: the socket peer address applies. */
  | { done: true; address: string | null; rest: Buffer };

const V1_PREFIX = Buffer.from("PROXY ", "latin1");
const V2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
const V1_MAX = 107;
const V2_MAX_LEN = 4096;
/** Minimum address block length per family: INET, INET6, UNIX. */
const V2_MIN_LEN: Readonly<Record<number, number>> = { 0: 0, 1: 12, 2: 36, 3: 216 };

const isPort = (s: string): boolean => /^\d{1,5}$/.test(s) && Number(s) <= 65535;

/** Node's textual form of an IPv6 address (the same inet_ntop form as `socket.remoteAddress`). */
function canonicalV6(addr: string): string {
  return new net.SocketAddress({ address: addr, family: "ipv6" }).address;
}

export class ProxyParser {
  private buf: Buffer = Buffer.alloc(0);

  /** Feeds bytes. Throws ProtocolError on an invalid header. */
  push(chunk: Buffer): ProxyResult {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const buf = this.buf;
    const n = buf.length;
    if (n === 0) return { done: false };
    const isV1 = buf.subarray(0, Math.min(n, V1_PREFIX.length)).equals(V1_PREFIX.subarray(0, Math.min(n, V1_PREFIX.length)));
    const isV2 = buf.subarray(0, Math.min(n, V2_SIGNATURE.length)).equals(V2_SIGNATURE.subarray(0, Math.min(n, V2_SIGNATURE.length)));
    if (isV1) return this.v1(buf);
    if (isV2) return this.v2(buf);
    throw new ProtocolError("invalid PROXY header signature");
  }

  private v1(buf: Buffer): ProxyResult {
    const lf = buf.indexOf(0x0a);
    if (lf < 0) {
      if (buf.length >= V1_MAX) throw new ProtocolError("PROXY v1 header too long");
      return { done: false };
    }
    if (lf + 1 > V1_MAX) throw new ProtocolError("PROXY v1 header too long");
    if (lf < 1 || buf[lf - 1] !== 0x0d) throw new ProtocolError("PROXY v1 header line must end in CRLF");
    const line = buf.toString("latin1", 0, lf - 1);
    const rest = buf.subarray(lf + 1);
    if (line === "PROXY UNKNOWN" || line.startsWith("PROXY UNKNOWN ")) return { done: true, address: null, rest };
    const parts = line.split(" ");
    if (parts.length !== 6) throw new ProtocolError("malformed PROXY v1 header");
    const [, family, src, dst, srcPort, dstPort] = parts as [string, string, string, string, string, string];
    if (!isPort(srcPort) || !isPort(dstPort)) throw new ProtocolError("invalid PROXY v1 port");
    if (family === "TCP4") {
      if (!net.isIPv4(src) || !net.isIPv4(dst)) throw new ProtocolError("invalid PROXY v1 address");
      return { done: true, address: src, rest };
    }
    if (family === "TCP6") {
      if (!net.isIPv6(src) || !net.isIPv6(dst)) throw new ProtocolError("invalid PROXY v1 address");
      return { done: true, address: canonicalV6(src), rest };
    }
    throw new ProtocolError("invalid PROXY v1 protocol");
  }

  private v2(buf: Buffer): ProxyResult {
    const n = buf.length;
    if (n < 13) return { done: false };
    if (buf[12]! >> 4 !== 2) throw new ProtocolError("invalid PROXY v2 version");
    const command = buf[12]! & 0x0f;
    if (command > 1) throw new ProtocolError("invalid PROXY v2 command");
    if (n < 14) return { done: false };
    const family = buf[13]! >> 4;
    const protocol = buf[13]! & 0x0f;
    if (family > 3) throw new ProtocolError("invalid PROXY v2 address family");
    if (protocol > 2) throw new ProtocolError("invalid PROXY v2 protocol");
    if (n < 16) return { done: false };
    const len = buf.readUInt16BE(14);
    if (len > V2_MAX_LEN) throw new ProtocolError("PROXY v2 header too long");
    if (len < V2_MIN_LEN[family]!) throw new ProtocolError("PROXY v2 address block too short");
    const total = 16 + len;
    if (n < total) return { done: false };
    const rest = buf.subarray(total);
    let address: string | null = null;
    if (command === 1) {
      if (family === 1) {
        address = `${buf[16]}.${buf[17]}.${buf[18]}.${buf[19]}`;
      } else if (family === 2) {
        const groups: string[] = [];
        for (let i = 0; i < 8; i++) groups.push(buf.readUInt16BE(16 + i * 2).toString(16));
        address = canonicalV6(groups.join(":"));
      }
    }
    return { done: true, address, rest };
  }
}
