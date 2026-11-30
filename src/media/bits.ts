import { MediaError } from "./errors.js";

/** MSB-first bit reader. Reading past the end throws MediaError("malformed_tag"). */
export class BitReader {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}

  /** Number of unread bits. */
  remaining(): number {
    return this.buf.length * 8 - this.pos;
  }

  /** Skips `n` bits (throws when fewer remain). */
  skip(n: number): void {
    if (n < 0 || this.remaining() < n) throw new MediaError("malformed_tag");
    this.pos += n;
  }

  bit(): number {
    const byte = this.pos >> 3;
    if (byte >= this.buf.length) throw new MediaError("malformed_tag");
    const v = (this.buf[byte]! >> (7 - (this.pos & 7))) & 1;
    this.pos++;
    return v;
  }

  u(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
  }

  /** Unsigned Exp-Golomb. */
  ue(): number {
    let zeros = 0;
    while (this.bit() === 0) {
      if (++zeros > 32) throw new MediaError("malformed_tag");
    }
    return 2 ** zeros - 1 + this.u(zeros);
  }

  /** Signed Exp-Golomb. */
  se(): number {
    const k = this.ue();
    return k % 2 === 1 ? (k + 1) / 2 : -(k / 2);
  }

  /** AV1 variable-length code uvlc() (AV1 spec 4.10.3). */
  uvlc(): number {
    let leadingZeros = 0;
    while (this.bit() === 0) {
      if (++leadingZeros >= 32) return 2 ** 32 - 1;
    }
    return this.u(leadingZeros) + 2 ** leadingZeros - 1;
  }
}
