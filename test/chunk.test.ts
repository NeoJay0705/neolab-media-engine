import { describe, expect, it } from "vitest";
import { ChunkParser, ChunkWriter, type RtmpMessage } from "../src/rtmp/chunk.js";
import { ProtocolError } from "../src/rtmp/errors.js";
import { ServerHandshake } from "../src/rtmp/handshake.js";

function u24(n: number): Buffer {
  const b = Buffer.alloc(3);
  b.writeUIntBE(n, 0, 3);
  return b;
}
function u32be(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}
const fill = (n: number, v: number): Buffer => Buffer.alloc(n, v);

/** Chunk builders. basic header for csid < 64. */
const fmt0 = (csid: number, ts: number, len: number, type: number, sid: number, payload: Buffer, ext?: number): Buffer =>
  Buffer.concat([Buffer.from([csid]), u24(ext === undefined ? ts : 0xffffff), u24(len), Buffer.from([type]), Buffer.from(u32be(sid).reverse()), ext === undefined ? Buffer.alloc(0) : u32be(ext), payload]);
const fmt1 = (csid: number, delta: number, len: number, type: number, payload: Buffer): Buffer =>
  Buffer.concat([Buffer.from([0x40 | csid]), u24(delta), u24(len), Buffer.from([type]), payload]);
const fmt2 = (csid: number, delta: number, payload: Buffer): Buffer => Buffer.concat([Buffer.from([0x80 | csid]), u24(delta), payload]);
const fmt3 = (csid: number, payload: Buffer, ext?: number): Buffer =>
  Buffer.concat([Buffer.from([0xc0 | csid]), ext === undefined ? Buffer.alloc(0) : u32be(ext), payload]);

function collect(max = 1 << 20): { parser: ChunkParser; msgs: RtmpMessage[] } {
  const msgs: RtmpMessage[] = [];
  const parser = new ChunkParser({ maxMessageBytes: max, onMessage: (m) => msgs.push(m) });
  return { parser, msgs };
}

describe("chunk parser", () => {
  it("reassembles a message split across chunks, also when fed byte by byte", () => {
    const payload = Buffer.from(Array.from({ length: 300 }, (_, i) => i & 0xff));
    const bytes = Buffer.concat([
      fmt0(4, 500, 300, 9, 1, payload.subarray(0, 128)),
      fmt3(4, payload.subarray(128, 256)),
      fmt3(4, payload.subarray(256)),
    ]);
    const a = collect();
    a.parser.push(bytes);
    expect(a.msgs).toHaveLength(1);
    expect(a.msgs[0]).toMatchObject({ csid: 4, timestamp: 500, type: 9, streamId: 1 });
    expect(a.msgs[0]!.payload.equals(payload)).toBe(true);

    const b = collect();
    for (const byte of bytes) b.parser.push(Buffer.from([byte]));
    expect(b.msgs).toHaveLength(1);
    expect(b.msgs[0]!.payload.equals(payload)).toBe(true);
  });

  it("handles an extended timestamp on fmt 0 and on the fmt 3 continuation", () => {
    const ts = 0x01234567;
    const payload = fill(200, 5);
    const { parser, msgs } = collect();
    parser.push(
      Buffer.concat([
        fmt0(4, 0, 200, 9, 1, payload.subarray(0, 128), ts),
        fmt3(4, payload.subarray(128), ts), // continuation carries the extended timestamp again
      ]),
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.timestamp).toBe(ts);
    expect(msgs[0]!.payload.equals(payload)).toBe(true);
    // New message on the same chunk stream via fmt 3 after a fmt 0 header: delta 0, so the timestamp repeats.
    // The extended field is still present (4 bytes) and is consumed.
    // (length is 200, so this starts a new 200-byte message of two chunks)
    parser.push(fmt3(4, fill(128, 1), ts));
    parser.push(fmt3(4, fill(72, 1), ts));
    expect(msgs).toHaveLength(2);
    expect(msgs[1]!.timestamp).toBe(ts);
  });

  it("new fmt 3 message after an extended fmt 0 repeats the absolute timestamp", () => {
    const { parser, msgs } = collect();
    parser.push(Buffer.concat([fmt0(4, 0, 2, 9, 1, fill(2, 1), 0x01000000), fmt3(4, fill(2, 2), 0x01000000), fmt3(4, fill(2, 3), 0x01000000)]));
    expect(msgs.map((m) => m.timestamp)).toEqual([0x01000000, 0x01000000, 0x01000000]);
    expect(msgs.map((m) => m.payload[0])).toEqual([1, 2, 3]);
  });

  it("new fmt 3 message after an extended fmt 1 / fmt 2 adds the last delta", () => {
    const extFmt1 = (csid: number, delta: number, len: number, payload: Buffer): Buffer =>
      Buffer.concat([Buffer.from([0x40 | csid]), u24(0xffffff), u24(len), Buffer.from([9]), u32be(delta), payload]);
    const extFmt2 = (csid: number, delta: number, payload: Buffer): Buffer => Buffer.concat([Buffer.from([0x80 | csid]), u24(0xffffff), u32be(delta), payload]);
    const D = 0x01000000;

    const a = collect();
    a.parser.push(Buffer.concat([fmt0(4, 1000, 2, 9, 1, fill(2, 1)), extFmt1(4, D, 2, fill(2, 2)), fmt3(4, fill(2, 3), D), fmt3(4, fill(2, 4), D)]));
    expect(a.msgs.map((m) => m.timestamp)).toEqual([1000, 1000 + D, 1000 + 2 * D, 1000 + 3 * D]);

    const b = collect();
    b.parser.push(Buffer.concat([fmt0(4, 1000, 2, 9, 1, fill(2, 1)), extFmt2(4, D, fill(2, 2)), fmt3(4, fill(2, 3), D)]));
    expect(b.msgs.map((m) => m.timestamp)).toEqual([1000, 1000 + D, 1000 + 2 * D]);
    expect(b.msgs.map((m) => m.payload.length)).toEqual([2, 2, 2]);
  });

  it("a non-extended fmt 1 / fmt 2 header clears the extended flag", () => {
    const a = collect();
    a.parser.push(Buffer.concat([fmt0(4, 0, 2, 9, 1, fill(2, 1), 0x01000000), fmt1(4, 5, 2, 9, fill(2, 2)), fmt3(4, fill(2, 3))]));
    expect(a.msgs.map((m) => m.timestamp)).toEqual([0x01000000, 0x01000005, 0x0100000a]);
    expect(a.msgs.map((m) => m.payload[0])).toEqual([1, 2, 3]);

    const b = collect();
    b.parser.push(Buffer.concat([fmt0(4, 0, 2, 9, 1, fill(2, 1), 0x01000000), fmt2(4, 7, fill(2, 2)), fmt3(4, fill(2, 3))]));
    expect(b.msgs.map((m) => m.timestamp)).toEqual([0x01000000, 0x01000007, 0x0100000e]);
  });

  it("an extended-timestamp fmt 3 continuation is mis-framed without the 4 extra bytes", () => {
    // Guard: the extended field must be consumed; otherwise payload bytes would shift.
    const payload = Buffer.from(Array.from({ length: 150 }, (_, i) => i));
    const { parser, msgs } = collect();
    parser.push(Buffer.concat([fmt0(5, 0, 150, 8, 1, payload.subarray(0, 128), 0xfffffff0), fmt3(5, payload.subarray(128), 0xfffffff0)]));
    expect(msgs[0]!.payload.equals(payload)).toBe(true);
    expect(msgs[0]!.timestamp).toBe(0xfffffff0);
  });

  it("accumulates fmt 1/2 deltas and reuses the delta for fmt 3 new messages", () => {
    const { parser, msgs } = collect();
    parser.push(
      Buffer.concat([
        fmt0(6, 1000, 2, 9, 1, fill(2, 1)),
        fmt1(6, 33, 3, 9, fill(3, 2)),
        fmt2(6, 34, fill(3, 3)),
        fmt3(6, fill(3, 4)), // new message, delta 34 again
      ]),
    );
    expect(msgs.map((m) => m.timestamp)).toEqual([1000, 1033, 1067, 1101]);
    expect(msgs.map((m) => m.payload.length)).toEqual([2, 3, 3, 3]);
    expect(msgs.every((m) => m.type === 9 && m.streamId === 1)).toBe(true);
  });

  it("supports 2- and 3-byte basic headers and interleaved chunk streams", () => {
    const { parser, msgs } = collect();
    const big = Buffer.concat([Buffer.from([0x00, 200 - 64]), u24(7), u24(2), Buffer.from([8, 1, 0, 0, 0]), fill(2, 9)]);
    const bigger = Buffer.concat([Buffer.from([0x01, (1000 - 64) & 0xff, (1000 - 64) >> 8]), u24(8), u24(1), Buffer.from([9, 1, 0, 0, 0]), fill(1, 9)]);
    parser.push(Buffer.concat([big, bigger]));
    expect(msgs.map((m) => [m.csid, m.timestamp, m.type])).toEqual([[200, 7, 8], [1000, 8, 9]]);
  });

  it("interleaves chunks of two multi-chunk messages on two chunk streams", () => {
    const pa = Buffer.from(Array.from({ length: 300 }, (_, i) => i & 0xff));
    const pb = Buffer.from(Array.from({ length: 300 }, (_, i) => (255 - i) & 0xff));
    const { parser, msgs } = collect();
    parser.push(
      Buffer.concat([
        fmt0(4, 10, 300, 9, 1, pa.subarray(0, 128)),
        fmt0(5, 20, 300, 8, 1, pb.subarray(0, 128)),
        fmt3(4, pa.subarray(128, 256)),
        fmt3(5, pb.subarray(128, 256)),
        fmt3(4, pa.subarray(256)),
        fmt3(5, pb.subarray(256)),
      ]),
    );
    expect(msgs.map((m) => [m.csid, m.timestamp, m.type])).toEqual([[4, 10, 9], [5, 20, 8]]);
    expect(msgs[0]!.payload.equals(pa)).toBe(true);
    expect(msgs[1]!.payload.equals(pb)).toBe(true);
  });

  it("caps the number of chunk streams (64)", () => {
    const w = new ChunkWriter();
    const { parser, msgs } = collect();
    for (let csid = 10; csid < 10 + 64; csid++) parser.push(w.write(csid, 9, 1, 0, fill(1, 1)));
    expect(msgs).toHaveLength(64);
    expect(() => parser.push(w.write(200, 9, 1, 0, fill(1, 1)))).toThrow(ProtocolError);
    // Existing chunk streams keep working.
    const again = collect();
    for (let csid = 10; csid < 10 + 64; csid++) again.parser.push(w.write(csid, 9, 1, 0, fill(1, 1)));
    expect(() => again.parser.push(fmt3(10, fill(1, 2)))).not.toThrow();
  });

  it("caps total buffered incomplete-message bytes at 2 x maxMessageBytes", () => {
    const max = 1000; // cap 2000
    const start = (csid: number): Buffer => fmt0(csid, 0, max, 9, 1, fill(128, 1));
    const { parser, msgs } = collect(max);
    parser.push(Buffer.concat([start(4), start(5)])); // 256 buffered
    for (let i = 0; i < 6; i++) parser.push(Buffer.concat([fmt3(4, fill(128, 1)), fmt3(5, fill(128, 1))])); // 1792
    expect(msgs).toHaveLength(0);
    parser.push(start(6)); // 1920 <= 2000
    expect(() => parser.push(fmt3(6, fill(128, 1)))).toThrow(ProtocolError); // 2048 > 2000
  });

  it("completed and aborted messages release their buffered bytes", () => {
    const max = 1000;
    const { parser, msgs } = collect(max);
    const full = (csid: number): Buffer => {
      const chunks = [fmt0(csid, 0, max, 9, 1, fill(128, 1))];
      for (let off = 128; off < max; off += 128) chunks.push(fmt3(csid, fill(Math.min(128, max - off), 1)));
      return Buffer.concat(chunks);
    };
    for (let i = 0; i < 10; i++) parser.push(full(4));
    expect(msgs).toHaveLength(10);
    // 1 partial (aborted) message must not leave bytes accounted.
    for (let i = 0; i < 10; i++) {
      parser.push(fmt0(5, 0, max, 9, 1, fill(128, 1)));
      parser.push(fmt0(2, 0, 4, 2, 0, u32be(5)));
    }
    parser.push(Buffer.concat([full(6), full(7)])); // 2000 would only fit if nothing is leaked
    expect(msgs).toHaveLength(12);
  });

  it("Abort Message discards the partial message", () => {
    const { parser, msgs } = collect();
    parser.push(fmt0(4, 10, 200, 9, 1, fill(128, 1))); // partial
    parser.push(fmt0(2, 0, 4, 2, 0, u32be(4))); // abort csid 4
    parser.push(fmt0(4, 20, 3, 9, 1, fill(3, 2)));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ timestamp: 20 });
    expect(msgs[0]!.payload.length).toBe(3);
  });

  it("applies peer Set Chunk Size in stream order", () => {
    const { parser, msgs } = collect();
    parser.push(Buffer.concat([fmt0(2, 0, 4, 1, 0, u32be(1000)), fmt0(4, 0, 600, 9, 1, fill(600, 3))]));
    expect(parser.peerChunkSize).toBe(1000);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.payload.length).toBe(600);
  });

  it("stops delivering buffered messages after pause() and continues on resume()", () => {
    const msgs: RtmpMessage[] = [];
    let parser!: ChunkParser;
    parser = new ChunkParser({
      maxMessageBytes: 1000,
      onMessage: (m) => {
        msgs.push(m);
        if (msgs.length === 1) parser.pause();
      },
    });
    parser.push(Buffer.concat([fmt0(4, 1, 1, 9, 1, fill(1, 1)), fmt0(4, 2, 1, 9, 1, fill(1, 2)), fmt0(4, 3, 1, 9, 1, fill(1, 3))]));
    expect(msgs).toHaveLength(1);
    parser.push(Buffer.alloc(0));
    expect(msgs).toHaveLength(1);
    parser.resume();
    expect(msgs.map((m) => m.timestamp)).toEqual([1, 2, 3]);
  });

  it("rejects bad chunk sizes, oversize messages and orphan headers", () => {
    for (const size of [0, 65537]) {
      const { parser } = collect();
      expect(() => parser.push(fmt0(2, 0, 4, 1, 0, u32be(size)))).toThrow(ProtocolError);
    }
    const ok = collect();
    ok.parser.push(fmt0(2, 0, 4, 1, 0, u32be(65536)));
    expect(ok.parser.peerChunkSize).toBe(65536);
    expect(() => collect(100).parser.push(fmt0(4, 0, 101, 9, 1, fill(101, 0)))).toThrow(ProtocolError);
    expect(() => collect().parser.push(fmt3(4, fill(1, 0)))).toThrow(ProtocolError);
    expect(() => collect().parser.push(fmt1(4, 1, 1, 9, fill(1, 0)))).toThrow(ProtocolError);
  });
});

describe("chunk writer", () => {
  it("round-trips when the parser is told the writer's chunk size", () => {
    const w = new ChunkWriter();
    w.chunkSize = 100;
    const { parser, msgs } = collect();
    const payload = Buffer.from(Array.from({ length: 450 }, (_, i) => i & 0xff));
    parser.push(w.write(2, 1, 0, 0, u32be(100))); // Set Chunk Size (written with the writer's current size)
    parser.push(Buffer.concat([w.write(3, 20, 0, 0x02000000, payload), w.write(70, 18, 1, 5, Buffer.alloc(0)), w.write(400, 9, 1, 0xfffffe, fill(250, 1))]));
    expect(msgs.map((m) => [m.csid, m.timestamp, m.type, m.payload.length])).toEqual([
      [3, 0x02000000, 20, 450],
      [70, 5, 18, 0],
      [400, 0xfffffe, 9, 250],
    ]);
    expect(msgs[0]!.payload.equals(payload)).toBe(true);
  });
});

describe("handshake", () => {
  it("replies S0+S1+S2 with S2 echoing C1 and consumes C2", () => {
    const hs = new ServerHandshake();
    const c1 = Buffer.alloc(1536, 9);
    const r1 = hs.push(Buffer.concat([Buffer.from([3]), c1.subarray(0, 100)]));
    expect(r1.reply).toBeUndefined();
    const r2 = hs.push(c1.subarray(100));
    expect(r2.reply).toHaveLength(1 + 1536 + 1536);
    expect(r2.reply![0]).toBe(3);
    expect(r2.reply!.subarray(5, 9).equals(Buffer.alloc(4))).toBe(true);
    expect(r2.reply!.subarray(1 + 1536).equals(c1)).toBe(true);
    expect(r2.done).toBe(false);
    const r3 = hs.push(Buffer.concat([Buffer.alloc(1536), Buffer.from([1, 2])]));
    expect(r3.done).toBe(true);
    expect([...r3.rest]).toEqual([1, 2]);
  });

  it("rejects a C0 version other than 3", () => {
    expect(() => new ServerHandshake().push(Buffer.from([6]))).toThrow(ProtocolError);
  });
});
