import http from "node:http";
import { StringDecoder } from "node:string_decoder";
import { METADATA_SECRET, STREAM_ID, type EngineProc, type Receiver } from "./engine.js";

/** Output collection of one engine: metadata subscription with immediate media fetches, final playlists, control API connection list. */

export type Msg = Record<string, any>;

export interface MediaObject {
  cid: string;
  kind: "init" | "part" | "segment";
  rendition: string;
  /** init: version; part: `<msn>.<index>`; segment: msn. */
  id: string;
  status: number;
  bytes: Buffer;
}

export interface Playlist {
  cid: string;
  /** `master` or the rendition id. */
  name: string;
  status: number;
  text: string;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function until(pred: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(5);
  }
}

export class Collector {
  /** Every message of the subscription in arrival order (batches flattened), heartbeats included. */
  readonly messages: Msg[] = [];
  /** Number of NDJSON lines (batches) received. */
  batches = 0;
  readonly media = new Map<string, MediaObject>();
  readonly playlists: Playlist[] = [];
  /** connectionIds in order of first metadata message. */
  readonly metaCids: string[] = [];
  readonly closedMeta = new Set<string>();
  /** cid -> rendition -> rendition base (from `stream` / `rendition_added`). */
  readonly renditionBase = new Map<string, Map<string, string>>();
  connections: Msg | undefined;
  fetchErrors: string[] = [];
  snapshotEnded = false;
  private pending = new Set<Promise<void>>();
  private req: http.ClientRequest | undefined;
  private res: http.IncomingMessage | undefined;
  private ended = false;

  constructor(private readonly engine: EngineProc) {}

  /** POST /v1/metadata/subscribe for the scenario's stream id; resolves after the snapshot. */
  async subscribe(): Promise<void> {
    const text = JSON.stringify({ streamIds: [STREAM_ID] });
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: this.engine.control, method: "POST", path: "/v1/metadata/subscribe", agent: false, headers: { "Content-Length": Buffer.byteLength(text), Authorization: `Bearer ${METADATA_SECRET}` } },
        (res) => {
          this.res = res;
          if (res.statusCode !== 200) return reject(new Error(`subscribe status ${res.statusCode}`));
          const dec = new StringDecoder("utf8");
          let partial = "";
          res.on("data", (c: Buffer) => {
            partial += dec.write(c);
            let i: number;
            while ((i = partial.indexOf("\n")) >= 0) {
              const line = partial.slice(0, i);
              partial = partial.slice(i + 1);
              this.batches++;
              for (const m of JSON.parse(line) as Msg[]) this.onMessage(m);
            }
          });
          resolve();
        },
      );
      this.req = req;
      req.on("error", (e) => {
        if (!this.ended) reject(e);
      });
      req.end(text);
    });
    await until(() => this.snapshotEnded, 10000, "snapshot_end");
  }

  private onMessage(m: Msg): void {
    this.messages.push(m);
    if (m.type === "snapshot_end") this.snapshotEnded = true;
    const cid = m.connectionId as string | undefined;
    if (cid === undefined) return;
    if (!this.metaCids.includes(cid)) this.metaCids.push(cid);
    if (m.type === "closed") this.closedMeta.add(cid);
    if (m.type === "stream") {
      for (const r of m.renditions as Msg[]) {
        this.setBase(cid, r.rendition, r.base);
        for (const i of r.inits as Msg[]) this.fetchMedia(cid, "init", r.rendition, String(i.version), i.uri);
        for (const s of r.segments as Msg[]) {
          for (const p of s.parts as Msg[]) if (p.gap !== true) this.fetchMedia(cid, "part", r.rendition, `${s.msn}.${p.index}`, p.uri);
          if (s.complete === true && s.gap !== true && s.uri !== undefined) this.fetchMedia(cid, "segment", r.rendition, String(s.msn), s.uri);
        }
      }
    } else if (m.type === "rendition_added") {
      this.setBase(cid, m.rendition, m.base);
    } else if (m.type === "init") {
      this.fetchMedia(cid, "init", m.rendition, String(m.version), m.uri);
    } else if (m.type === "part") {
      if (m.gap !== true) this.fetchMedia(cid, "part", m.rendition, `${m.msn}.${m.index}`, m.uri);
    } else if (m.type === "segment_end") {
      if (m.gap !== true && m.uri !== undefined) this.fetchMedia(cid, "segment", m.rendition, String(m.msn), m.uri);
    }
  }

  private setBase(cid: string, rendition: string, base: string): void {
    let m = this.renditionBase.get(cid);
    if (!m) this.renditionBase.set(cid, (m = new Map()));
    m.set(rendition, base);
  }

  /** Starts the fetch at once (the announcement just arrived); repeated announcements of the same key are fetched once. */
  private fetchMedia(cid: string, kind: MediaObject["kind"], rendition: string, id: string, uri: string): void {
    const key = `${cid}\u0000${rendition}\u0000${kind}\u0000${id}`;
    if (this.media.has(key)) return;
    const base = this.renditionBase.get(cid)?.get(rendition);
    if (base === undefined) {
      this.fetchErrors.push(`no base for ${cid} rendition ${rendition}`);
      return;
    }
    const obj: MediaObject = { cid, kind, rendition, id, status: -1, bytes: Buffer.alloc(0) };
    this.media.set(key, obj);
    const p = fetch(`${this.engine.mediaBase}/${base}${uri}`)
      .then(async (r) => {
        obj.status = r.status;
        obj.bytes = Buffer.from(await r.arrayBuffer());
      })
      .catch((e: unknown) => {
        this.fetchErrors.push(`${key}: ${String(e)}`);
      })
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  async drainFetches(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /** The `llhls.m3u8` of every rendition seen (rendition 0 for a connection without metadata) and `master.m3u8` of each connection. */
  async fetchPlaylists(cids: string[]): Promise<void> {
    for (const cid of cids) {
      const get = async (name: string, path: string): Promise<void> => {
        const r = await fetch(`${this.engine.mediaBase}/${path}`);
        this.playlists.push({ cid, name, status: r.status, text: await r.text() });
      };
      await get("master", `live/${cid}/master.m3u8`);
      const rs = this.renditionBase.get(cid);
      if (rs === undefined) await get("0", `live/${cid}/llhls.m3u8`);
      else for (const [id, base] of rs) await get(id, `${base}llhls.m3u8`);
    }
  }

  /** GET /v1/connections of the control API (once). */
  async captureConnections(controlSecret: string): Promise<void> {
    const r = await fetch(`${this.engine.controlBase}/v1/connections`, { headers: { Authorization: `Bearer ${controlSecret}` } });
    if (r.status !== 200) throw new Error(`GET /v1/connections: ${r.status}`);
    this.connections = (await r.json()) as Msg;
  }

  close(): void {
    this.ended = true;
    this.req?.destroy();
    this.res?.destroy();
  }
}

/** Captures the connection list once, after the first `ready` event of the receiver. `done` resolves true when captured, false when cancelled. */
export function armConnectionList(c: Collector, receiver: Receiver, controlSecret: string): { done: Promise<boolean>; cancel(): void } {
  let stopped = false;
  const done = (async () => {
    while (!stopped && !receiver.events().some((e) => e.type === "ready")) await sleep(5);
    if (stopped) return false;
    await c.captureConnections(controlSecret);
    return true;
  })();
  done.catch(() => undefined); // observed by whoever awaits it
  return { done, cancel: () => void (stopped = true) };
}
