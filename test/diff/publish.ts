import { replay, type ReplayItem } from "../helpers/ingest-compat.js";
import { RawRtmpClient } from "../helpers/rtmp-client.js";
import { STREAM_KEY } from "./engine.js";
import type { Speed } from "./params.js";

/** One RTMP publish session driven by the raw client: same tag order and chunk size on every side. */

export const CHUNK_SIZE = 4096;

export type EndMode = "unpublish" | "destroy" | "server";

export interface Session {
  items: ReplayItem[];
  /** Digest handshake (scheme 8) and AMF3 commands, as test/e2e/ingest-compat.test.ts. */
  digest?: boolean;
  /** `unpublish`: FCUnpublish + deleteStream; `destroy`: socket destroy; `server`: wait for the engine to close. */
  end: EndMode;
  /** Wall-clock wait (ms) after the last tag and before the end action, whatever the replay speed (a transcoder outputs what it has). */
  tailMs?: number;
}

export interface SessionHooks {
  /** Awaited after the last tag was sent and before the end action. */
  beforeEnd?: () => Promise<void>;
  /** Called with the client as soon as it exists (to track it). */
  onClient?: (c: RawRtmpClient) => void;
}

export async function runSession(port: number, speed: Speed, s: Session, hooks: SessionHooks = {}): Promise<{ closedByEngine: boolean; sent: number }> {
  const client = await RawRtmpClient.connect(port);
  hooks.onClient?.(client);
  if (s.digest === true) {
    const hs = await client.handshakeDigest(8);
    if (!hs.s1 || !hs.s2 || hs.s1Version === 0) throw new Error(`digest handshake failed: ${JSON.stringify(hs)}`);
    client.amf3Commands = true;
  } else {
    await client.handshake();
  }
  client.setChunkSize(CHUNK_SIZE);
  client.writer.chunkSize = CHUNK_SIZE;
  client.startPublish(STREAM_KEY);
  await client.until(() => client.onStatus() !== undefined || client.closed, "publish status");
  let sent = 0;
  if (!client.closed) {
    try {
      const r = await replay(client, s.items, 1, () => false, speed);
      sent = r.plain + r.aggregates;
    } catch (e) {
      // The engine closed the connection during the replay: expected for the error scenarios.
      if (s.end !== "server") throw e;
    }
  }
  if (!client.closed && s.tailMs !== undefined) await new Promise((r) => setTimeout(r, s.tailMs));
  if (!client.closed) await hooks.beforeEnd?.();
  if (s.end === "unpublish" && !client.closed) {
    client.sendCommand(1, "FCUnpublish", 0, null, STREAM_KEY);
    client.sendCommand(1, "deleteStream", 0, null, 1);
    await client.until(() => client.closed, "close after unpublish", 15000);
  } else if (s.end === "destroy") {
    client.destroy();
  } else if (s.end === "server") {
    await client.until(() => client.closed, "close by the engine", 30000);
    return { closedByEngine: true, sent };
  }
  return { closedByEngine: client.closed, sent };
}
