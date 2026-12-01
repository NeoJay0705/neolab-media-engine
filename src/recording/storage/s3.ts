import { createHash, createHmac } from "node:crypto";
import { StoreHttpError, type ObjectStore, type PutOptions } from "./types.js";

export interface S3Options {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly pathStyle: boolean;
}

const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Uint8Array, data: string): Buffer => createHmac("sha256", key).update(data).digest();

/** SigV4 URI encoding of one path segment: everything but A-Z a-z 0-9 - _ . ~ is %XX (upper-case hex). */
export function encodeSegment(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Encodes each "/"-separated segment, keeps the "/". */
export const encodeKey = (key: string): string => key.split("/").map(encodeSegment).join("/");

export interface S3Target {
  /** Request URL (already encoded). */
  readonly url: string;
  /** Value of the Host header (with a non-default port). */
  readonly host: string;
  /** Canonical URI: the encoded path of the URL. */
  readonly path: string;
}

/** Path-style `endpoint/bucket/key` or virtual-hosted `bucket.host/key`. */
export function s3Target(endpoint: string, bucket: string, key: string, pathStyle: boolean): S3Target {
  const e = new URL(endpoint);
  const base = e.pathname.replace(/\/+$/, "");
  const path = pathStyle ? `${base}/${encodeSegment(bucket)}/${encodeKey(key)}` : `${base}/${encodeKey(key)}`;
  // Lowercased like the Host header fetch sends (WHATWG URL), so the signed host matches.
  const host = pathStyle ? e.host : `${bucket.toLowerCase()}.${e.host}`;
  return { url: `${e.protocol}//${host}${path}`, host, path };
}

export interface SigV4Input {
  readonly method: string;
  /** Canonical (already encoded) URI. */
  readonly path: string;
  /** Canonical query string (no leading "?"). */
  readonly query: string;
  /** Headers to sign, names in lower case, values trimmed. Must include host. */
  readonly headers: Readonly<Record<string, string>>;
  /** Hex SHA-256 of the body (the x-amz-content-sha256 value). */
  readonly payloadHash: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly service: string;
  /** `YYYYMMDDTHHMMSSZ`. */
  readonly amzDate: string;
}

/** AWS Signature Version 4, header-based (the `Authorization` value). */
export function signV4(i: SigV4Input): { authorization: string; signature: string; signedHeaders: string } {
  const names = Object.keys(i.headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${i.headers[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [i.method, i.path, i.query, canonicalHeaders, signedHeaders, i.payloadHash].join("\n");
  const day = i.amzDate.slice(0, 8);
  const scope = `${day}/${i.region}/${i.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", i.amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${i.secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, i.region), i.service), "aws4_request");
  const signature = hmac(kSigning, stringToSign).toString("hex");
  return { authorization: `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`, signature, signedHeaders };
}

export const amzDateOf = (d: Date): string => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** P10 D12: one signed PUT per object (S3, GCS with HMAC keys). */
export class S3Store implements ObjectStore {
  constructor(
    private readonly o: S3Options,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async put(key: string, body: Buffer, opts: PutOptions): Promise<void> {
    opts.signal?.throwIfAborted();
    const t = s3Target(this.o.endpoint, this.o.bucket, key, this.o.pathStyle);
    const payloadHash = sha256Hex(body);
    const amzDate = amzDateOf(this.now());
    const signed = {
      "cache-control": opts.cacheControl,
      "content-type": opts.contentType,
      host: t.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    const { authorization } = signV4({
      method: "PUT",
      path: t.path,
      query: "",
      headers: signed,
      payloadHash,
      accessKeyId: this.o.accessKeyId,
      secretAccessKey: this.o.secretAccessKey,
      region: this.o.region,
      service: "s3",
      amzDate,
    });
    const res = await fetch(t.url, {
      method: "PUT",
      headers: {
        "Cache-Control": opts.cacheControl,
        "Content-Type": opts.contentType,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDate,
        Authorization: authorization,
      },
      body: body as unknown as Uint8Array<ArrayBuffer>, // Buffer is a Uint8Array; the DOM typing does not accept ArrayBufferLike
      redirect: "manual",
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    });
    // Always read the body so the connection is released; the error text never contains credentials.
    const text = await res.text();
    if (res.status < 200 || res.status > 299) {
      throw new StoreHttpError(`S3 PUT ${key} failed: HTTP ${res.status}${text === "" ? "" : ` ${text.slice(0, 200)}`}`, res.status);
    }
  }
}
