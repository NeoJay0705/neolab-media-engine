import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { ProtocolError } from "./errors.js";

const HS_SIZE = 1536;
const DIGEST_LEN = 32;

/*
 * Keys of the digest ("complex") RTMP handshake. They are public constants of the
 * protocol as deployed by Flash Player / Flash Media Server and are used, among
 * others, by nginx-rtmp-module (BSD-2-Clause, repository-root ngx_rtmp_handshake.c:
 * ngx_rtmp_client_key / ngx_rtmp_server_key), SRS (MIT) and MediaMTX (MIT).
 * Only the constants are taken from there; the implementation below is original.
 */
/** Shared 32-byte tail of both keys. */
const KEY_TAIL = Buffer.from("F0EEC24A8068BEE82E00D0D1029E7E576EEC5D2D29806FAB93B8E636CFEB31AE", "hex");
/** "Genuine Adobe Flash Player 001" (30 bytes): the HMAC key of the C1 digest is this prefix only. */
const CLIENT_KEY_PREFIX = Buffer.from("Genuine Adobe Flash Player 001", "latin1");
/** "Genuine Adobe Flash Media Server 001" (36 bytes): the HMAC key of the S1 digest is this prefix only. */
const SERVER_KEY_PREFIX = Buffer.from("Genuine Adobe Flash Media Server 001", "latin1");
/** The full 68-byte server key, used to derive the S2 key. */
const SERVER_KEY_FULL = Buffer.concat([SERVER_KEY_PREFIX, KEY_TAIL]);
/** Digest block bases: scheme A has the digest block at 772, scheme B at 8 (searched in this order). */
const SCHEME_BASES = [772, 8] as const;
/** Version field of our S1 (non-zero marks a digest handshake). */
const S1_VERSION = 0x04050001;

const hmac = (key: Buffer, ...parts: Buffer[]): Buffer => {
  const h = createHmac("sha256", key);
  for (const p of parts) h.update(p);
  return h.digest();
};

/** Offset of the 32 digest bytes in a 1536-byte C1/S1 for the scheme at `base`. */
function digestOffset(b: Buffer, base: number): number {
  return ((b[base]! + b[base + 1]! + b[base + 2]! + b[base + 3]!) % 728) + base + 4;
}

/** HMAC-SHA256 of a 1536-byte block without the 32 digest bytes at `off`. */
function blockDigest(key: Buffer, b: Buffer, off: number): Buffer {
  return hmac(key, b.subarray(0, off), b.subarray(off + DIGEST_LEN));
}

function digestReply(c1: Buffer): Buffer | undefined {
  let base: number | undefined;
  let clientDigest: Buffer | undefined;
  for (const b of SCHEME_BASES) {
    const off = digestOffset(c1, b);
    const found = c1.subarray(off, off + DIGEST_LEN);
    if (timingSafeEqual(found, blockDigest(CLIENT_KEY_PREFIX, c1, off))) {
      base = b;
      clientDigest = Buffer.from(found);
      break;
    }
  }
  if (base === undefined || clientDigest === undefined) return undefined;
  const s1 = randomBytes(HS_SIZE);
  s1.writeUInt32BE(Date.now() >>> 0, 0);
  s1.writeUInt32BE(S1_VERSION, 4);
  const off = digestOffset(s1, base);
  blockDigest(SERVER_KEY_PREFIX, s1, off).copy(s1, off);
  const s2 = randomBytes(HS_SIZE);
  const s2Key = hmac(SERVER_KEY_FULL, clientDigest);
  hmac(s2Key, s2.subarray(0, HS_SIZE - DIGEST_LEN)).copy(s2, HS_SIZE - DIGEST_LEN);
  return Buffer.concat([Buffer.from([3]), s1, s2]);
}

export interface HandshakeResult {
  /** Bytes to send to the peer (S0+S1+S2), set once when C0+C1 are complete. */
  reply?: Buffer;
  /** True once C2 has been consumed. */
  done: boolean;
  /** Bytes received after C2 (only meaningful when done). */
  rest: Buffer;
}

/** Server side of the RTMP handshake: digest (complex) when C1 carries a valid digest, simple otherwise. */
export class ServerHandshake {
  private buf: Buffer = Buffer.alloc(0);
  private replied = false;
  private finished = false;

  push(data: Buffer): HandshakeResult {
    if (this.finished) return { done: true, rest: data };
    this.buf = this.buf.length === 0 ? data : Buffer.concat([this.buf, data]);
    if (this.buf.length >= 1 && this.buf[0] !== 3) {
      throw new ProtocolError(`unsupported RTMP version ${this.buf[0]}`);
    }
    let reply: Buffer | undefined;
    if (!this.replied && this.buf.length >= 1 + HS_SIZE) {
      const c1 = this.buf.subarray(1, 1 + HS_SIZE);
      // C1 bytes 4..7 (version) zero: simple handshake. Otherwise a valid C1 digest selects the digest handshake.
      const digest = c1.readUInt32BE(4) === 0 ? undefined : digestReply(c1);
      if (digest !== undefined) {
        reply = digest;
      } else {
        const s1 = Buffer.alloc(HS_SIZE);
        s1.writeUInt32BE(Date.now() >>> 0, 0); // time; bytes 4..7 stay zero
        randomBytes(HS_SIZE - 8).copy(s1, 8);
        reply = Buffer.concat([Buffer.from([3]), s1, c1]); // S0 + S1 + S2 (echo of C1)
      }
      this.replied = true;
    }
    if (this.replied && this.buf.length >= 1 + 2 * HS_SIZE) {
      this.finished = true;
      const rest = this.buf.subarray(1 + 2 * HS_SIZE);
      this.buf = Buffer.alloc(0);
      return reply === undefined ? { done: true, rest } : { reply, done: true, rest };
    }
    return reply === undefined ? { done: false, rest: Buffer.alloc(0) } : { reply, done: false, rest: Buffer.alloc(0) };
  }
}
