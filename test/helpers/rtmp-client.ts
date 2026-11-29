import net from "node:net";
import tls from "node:tls";
import { Duplex } from "node:stream";
import { decodeAll, encode, type Amf0Value } from "../../src/rtmp/amf0.js";
import { ChunkParser, ChunkWriter, type RtmpMessage } from "../../src/rtmp/chunk.js";

/** Minimal raw RTMP client for malformed-input tests. */
export class RawRtmpClient {
  readonly socket: net.Socket;
  readonly writer = new ChunkWriter();
  readonly messages: RtmpMessage[] = [];
  closed = false;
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
      this.socket.write(Buffer.alloc(1536)); // C2 (content ignored)
      const rest = this.hsBuf.subarray(1 + 2 * 1536);
      this.hsBuf = Buffer.alloc(0);
      this.parser.push(rest);
    }
  }

  /** Sends C0+C1. Version defaults to 3. */
  sendC0C1(version = 3): void {
    this.socket.write(Buffer.concat([Buffer.from([version]), Buffer.alloc(1536, 7)]));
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
    this.sendMessage(3, 20, streamId, 0, encode(...values));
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
