import { randomBytes } from "node:crypto";
import { ProtocolError } from "./errors.js";

const HS_SIZE = 1536;

export interface HandshakeResult {
  /** Bytes to send to the peer (S0+S1+S2), set once when C0+C1 are complete. */
  reply?: Buffer;
  /** True once C2 has been consumed. */
  done: boolean;
  /** Bytes received after C2 (only meaningful when done). */
  rest: Buffer;
}

/** Server side of the simple (non-digest) RTMP handshake. */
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
      const s1 = Buffer.alloc(HS_SIZE);
      s1.writeUInt32BE(Date.now() >>> 0, 0); // time; bytes 4..7 stay zero
      randomBytes(HS_SIZE - 8).copy(s1, 8);
      reply = Buffer.concat([Buffer.from([3]), s1, c1]); // S0 + S1 + S2 (echo of C1)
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
