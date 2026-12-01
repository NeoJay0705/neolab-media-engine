import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createObjectStore, DirStore, S3Store, s3Target, signV4, StoreHttpError } from "../src/recording/storage/index.js";
import { encodeKey } from "../src/recording/storage/s3.js";

const OPTS = { contentType: "video/mp4", cacheControl: "public, max-age=31536000, immutable" };

describe("DirStore (P10 D13)", () => {
  const root = mkdtempSync(join(tmpdir(), "dirstore-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("writes <path>/<key> with equal content, creating nested directories", async () => {
    const store = new DirStore(root);
    const a = randomBytes(1000);
    const b = Buffer.from("seg");
    await store.put("rec/live/c1/init-0.mp4", a, OPTS);
    await store.put("rec/live/c1/r2/seg-5.m4s", b, OPTS);
    await store.put("top.json", Buffer.alloc(0), OPTS);
    expect(readFileSync(join(root, "rec/live/c1/init-0.mp4")).equals(a)).toBe(true);
    expect(readFileSync(join(root, "rec/live/c1/r2/seg-5.m4s")).equals(b)).toBe(true);
    expect(statSync(join(root, "top.json")).size).toBe(0);
  });

  it("overwrites an existing object and leaves no temporary file", async () => {
    const store = new DirStore(root);
    await store.put("o/x.bin", Buffer.from("one"), OPTS);
    await store.put("o/x.bin", Buffer.from("two!"), OPTS);
    expect(readFileSync(join(root, "o/x.bin"), "utf8")).toBe("two!");
    expect(readdirSync(join(root, "o"))).toEqual(["x.bin"]);
  });

  it("rejects keys that would leave the directory and writes nothing", async () => {
    const outer = mkdtempSync(join(tmpdir(), "dirstore-out-"));
    try {
      const store = new DirStore(join(outer, "root"));
      for (const key of ["../evil", "a/../../evil", "a/..", "/abs/evil", "", "a//b", "./a", "a/./b", "a\\..\\b", "a\0b", "a/"]) {
        await expect(store.put(key, Buffer.from("x"), OPTS), JSON.stringify(key)).rejects.toThrow(/invalid object key/);
      }
      expect(existsSync(join(outer, "evil"))).toBe(false);
      expect(readdirSync(outer)).toEqual([]);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it("honors an already-aborted signal and writes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirstore-abort-"));
    try {
      const ac = new AbortController();
      ac.abort(new Error("stop"));
      await expect(new DirStore(dir).put("a/b", Buffer.from("x"), { ...OPTS, signal: ac.signal })).rejects.toThrow("stop");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects when the destination cannot be written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dirstore-err-"));
    try {
      symlinkSync(join(dir, "missing-target"), join(dir, "link")); // a dangling link where a directory is needed
      await expect(new DirStore(dir).put("link/x", Buffer.from("x"), OPTS)).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the factory builds a DirStore and an S3Store from the config sections", () => {
    expect(createObjectStore({ type: "dir", path: root, prefix: "" })).toBeInstanceOf(DirStore);
    expect(createObjectStore({ type: "s3", endpoint: "http://127.0.0.1:1", region: "r", bucket: "b", accessKeyId: "k", secretAccessKey: "s", pathStyle: true, prefix: "" })).toBeInstanceOf(S3Store);
  });
});

// ---- SigV4 -----------------------------------------------------------------------------------------------------------------------------

const sha = (s: string | Uint8Array): string => createHash("sha256").update(s).digest("hex");
const hm = (k: string | Buffer, d: string): Buffer => createHmac("sha256", k).update(d).digest();

describe("SigV4 signer", () => {
  it("matches the AWS documented example (S3 'PUT Object', header-based authentication)", () => {
    const body = "Welcome to Amazon S3.";
    const r = signV4({
      method: "PUT",
      path: `/${encodeKey("test$file.text")}`,
      query: "",
      headers: {
        date: "Fri, 24 May 2013 00:00:00 GMT",
        host: "examplebucket.s3.amazonaws.com",
        "x-amz-content-sha256": sha(body),
        "x-amz-date": "20130524T000000Z",
        "x-amz-storage-class": "REDUCED_REDUNDANCY",
      },
      payloadHash: sha(body),
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      service: "s3",
      amzDate: "20130524T000000Z",
    });
    expect(sha(body)).toBe("44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    expect(r.signature).toBe("98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
    expect(r.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd",
    );
  });

  it("URI-encodes each key segment by the SigV4 rules and keeps '/'", () => {
    expect(encodeKey("live/c 1/seg-0.m4s")).toBe("live/c%201/seg-0.m4s");
    expect(encodeKey("a$b&c=d+e,f;g:h@i!j'k(l)m*n~o_p-q.r")).toBe("a%24b%26c%3Dd%2Be%2Cf%3Bg%3Ah%40i%21j%27k%28l%29m%2An~o_p-q.r");
    expect(encodeKey("é/日")).toBe("%C3%A9/%E6%97%A5");
  });
});

describe("s3Target", () => {
  it("path-style: endpoint/bucket/key, Host with the port", () => {
    const t = s3Target("http://127.0.0.1:9000", "bkt", "pre/live/c 1/init-0.mp4", true);
    expect(t).toEqual({ url: "http://127.0.0.1:9000/bkt/pre/live/c%201/init-0.mp4", host: "127.0.0.1:9000", path: "/bkt/pre/live/c%201/init-0.mp4" });
  });

  it("virtual-hosted: bucket.host/key; default ports are dropped; a trailing slash on the endpoint is ignored", () => {
    expect(s3Target("https://s3.eu-west-1.amazonaws.com", "bkt", "live/c1/seg-0.m4s", false)).toEqual({
      url: "https://bkt.s3.eu-west-1.amazonaws.com/live/c1/seg-0.m4s",
      host: "bkt.s3.eu-west-1.amazonaws.com",
      path: "/live/c1/seg-0.m4s",
    });
    expect(s3Target("https://storage.googleapis.com/", "b", "k", false).url).toBe("https://b.storage.googleapis.com/k");
    expect(s3Target("http://minio.local:9000/", "b", "k", true).url).toBe("http://minio.local:9000/b/k");
    // The signed host equals the Host header fetch sends (lowercased by URL parsing).
    const v = s3Target("https://s3.example.com", "MyBucket", "k", false);
    expect(v.host).toBe(new URL(v.url).host);
    expect(v.host).toBe("mybucket.s3.example.com");
  });
});

// ---- S3Store against a local HTTP server -----------------------------------------------------------------------------------------------

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

describe("S3Store (local HTTP server)", () => {
  let server: Server;
  let endpoint: string;
  let seen: Seen[] = [];
  let respond: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => void = (_q, res) => res.writeHead(200).end();

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
        respond(req, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => {
    seen = [];
    respond = (_q, res) => res.writeHead(200).end();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const NOW = new Date("2026-03-04T05:06:07.890Z");
  const creds = { region: "eu-central-1", bucket: "my-bucket", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret/key+1" };
  const store = (pathStyle = true) => new S3Store({ endpoint, ...creds, pathStyle }, () => NOW);

  it("sends one PUT to endpoint/bucket/key with the body, Content-Type, Cache-Control and the SigV4 headers", async () => {
    const body = randomBytes(5000);
    await store().put("pre/live/c 1/seg-7.m4s", body, { contentType: "video/iso.segment", cacheControl: OPTS.cacheControl });
    expect(seen).toHaveLength(1);
    const s = seen[0]!;
    expect(s.method).toBe("PUT");
    expect(s.url).toBe("/my-bucket/pre/live/c%201/seg-7.m4s");
    expect(s.body.equals(body)).toBe(true);
    expect(s.headers["content-type"]).toBe("video/iso.segment");
    expect(s.headers["cache-control"]).toBe(OPTS.cacheControl);
    expect(s.headers["content-length"]).toBe("5000");
    expect(s.headers["x-amz-date"]).toBe("20260304T050607Z");
    expect(s.headers["x-amz-content-sha256"]).toBe(sha(body));
    expect(s.headers.host).toBe(new URL(endpoint).host);
    expect(s.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20260304\/eu-central-1\/s3\/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
  });

  it("the signature equals an independent recomputation from the request as received", async () => {
    const body = Buffer.from("hello object");
    await store().put("a/b$c.txt", body, OPTS);
    const s = seen[0]!;
    const h = s.headers;
    const canonical = [
      "PUT",
      "/my-bucket/a/b%24c.txt",
      "",
      `cache-control:${h["cache-control"]}\ncontent-type:${h["content-type"]}\nhost:${h.host}\nx-amz-content-sha256:${h["x-amz-content-sha256"]}\nx-amz-date:${h["x-amz-date"]}\n`,
      "cache-control;content-type;host;x-amz-content-sha256;x-amz-date",
      sha(s.body),
    ].join("\n");
    const sts = `AWS4-HMAC-SHA256\n20260304T050607Z\n20260304/eu-central-1/s3/aws4_request\n${sha(canonical)}`;
    const key = hm(hm(hm(hm(`AWS4${creds.secretAccessKey}`, "20260304"), "eu-central-1"), "s3"), "aws4_request");
    const want = createHmac("sha256", key).update(sts).digest("hex");
    expect(h.authorization!.endsWith(`Signature=${want}`)).toBe(true);
    // a different secret gives a different signature
    await new S3Store({ endpoint, ...creds, secretAccessKey: "other", pathStyle: true }, () => NOW).put("a/b$c.txt", body, OPTS);
    expect(seen[1]!.headers.authorization).not.toBe(h.authorization);
  });

  it("virtual-hosted style requests bucket.host/key and signs that host", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return new Response(null, { status: 200 });
    });
    await new S3Store({ endpoint: "https://s3.example.com", ...creds, pathStyle: false }, () => NOW).put("pre/live/c1/init-0.mp4", Buffer.from("x"), OPTS);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://my-bucket.s3.example.com/pre/live/c1/init-0.mp4");
    const headers = calls[0]!.init.headers as Record<string, string>;
    const canonical = [
      "PUT",
      "/pre/live/c1/init-0.mp4",
      "",
      `cache-control:${OPTS.cacheControl}\ncontent-type:video/mp4\nhost:my-bucket.s3.example.com\nx-amz-content-sha256:${sha("x")}\nx-amz-date:20260304T050607Z\n`,
      "cache-control;content-type;host;x-amz-content-sha256;x-amz-date",
      sha("x"),
    ].join("\n");
    const key = hm(hm(hm(hm(`AWS4${creds.secretAccessKey}`, "20260304"), "eu-central-1"), "s3"), "aws4_request");
    const want = createHmac("sha256", key).update(`AWS4-HMAC-SHA256\n20260304T050607Z\n20260304/eu-central-1/s3/aws4_request\n${sha(canonical)}`).digest("hex");
    expect(headers.Authorization!.endsWith(`Signature=${want}`)).toBe(true);
    expect(calls[0]!.init.method).toBe("PUT");
  });

  it("rejects on a non-2xx status with the status in the error (403, 500, 307)", async () => {
    for (const status of [403, 500, 307]) {
      respond = (_q, res) => res.writeHead(status, status === 307 ? { location: "http://127.0.0.1:1/x" } : {}).end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
      const err = await store().put("k", Buffer.from("x"), OPTS).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(StoreHttpError);
      expect((err as StoreHttpError).status).toBe(status);
      expect((err as Error).message).toContain(`HTTP ${status}`);
      expect((err as Error).message).not.toContain(creds.secretAccessKey);
    }
  });

  it("accepts any 2xx", async () => {
    respond = (_q, res) => res.writeHead(204).end();
    await expect(store().put("k", Buffer.from("x"), OPTS)).resolves.toBeUndefined();
  });

  it("rejects on a network error", async () => {
    const dead = createServer();
    await new Promise<void>((r) => dead.listen(0, "127.0.0.1", r));
    const port = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));
    await expect(new S3Store({ endpoint: `http://127.0.0.1:${port}`, ...creds, pathStyle: true }).put("k", Buffer.from("x"), OPTS)).rejects.toThrow();
  });

  it("rejects on an already-aborted signal without sending", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(store().put("k", Buffer.from("x"), { ...OPTS, signal: ac.signal })).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it("rejects when the signal aborts while the server does not answer", async () => {
    respond = () => {}; // never answers
    const ac = new AbortController();
    const p = store().put("k", Buffer.from("x"), { ...OPTS, signal: ac.signal });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    ac.abort(new Error("shutdown"));
    await expect(p).rejects.toThrow("shutdown");
  });

  it("rejects on a timeout signal (the recorder's requestTimeoutMs)", async () => {
    respond = () => {};
    const t0 = Date.now();
    const err = await store().put("k", Buffer.from("x"), { ...OPTS, signal: AbortSignal.timeout(150) }).then(() => undefined, (e: unknown) => e);
    expect((err as Error).name).toBe("TimeoutError");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("rejects when the signal aborts while the response body is still open", async () => {
    respond = (_q, res) => {
      res.writeHead(200, { "content-length": "10" });
      res.write("12"); // incomplete body; the connection stays open
    };
    await expect(store().put("k", Buffer.from("x"), { ...OPTS, signal: AbortSignal.timeout(150) })).rejects.toThrow();
  });
});
