import { createHmac, randomBytes } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { Duplex } from "node:stream";
import { decodeAll, encode, type Amf0Value } from "../../src/rtmp/amf0.js";
import { ChunkParser, ChunkWriter, type RtmpMessage } from "../../src/rtmp/chunk.js";

// Digest handshake keys (public constants, as in nginx-rtmp-module, BSD-2-Clause); the HMAC code below is the test's own.
const KEY_TAIL = Buffer.from("F0EEC24A8068BEE82E00D0D1029E7E576EEC5D2D29806FAB93B8E636CFEB31AE", "hex");
const CLIENT_KEY = Buffer.from("Genuine Adobe Flash Player 001", "latin1"); // 30 bytes: the whole C1 digest key
const SERVER_KEY_PREFIX = Buffer.from("Genuine Adobe Flash Media Server 001", "latin1"); // 36 bytes: S1 digest key
const SERVER_KEY_FULL = Buffer.concat([SERVER_KEY_PREFIX, KEY_TAIL]); // 68 bytes: S2 key derivation

const hmac = (key: Buffer, data: Buffer): Buffer => createHmac("sha256", key).update(data).digest();

/** Digest scheme: the digest block starts at byte 772 (default order of the engine) or at byte 8. */
export type DigestScheme = 772 | 8;

const digestPos = (b: Buffer, base: number): number => ((b[base]! + b[base + 1]! + b[base + 2]! + b[base + 3]!) % 728) + base + 4;
const withoutDigest = (b: Buffer, off: number): Buffer => Buffer.concat([b.subarray(0, off), b.subarray(off + 32)]);

/** A 1536-byte C1 with a valid digest in the given scheme (time 1000, `version` default non-zero; the digest covers the version). */
export function buildDigestC1(scheme: DigestScheme, version = 0x80000702): Buffer {
  const c1 = randomBytes(1536);
  c1.writeUInt32BE(1000, 0);
  c1.writeUInt32BE(version, 4);
  const off = digestPos(c1, scheme);
  hmac(CLIENT_KEY, withoutDigest(c1, off)).copy(c1, off);
  return c1;
}

/** The digest of a valid C1, or undefined. */
export function c1Digest(c1: Buffer, scheme: DigestScheme): Buffer | undefined {
  const off = digestPos(c1, scheme);
  const d = c1.subarray(off, off + 32);
  return hmac(CLIENT_KEY, withoutDigest(c1, off)).equals(d) ? Buffer.from(d) : undefined;
}

/** Verifies S1 (digest by the server key prefix in `scheme`) and S2 (digest keyed from the C1 digest). */
export function verifyDigestReply(c1: Buffer, s1: Buffer, s2: Buffer, scheme: DigestScheme): { s1: boolean; s2: boolean; s1Version: number } {
  const off = digestPos(s1, scheme);
  const s1Ok = hmac(SERVER_KEY_PREFIX, withoutDigest(s1, off)).equals(s1.subarray(off, off + 32));
  const cd = c1Digest(c1, scheme);
  const s2Ok = cd !== undefined && hmac(hmac(SERVER_KEY_FULL, cd), s2.subarray(0, 1504)).equals(s2.subarray(1504));
  return { s1: s1Ok, s2: s2Ok, s1Version: s1.readUInt32BE(4) };
}

export interface FlvTag {
  type: number;
  /** Absolute tag timestamp (uint32); the extension byte carries bits 24..31. */
  ts: number;
  payload: Buffer;
}

/** FLV-tag sequence of an aggregate message payload (each tag followed by its previous-tag-size). */
export function buildAggregatePayload(tags: FlvTag[]): Buffer {
  return Buffer.concat(
    tags.map((t) => {
      const h = Buffer.alloc(11);
      h[0] = t.type;
      h.writeUIntBE(t.payload.length, 1, 3);
      h.writeUIntBE(t.ts & 0xffffff, 4, 3);
      h[7] = (t.ts >>> 24) & 0xff;
      const back = Buffer.alloc(4);
      back.writeUInt32BE(11 + t.payload.length);
      return Buffer.concat([h, t.payload, back]);
    }),
  );
}

/** Minimal raw RTMP client for malformed-input tests. */
export class RawRtmpClient {
  readonly socket: net.Socket;
  readonly writer = new ChunkWriter();
  readonly messages: RtmpMessage[] = [];
  closed = false;
  /** Send commands as AMF3 type 17 (leading 0 byte) instead of AMF0 type 20. */
  amf3Commands = false;
  /** C1 (1536 bytes) of the last C0+C1 sent by this client. */
  c1: Buffer | undefined;
  /** S0+S1+S2 as received. */
  hsReply: Buffer | undefined;
  private hsBuf = Buffer.alloc(0);
  private hsDone = false;
  private parser = new ChunkParser({ maxMessageBytes: 1 << 24, onMessage: (m) => this.messages.push(m) });

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (d: Buffer) => this.onData(d));
    socket.on("close", () => (this.closed = true));
    socket.on("error", () => undefined);
  }

  static connect(port: number): Promise<RawRtmpClient> {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: "127.0.0.1", port }, () => resolve(new RawRtmpClient(s)));
      s.once("error", reject);
    });
  }

  /** TLS client (certificate not verified). `prefix` (a PROXY header) is sent in the same write as the first TLS bytes, or alone first with `splitPrefix`. */
  static connectTls(port: number, o: { prefix?: Buffer; splitPrefix?: boolean } = {}): Promise<RawRtmpClient> {
    return new Promise((resolve, reject) => {
      const raw = net.connect({ host: "127.0.0.1", port });
      raw.once("error", reject);
      raw.on("error", () => undefined);
      let input: net.Socket | Duplex = raw;
      if (o.prefix !== undefined) {
        const prefix = o.prefix;
        let sent = false;
        const send = (buf: Buffer, cb: (e?: Error | null) => void): void => {
          if (sent) return void raw.write(buf, cb);
          sent = true;
          if (!o.splitPrefix) return void raw.write(Buffer.concat([prefix, buf]), cb);
          raw.write(prefix);
          setTimeout(() => raw.write(buf, cb), 100);
        };
        const d = new Duplex({
          read: () => void raw.resume(),
          write: (chunk: Buffer, _e, cb) => send(chunk, cb),
          writev: (chunks, cb) => send(Buffer.concat(chunks.map((c) => c.chunk as Buffer)), cb),
          final: (cb) => void raw.end(() => cb()),
          destroy: (e, cb) => {
            raw.destroy();
            cb(e);
          },
        });
        raw.on("data", (c: Buffer) => {
          if (!d.push(c)) raw.pause();
        });
        raw.on("end", () => void d.push(null));
        raw.on("close", () => d.destroy());
        d.on("error", () => undefined);
        input = d;
      }
      const t = tls.connect({ socket: input as net.Socket, rejectUnauthorized: false }, () => resolve(new RawRtmpClient(t)));
      t.once("error", reject);
    });
  }

  private onData(d: Buffer): void {
    if (this.hsDone) {
      this.parser.push(d);
      return;
    }
    this.hsBuf = Buffer.concat([this.hsBuf, d]);
    if (this.hsBuf.length >= 1 + 2 * 1536) {
      this.hsDone = true;
      this.hsReply = Buffer.from(this.hsBuf.subarray(0, 1 + 2 * 1536));
      this.socket.write(Buffer.alloc(1536)); // C2 (content ignored)
      const rest = this.hsBuf.subarray(1 + 2 * 1536);
      this.hsBuf = Buffer.alloc(0);
      this.parser.push(rest);
    }
  }

  /** Sends C0+C1. Version defaults to 3. */
  sendC0C1(version = 3, c1: Buffer = Buffer.alloc(1536, 7)): void {
    this.c1 = c1;
    this.socket.write(Buffer.concat([Buffer.from([version]), c1]));
  }

  /** Digest handshake: C1 with a valid digest in `scheme`; verifies the S1 and S2 digests and returns the result. */
  async handshakeDigest(scheme: DigestScheme): Promise<{ s1: boolean; s2: boolean; s1Version: number }> {
    this.sendC0C1(3, buildDigestC1(scheme));
    await this.until(() => this.hsDone, "handshake");
    const r = this.hsReply!;
    return verifyDigestReply(this.c1!, r.subarray(1, 1537), r.subarray(1537, 3073), scheme);
  }

  /** Waits for S0+S1+S2 after the C0+C1 was sent by other means (e.g. behind a PROXY header). */
  waitHandshake(timeoutMs = 10000): Promise<void> {
    return this.until(() => this.hsDone, "handshake", timeoutMs);
  }

  /** connect, createStream and publish (the handshake must be done). */
  startPublish(key: string, app = "live"): void {
    this.connectApp(app);
    this.sendCommand(0, "createStream", 2, null);
    this.sendCommand(1, "publish", 0, null, key, app);
  }

  /** The `onStatus` info object of the first onStatus command received, if any. */
  onStatus(): Record<string, unknown> | undefined {
    for (const m of this.messages) {
      if (m.type !== 20) continue;
      const v = decodeAll(m.payload);
      if (v[0] === "onStatus") return v[3] as Record<string, unknown>;
    }
    return undefined;
  }

  async handshake(): Promise<void> {
    this.sendC0C1();
    await this.until(() => this.hsDone, "handshake");
  }

  sendRaw(buf: Buffer): void {
    this.socket.write(buf);
  }

  sendMessage(csid: number, type: number, streamId: number, timestamp: number, payload: Buffer): void {
    this.socket.write(this.writer.write(csid, type, streamId, timestamp, payload));
  }

  sendCommand(streamId: number, ...values: Amf0Value[]): void {
    if (this.amf3Commands) this.sendCommand3(streamId, ...values);
    else this.sendMessage(3, 20, streamId, 0, encode(...values));
  }

  /** AMF3 command (type 17): leading format byte 0, then an AMF0 command. */
  sendCommand3(streamId: number, ...values: Amf0Value[]): void {
    this.sendMessage(3, 17, streamId, 0, Buffer.concat([Buffer.from([0]), encode(...values)]));
  }

  /** AMF3 data message (type 15): leading format byte 0, then AMF0 values. */
  sendData3(streamId: number, ...values: Amf0Value[]): void {
    this.sendMessage(4, 15, streamId, 0, Buffer.concat([Buffer.from([0]), encode(...values)]));
  }

  /** Aggregate message (type 22) wrapping `tags`. */
  sendAggregate(streamId: number, timestamp: number, tags: FlvTag[], csid = 6): void {
    this.sendMessage(csid, 22, streamId, timestamp, buildAggregatePayload(tags));
  }

  connectApp(app = "live"): void {
    this.sendCommand(0, "connect", 1, { app, tcUrl: `rtmp://127.0.0.1/${app}` });
  }

  setChunkSize(size: number): void {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(size);
    this.sendMessage(2, 1, 0, 0, b);
  }

  async until(fn: () => boolean, label: string, timeoutMs = 10000): Promise<void> {
    const start = Date.now();
    while (!fn()) {
      if (Date.now() - start > timeoutMs) throw new Error(`client timeout: ${label}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  waitClosed(): Promise<void> {
    return this.until(() => this.closed, "socket close");
  }

  destroy(): void {
    this.socket.destroy();
  }
}
