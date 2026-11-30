import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { waitFor } from "./helpers/harness.js";
import { Subscriber } from "./helpers/metadata.js";
import { ADVERTISE, cleanupProcesses, CONTROL_SECRET, dir, METADATA_SECRET, publish, setup, sleep, waitEvent } from "./helpers/process.js";

/** Process-level tests of dist/main.js for P3 (design §8: V6, V7). */

afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(cleanupProcesses);

const BODY = { streamIds: ["stream-p2"] };

describe("V6 metadata credential", () => {
  it("V6: 401 without/with wrong token and with control.secret; metadata.secret does not open the control API; 400, 405, 200 hello; secret not logged; node_up endpoint", async () => {
    const env = await setup();
    const port = env.node.control;

    // Missing and wrong tokens, and the control secret: 401 before the body is read or the method is checked.
    for (const [label, token] of [["no token", undefined], ["wrong token", "wrong-token"], ["control.secret", CONTROL_SECRET], ["metadata.secret + suffix", `${METADATA_SECRET}x`]] as const) {
      const s = await Subscriber.open(port, BODY, token === undefined ? {} : { token });
      await s.waitFor(() => s.closed || s.ended, 5000, "response end");
      expect(s.status, label).toBe(401);
      expect(s.headers["www-authenticate"], label).toBe("Bearer");
      expect(JSON.parse(s.bodyText), label).toEqual({ error: "unauthorized" });
    }
    const wrongMethod = await Subscriber.open(port, "", { method: "GET" });
    await wrongMethod.waitFor(() => wrongMethod.closed, 5000, "response end");
    expect(wrongMethod.status, "GET without token").toBe(401);

    // metadata.secret on the control API.
    const conn = await env.node.api("GET", "/v1/connections", { token: METADATA_SECRET });
    expect(conn.status).toBe(401);
    expect(conn.json).toEqual({ error: "unauthorized" });
    expect((await env.node.api("GET", "/v1/connections")).status).toBe(200);

    // Right token: invalid body -> 400, GET -> 405 with Allow: POST.
    for (const raw of ["{nope", JSON.stringify({}), JSON.stringify({ streamIds: [] }), JSON.stringify({ streamIds: ["a"], shard: { k: 0, n: 1 } })]) {
      const s = await Subscriber.open(port, raw, { token: METADATA_SECRET });
      await s.waitFor(() => s.closed, 5000, "response end");
      expect(s.status, raw).toBe(400);
      expect(JSON.parse(s.bodyText), raw).toEqual({ error: "invalid_body" });
    }
    const get = await Subscriber.open(port, "", { token: METADATA_SECRET, method: "GET" });
    await get.waitFor(() => get.closed, 5000, "response end");
    expect(get.status).toBe(405);
    expect(get.headers["allow"]).toBe("POST");

    // A valid subscription: 200, NDJSON, hello first.
    const sub = await Subscriber.open(port, BODY, { token: METADATA_SECRET });
    expect(sub.status).toBe(200);
    expect(sub.headers["content-type"]).toBe("application/x-ndjson");
    await sub.waitFor(() => sub.snapshotEnded(), 5000, "snapshot_end");
    expect(sub.messages[0]).toMatchObject({ type: "hello", nodeId: "node-p2", bootId: env.node.out()[0]!.bootId });
    expect(sub.messages.map((m) => m.type)).toEqual(["hello", "snapshot_end"]);
    sub.destroy();

    // Body size limits of the subscribe request (4 KiB is only the limit of the other control requests): a valid body of
    // ~9 KiB (350 streamIds) is served; a body above 64 KiB is rejected with 413.
    const bigBody = { streamIds: [...Array.from({ length: 350 }, (_, i) => `stream-big-${String(i).padStart(4, "0")}-${"x".repeat(10)}`), "stream-p2"] };
    const bigText = JSON.stringify(bigBody);
    expect(bigText.length).toBeGreaterThan(8 * 1024);
    expect(bigText.length).toBeLessThan(64 * 1024);
    const bigSub = await Subscriber.open(port, bigText, { token: METADATA_SECRET });
    expect(bigSub.status).toBe(200);
    await bigSub.waitFor(() => bigSub.snapshotEnded(), 5000, "snapshot_end (large body)");
    expect(bigSub.messages[0]).toMatchObject({ type: "hello", nodeId: "node-p2" });
    bigSub.destroy();
    const huge = await Subscriber.open(port, JSON.stringify({ streamIds: ["x".repeat(70 * 1024)] }), { token: METADATA_SECRET });
    await huge.waitFor(() => huge.closed || huge.ended, 5000, "response end");
    expect(huge.status).toBe(413);
    expect(JSON.parse(huge.bodyText)).toEqual({ error: "payload_too_large" });

    // The event receiver got the subscribe URL in node_up.
    const nodeUp = await waitEvent(env, (e) => e.type === "node_up", "node_up event");
    expect((nodeUp.endpoints as { metadata: string }).metadata).toBe(new URL("/v1/metadata/subscribe", ADVERTISE.controlUrl).href);

    env.node.proc.kill("SIGTERM");
    expect(await env.node.exit).toEqual({ code: 0, signal: null });
    expect(env.node.all()).not.toContain(METADATA_SECRET);
    expect(env.node.all()).not.toContain(CONTROL_SECRET);
  }, 60000);
});

describe("V7 signal drain and exit flush", () => {
  it("V7: SIGTERM with a live stream: a new subscriber is served while draining; after the encoder quit both get one closed, the responses end cleanly, then the process exits 0", async () => {
    const env = await setup();
    const { ff, connectionId } = await publish(env);
    const port = env.node.control;
    const open = (): Promise<Subscriber> => Subscriber.open(port, BODY, { token: METADATA_SECRET });

    // Subscriber 1 before the signal.
    const s1 = await open();
    expect(s1.status).toBe(200);
    await s1.waitFor(() => s1.snapshotEnded() && s1.of(connectionId).length > 0, 10000, "stream of subscriber 1");

    env.node.proc.kill("SIGTERM");
    await waitFor(() => (env.node.out().some((l) => l.msg === "engine draining") ? true : undefined), 5000, "engine draining log");
    await sleep(500);
    expect(env.node.exited()).toBe(false);
    expect((await env.node.api("GET", "/health/ready", { token: null })).status).toBe(503);

    // Subscriber 2 during the signal drain: hello, stream of the live connection, snapshot_end.
    const s2 = await open();
    expect(s2.status).toBe(200);
    expect(s2.headers["content-type"]).toBe("application/x-ndjson");
    await s2.waitFor(() => s2.snapshotEnded(), 10000, "snapshot_end of subscriber 2");
    const types2 = s2.messages.map((m) => m.type);
    expect(types2[0]).toBe("hello");
    const streamAt = s2.messages.findIndex((m) => m.type === "stream" && m["connectionId"] === connectionId);
    expect(streamAt).toBeGreaterThan(0);
    expect(streamAt).toBeLessThan(types2.indexOf("snapshot_end"));
    expect(s2.messages[streamAt]).toMatchObject({ streamId: "stream-p2", ended: false });
    // protocol v2: the stream carries the renditions; a single-track publish has just the primary
    expect(s2.messages[0]).toMatchObject({ type: "hello", protocolVersion: 2 });
    const renditions = s2.messages[streamAt]!["renditions"] as Array<Record<string, unknown>>;
    expect(renditions.map((r) => [r["rendition"], r["role"], r["base"]])).toEqual([["0", "source", `live/${connectionId}/`]]);
    expect(s1.ended).toBe(false);
    expect(s2.ended).toBe(false);

    // The encoder quits normally: the stream closes, then the exit flush ends both responses.
    ff.proc.kill("SIGINT");
    for (const s of [s1, s2]) await s.waitFor(() => s.ended, 20000, "response end");
    expect(await env.node.exit).toEqual({ code: 0, signal: null });

    for (const [name, s] of [["subscriber 1", s1], ["subscriber 2", s2]] as const) {
      expect(s.ofType("closed").filter((m) => m["connectionId"] === connectionId), `${name} closed`).toHaveLength(1);
      expect(s.error, `${name} reducer`).toBeUndefined();
      expect(s.resError, `${name} response error`).toBeUndefined();
      expect(s.ended, `${name} ended`).toBe(true);
      // `closed` is the last message of the stream (it arrived before the response ended).
      expect(s.messages[s.messages.length - 1], name).toMatchObject({ type: "closed", connectionId });
      // The response ended before the process exited.
      expect(s.endedAt, `${name} endedAt`).toBeDefined();
      expect(s.endedAt!, `${name} ended before exit`).toBeLessThan(env.node.exitAt()!);
    }
    expect(env.receiver.events().filter((e) => e.type === "closed" && e.connectionId === connectionId)).toHaveLength(1);
    expect(env.node.out().some((l) => l.msg === "engine stopping")).toBe(true);
    expect(env.node.all()).not.toContain(METADATA_SECRET);
  }, 90000);
});
