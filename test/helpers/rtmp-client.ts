import net from "node:net";
import { encode, type Amf0Value } from "../../src/rtmp/amf0.js";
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
