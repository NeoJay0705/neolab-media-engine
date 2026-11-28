import { ProtocolError } from "./errors.js";

export interface RtmpMessage {
  csid: number;
  /** Absolute message timestamp in ms (uint32). */
  timestamp: number;
  type: number;
  streamId: number;
  payload: Buffer;
}

export const MSG_SET_CHUNK_SIZE = 1;
export const MSG_ABORT = 2;
export const MSG_ACK = 3;
export const MSG_USER_CONTROL = 4;
export const MSG_WINDOW_ACK_SIZE = 5;
export const MSG_SET_PEER_BANDWIDTH = 6;
export const MSG_AUDIO = 8;
export const MSG_VIDEO = 9;
export const MSG_DATA_AMF3 = 15;
export const MSG_COMMAND_AMF3 = 17;
export const MSG_DATA_AMF0 = 18;
export const MSG_COMMAND_AMF0 = 20;
export const MSG_AGGREGATE = 22;

export const DEFAULT_CHUNK_SIZE = 128;
export const MAX_CHUNK_SIZE = 65536;
const EXT_TS = 0xffffff;
const FMT_HEADER_SIZE = [11, 7, 3, 0] as const;
/** Max concurrently known chunk streams per connection. */
export const MAX_CHUNK_STREAMS = 64;

interface ChunkStreamState {
  timestamp: number;
  delta: number;
  length: number;
  type: number;
  streamId: number;
  /** The last fmt 0/1/2 header of this chunk stream used an extended timestamp. */
  extended: boolean;
  parts: Buffer[];
  received: number;
}

export interface ChunkParserOptions {
  maxMessageBytes: number;
  onMessage: (msg: RtmpMessage) => void;
}

/**
 * Incremental chunk-stream parser. Set Chunk Size (1) and Abort (2) are applied internally, in stream order,
 * and are not delivered. Delivery can be stopped with pause() (also for bytes already buffered) and resumed.
 * Violations throw ProtocolError out of push()/resume(); the parser must not be used afterwards.
 */
export class ChunkParser {
  private buf: Buffer = Buffer.alloc(0);
  private pos = 0;
  private chunkSize = DEFAULT_CHUNK_SIZE;
  private paused = false;
  private draining = false;
  private readonly states = new Map<number, ChunkStreamState>();
  /** Bytes of incomplete messages currently buffered across all chunk streams. */
  private bufferedBytes = 0;

  constructor(private readonly opts: ChunkParserOptions) {}

  get peerChunkSize(): number {
    return this.chunkSize;
  }

  push(data: Buffer): void {
    if (data.length > 0) {
      this.buf = this.pos < this.buf.length ? Buffer.concat([this.buf.subarray(this.pos), data]) : data;
      this.pos = 0;
    }
    this.drain();
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.drain();
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      while (!this.paused && this.step()) {
        /* keep going */
      }
    } finally {
      this.draining = false;
      if (this.pos >= this.buf.length) {
        // Fully consumed: do not keep the last socket buffer alive.
        this.buf = Buffer.alloc(0);
        this.pos = 0;
      }
    }
  }

  /** Parses at most one chunk. Returns false when more bytes are needed. */
  private step(): boolean {
    const buf = this.buf;
    const avail = buf.length;
    let q = this.pos;
    if (avail - q < 1) return false;

    const b0 = buf[q]!;
    const fmt = b0 >> 6;
    let csid = b0 & 0x3f;
    if (csid === 0) {
      if (avail - q < 2) return false;
      csid = buf[q + 1]! + 64;
      q += 2;
    } else if (csid === 1) {
      if (avail - q < 3) return false;
      csid = buf[q + 1]! + buf[q + 2]! * 256 + 64;
      q += 3;
    } else {
      q += 1;
    }

    if (avail - q < FMT_HEADER_SIZE[fmt]!) return false;
    const st = this.states.get(csid);
    if (st === undefined && fmt !== 0) throw new ProtocolError(`chunk stream ${csid} starts with fmt ${fmt}`);
    if (st === undefined && this.states.size >= MAX_CHUNK_STREAMS) {
      throw new ProtocolError(`more than ${MAX_CHUNK_STREAMS} chunk streams`);
    }

    let tsField = 0;
    let length = st?.length ?? 0;
    let type = st?.type ?? 0;
    let streamId = st?.streamId ?? 0;
    if (fmt <= 2) {
      tsField = buf.readUIntBE(q, 3);
      q += 3;
    }
    if (fmt <= 1) {
      length = buf.readUIntBE(q, 3);
      type = buf[q + 3]!;
      q += 4;
    }
    if (fmt === 0) {
      streamId = buf.readUInt32LE(q);
      q += 4;
    }

    const partial = st !== undefined && st.received > 0;
    if (partial && fmt !== 3) throw new ProtocolError(`chunk stream ${csid} got fmt ${fmt} inside a message`);
    const continuation = partial;

    // Extended timestamp: present on fmt 0/1/2 when the field is 0xFFFFFF, and on every fmt 3 chunk
    // (new message or continuation) whenever the chunk stream's last fmt 0/1/2 header used one.
    const extended = fmt <= 2 ? tsField === EXT_TS : st!.extended;
    let extValue = 0;
    if (extended) {
      if (avail - q < 4) return false;
      extValue = buf.readUInt32BE(q);
      q += 4;
    }

    if (!continuation && length > this.opts.maxMessageBytes) {
      throw new ProtocolError(`message length ${length} exceeds limit ${this.opts.maxMessageBytes}`);
    }

    const received = continuation ? st!.received : 0;
    const n = Math.min(this.chunkSize, length - received);
    if (avail - q < n) return false;
    if (this.bufferedBytes + n > 2 * this.opts.maxMessageBytes) {
      throw new ProtocolError(`buffered incomplete messages exceed ${2 * this.opts.maxMessageBytes} bytes`);
    }

    // ---- commit
    let timestamp: number;
    let delta: number;
    if (continuation) {
      timestamp = st!.timestamp;
      delta = st!.delta;
    } else if (fmt === 0) {
      timestamp = extended ? extValue : tsField;
      delta = 0;
    } else {
      // A new fmt 3 message repeats the chunk stream's last delta (0 after a fmt 0 header, as in nginx-rtmp);
      // for an extended fmt 3 the 4 extra bytes are consumed but carry no new information.
      delta = fmt === 3 ? st!.delta : extended ? extValue : tsField;
      timestamp = (st!.timestamp + delta) >>> 0;
    }

    const state: ChunkStreamState = st ?? { timestamp, delta, length, type, streamId, extended, parts: [], received: 0 };
    state.timestamp = timestamp;
    state.delta = delta;
    state.length = length;
    state.type = type;
    state.streamId = streamId;
    state.extended = extended;
    if (st === undefined) this.states.set(csid, state);

    if (n > 0) {
      const slice = buf.subarray(q, q + n);
      // Copy partial data so buffered parts do not pin whole (larger) socket buffers.
      state.parts.push(received + n < length ? Buffer.from(slice) : slice);
    }
    state.received = received + n;
    this.bufferedBytes += n;
    this.pos = q + n;

    if (state.received === state.length) {
      const payload = state.parts.length === 1 ? state.parts[0]! : Buffer.concat(state.parts);
      state.parts = [];
      this.bufferedBytes -= state.received;
      state.received = 0;
      this.complete({ csid, timestamp: state.timestamp, type: state.type, streamId: state.streamId, payload });
    }
    return true;
  }

  private complete(msg: RtmpMessage): void {
    if (msg.type === MSG_SET_CHUNK_SIZE) {
      if (msg.payload.length !== 4) throw new ProtocolError("malformed Set Chunk Size");
      const size = msg.payload.readUInt32BE(0);
      if (size < 1 || size > MAX_CHUNK_SIZE) throw new ProtocolError(`peer chunk size ${size} out of range 1..${MAX_CHUNK_SIZE}`);
      this.chunkSize = size;
      return;
    }
    if (msg.type === MSG_ABORT) {
      if (msg.payload.length !== 4) throw new ProtocolError("malformed Abort Message");
      const target = this.states.get(msg.payload.readUInt32BE(0));
      if (target !== undefined) {
        this.bufferedBytes -= target.received;
        target.parts = [];
        target.received = 0;
      }
      return;
    }
    this.opts.onMessage(msg);
  }
}

// ---------------------------------------------------------------- writer

/** Serializes messages into chunks. Always uses a fmt 0 first chunk and fmt 3 continuations. */
export class ChunkWriter {
  chunkSize = DEFAULT_CHUNK_SIZE;

  write(csid: number, type: number, streamId: number, timestamp: number, payload: Buffer): Buffer {
    if (payload.length > 0xffffff) throw new RangeError("message too long");
    if (csid < 2 || csid > 65599) throw new RangeError("invalid chunk stream id");
    const ts = timestamp >>> 0;
    const extended = ts >= EXT_TS;
    const out: Buffer[] = [];

    const basic = (fmt: number): Buffer => {
      if (csid < 64) return Buffer.from([(fmt << 6) | csid]);
      if (csid < 320) return Buffer.from([fmt << 6, csid - 64]);
      return Buffer.from([(fmt << 6) | 1, (csid - 64) & 0xff, (csid - 64) >> 8]);
    };
    const ext = (): Buffer => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(ts);
      return b;
    };

    const h = Buffer.alloc(11);
    h.writeUIntBE(extended ? EXT_TS : ts, 0, 3);
    h.writeUIntBE(payload.length, 3, 3);
    h[6] = type;
    h.writeUInt32LE(streamId, 7);
    out.push(basic(0), h);
    if (extended) out.push(ext());

    let off = 0;
    do {
      const n = Math.min(this.chunkSize, payload.length - off);
      if (off > 0) {
        out.push(basic(3));
        if (extended) out.push(ext());
      }
      out.push(payload.subarray(off, off + n));
      off += n;
    } while (off < payload.length);
    return Buffer.concat(out);
  }
}
