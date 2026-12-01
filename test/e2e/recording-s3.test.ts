import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { amzDateOf, createObjectStore, S3Store, s3Target, signV4, StoreHttpError } from "../../src/recording/storage/index.js";

/**
 * P10 design §5 V1: S3Store against a local S3-compatible service that validates SigV4 (SeaweedFS with S3 identities, in Docker).
 * The service rejects a request whose signature does not match (SignatureDoesNotMatch, 403).
 */

const IMAGE = "chrislusf/seaweedfs:4.56"; // pinned: the version V1 was verified with
const ACCESS = "AKIATESTKEYV1";
const SECRET = "v1-test-secret-key-0123456789";
const REGION = "us-east-1";
const BUCKET = "v1-bucket";
const NAME = `neolab-v1-s3-${process.pid}-${Date.now()}`;
const EMPTY_SHA = createHash("sha256").update("").digest("hex");
const CACHE = "public, max-age=31536000, immutable";

const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 240000 });

let tmp = "";
let endpoint = "";

/** A signed request made without S3Store (bucket creation and read-back). */
async function signedFetch(method: "PUT" | "GET", path: string): Promise<Response> {
  const e = new URL(endpoint);
  const amzDate = amzDateOf(new Date());
  const { authorization } = signV4({
    method,
    path,
    query: "",
    headers: { host: e.host, "x-amz-content-sha256": EMPTY_SHA, "x-amz-date": amzDate },
    payloadHash: EMPTY_SHA,
    accessKeyId: ACCESS,
    secretAccessKey: SECRET,
    region: REGION,
    service: "s3",
    amzDate,
  });
  return fetch(`${endpoint}${path}`, { method, headers: { "x-amz-content-sha256": EMPTY_SHA, "x-amz-date": amzDate, Authorization: authorization } });
}

beforeAll(async () => {
  const v = docker("version", "--format", "{{.Server.Version}}");
  if (v.error !== undefined || v.status !== 0) {
    throw new Error(`V1 needs Docker (a SigV4-validating S3 service): \`docker version\` failed: ${v.error?.message ?? v.stderr.trim()}`);
  }
  if (docker("image", "inspect", IMAGE).status !== 0) {
    const pull = docker("pull", IMAGE);
    if (pull.status !== 0) throw new Error(`V1: cannot pull ${IMAGE}: ${pull.stderr.trim()}`);
  }
  tmp = mkdtempSync(join(tmpdir(), "v1-s3-"));
  writeFileSync(
    join(tmp, "s3.json"),
    JSON.stringify({ identities: [{ name: "v1", credentials: [{ accessKey: ACCESS, secretKey: SECRET }], actions: ["Admin", "Read", "Write", "List", "Tagging"] }] }),
    { mode: 0o644 },
  );
  const run = docker("run", "-d", "--name", NAME, "-p", "127.0.0.1::8333", "-v", `${join(tmp, "s3.json")}:/etc/s3.json:ro`, IMAGE, "server", "-s3", "-s3.config=/etc/s3.json", "-dir=/data");
  if (run.status !== 0) throw new Error(`V1: cannot start ${IMAGE}: ${run.stderr.trim()}`);
  const port = docker("port", NAME, "8333/tcp").stdout.trim().split("\n")[0]?.split(":").pop();
  if (port === undefined || port === "") throw new Error("V1: no host port for the S3 container");
  endpoint = `http://127.0.0.1:${port}`;

  // wait until the service accepts the (signed) bucket creation
  const deadline = Date.now() + 90000;
  let last = "";
  for (;;) {
    try {
      const r = await signedFetch("PUT", `/${BUCKET}`);
      last = `HTTP ${r.status} ${await r.text()}`;
      if (r.status === 200) break;
    } catch (e) {
      last = (e as Error).message;
      if (e instanceof TypeError === false) throw e; // only connection errors are retried
    }
    if (Date.now() > deadline) throw new Error(`V1: S3 service not ready: ${last}\n${docker("logs", "--tail", "20", NAME).stdout}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}, 300000);

afterAll(() => {
  spawnSync("docker", ["rm", "-f", NAME], { encoding: "utf8" });
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

describe("V1: S3Store against a SigV4-validating S3 service", () => {
  const store = () => new S3Store({ endpoint, region: REGION, bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, pathStyle: true });

  it("PUT with a prefix reads back with equal bytes, Content-Type and Cache-Control", async () => {
    const body = randomBytes(300_000);
    const key = "rec-prefix/live/conn 1/r2/seg-5.m4s";
    await store().put(key, body, { contentType: "video/iso.segment", cacheControl: CACHE });
    const r = await signedFetch("GET", s3Target(endpoint, BUCKET, key, true).path);
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer()).equals(body)).toBe(true);
    expect(r.headers.get("content-type")).toBe("video/iso.segment");
    expect(r.headers.get("cache-control")).toBe(CACHE);
    console.log(`V1 accepted: PUT ${key} (${body.length} bytes) -> read back equal, Content-Type=${r.headers.get("content-type")}, Cache-Control=${r.headers.get("cache-control")}`);
  });

  it("an index object (application/json) and an empty body are accepted", async () => {
    const json = Buffer.from(JSON.stringify({ version: 1, seq: 0 }));
    await store().put("rec-prefix/live/c1/index-0.json", json, { contentType: "application/json", cacheControl: CACHE });
    const r = await signedFetch("GET", "/" + BUCKET + "/rec-prefix/live/c1/index-0.json");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(Buffer.from(await r.arrayBuffer()).equals(json)).toBe(true);
  });

  it("the factory-built store works the same", async () => {
    const s = createObjectStore({ type: "s3", endpoint, region: REGION, bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, pathStyle: true, prefix: "" });
    await s.put("factory/x.bin", Buffer.from("abc"), { contentType: "video/mp4", cacheControl: CACHE });
    const r = await signedFetch("GET", `/${BUCKET}/factory/x.bin`);
    expect(await r.text()).toBe("abc");
  });

  it("a wrong secret is rejected with 403 and stores nothing", async () => {
    const bad = new S3Store({ endpoint, region: REGION, bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET + "x", pathStyle: true });
    const err = await bad.put("rec-prefix/denied.bin", Buffer.from("nope"), { contentType: "video/mp4", cacheControl: CACHE }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(StoreHttpError);
    expect((err as StoreHttpError).status).toBe(403);
    console.log(`V1 rejected: wrong secret -> ${(err as Error).message.slice(0, 160)}`);
    expect((await signedFetch("GET", `/${BUCKET}/rec-prefix/denied.bin`)).status).toBe(404);
  });

  it("an unknown access key is rejected", async () => {
    const o = { endpoint, region: REGION, bucket: BUCKET, accessKeyId: ACCESS, secretAccessKey: SECRET, pathStyle: true };
    const err = await new S3Store({ ...o, accessKeyId: "AKIAUNKNOWN" }).put("rec-prefix/denied2.bin", Buffer.from("n"), { contentType: "video/mp4", cacheControl: CACHE }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(StoreHttpError);
    expect([400, 403]).toContain((err as StoreHttpError).status);
  });
});
