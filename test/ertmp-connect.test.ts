import { afterEach, describe, expect, it } from "vitest";
import { decodeAll } from "../src/rtmp/amf0.js";
import { startEngine, waitFor, type Engine } from "./helpers/harness.js";
import { RawRtmpClient } from "./helpers/rtmp-client.js";

/** V1 (design P9 §6, D6, R3.20): E-RTMP signalling on `connect` and in the `_result`. */
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const connectWithConfig = (transcode: Record<string, unknown>): ReturnType<typeof connectWith> => connectWith({}, transcode);

async function connectWith(extra: Record<string, unknown>, transcode?: Record<string, unknown>): Promise<{ engine: Engine; client: RawRtmpClient; result: unknown[]; info: Record<string, unknown> }> {
  const engine = await startEngine({ hookUrl: "http://127.0.0.1:1/hook", ...(transcode === undefined ? {} : { transcode }) });
  cleanups.push(() => engine.stop());
  const client = await RawRtmpClient.connect(engine.port);
  cleanups.push(async () => client.destroy());
  await client.handshake();
  client.sendCommand(0, "connect", 1, { app: "live", tcUrl: "rtmp://127.0.0.1/live", ...extra } as never);
  await waitFor(() => client.messages.some((m) => m.type === 20), 10000, "connect result");
  const result = decodeAll(client.messages.find((m) => m.type === 20)!.payload);
  return { engine, client, result, info: result[3] as Record<string, unknown> };
}

describe("V1: connect with E-RTMP capabilities", () => {
  const caps = (r: unknown[]): Record<string, unknown> => r[2] as Record<string, unknown>;

  it("a plain (legacy) connect: _result keeps fmsVer / capabilities / status and adds the server's E-RTMP support", async () => {
    const { result, info } = await connectWith({});
    expect(result[0]).toBe("_result");
    expect(result[1]).toBe(1);
    expect(info).toMatchObject({ level: "status", code: "NetConnection.Connect.Success", objectEncoding: 0 });
    expect(caps(result)).toMatchObject({
      fmsVer: "FMS/3,0,1,123",
      capabilities: 31,
      capsEx: 6, // ModEx (4) + Multitrack (2)
      videoFourCcInfoMap: { avc1: 4, hvc1: 4, av01: 4 }, // CanForward
      audioFourCcInfoMap: { mp4a: 4 },
    });
    // nothing else is advertised
    expect(Object.keys(caps(result).videoFourCcInfoMap as object).sort()).toEqual(["av01", "avc1", "hvc1"]);
    expect(Object.keys(caps(result).audioFourCcInfoMap as object)).toEqual(["mp4a"]);
  });

  it("with transcode.encoder cpu or gpu the _result adds Opus, fLaC and ac-3 as CanDecode (1); mp4a stays CanForward (4); the video map is unchanged (D6, R3.18)", async () => {
    for (const encoder of ["cpu", "gpu"]) {
      const e = await connectWithConfig({ encoder, maxEncoders: 1 });
      expect(caps(e.result)).toMatchObject({ capsEx: 6, videoFourCcInfoMap: { avc1: 4, hvc1: 4, av01: 4 }, audioFourCcInfoMap: { mp4a: 4, Opus: 1, fLaC: 1, "ac-3": 1 } });
      expect(Object.keys(caps(e.result).audioFourCcInfoMap as object).sort()).toEqual(["Opus", "ac-3", "fLaC", "mp4a"]);
    }
  });

  it("with transcode.encoder none (explicit) the audio map is mp4a only", async () => {
    const e = await connectWithConfig({ encoder: "none" });
    expect(caps(e.result).audioFourCcInfoMap).toEqual({ mp4a: 4 });
  });

  it("fourCcList, videoFourCcInfoMap, audioFourCcInfoMap and capsEx from the client are accepted and ignored (same _result)", async () => {
    const plain = await connectWith({});
    const e = await connectWith({
      fourCcList: ["av01", "vp09", "vp08", "hvc1", "avc1", "ac-3", "ec-3", "Opus", ".mp3", "fLaC", "mp4a", "*"],
      videoFourCcInfoMap: { "*": 4, vp09: 3, av01: 7 },
      audioFourCcInfoMap: { "*": 4, Opus: 3 },
      capsEx: 15,
    });
    expect(e.result[0]).toBe("_result");
    expect(e.info).toMatchObject({ code: "NetConnection.Connect.Success" });
    expect(caps(e.result)).toEqual(caps(plain.result));
    // the connection stays usable
    e.client.sendCommand(0, "createStream", 2, null);
    await waitFor(() => e.client.messages.filter((m) => m.type === 20).length >= 2, 10000, "createStream result");
    expect(e.client.closed).toBe(false);
  });

  it("odd client values (a non-array fourCcList, scalar maps) do not close the connection either", async () => {
    const e = await connectWith({ fourCcList: "av01", videoFourCcInfoMap: 5, audioFourCcInfoMap: null, capsEx: "x" });
    expect(e.info).toMatchObject({ code: "NetConnection.Connect.Success" });
    expect(e.client.closed).toBe(false);
  });
});
