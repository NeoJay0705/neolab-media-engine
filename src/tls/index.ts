import { X509Certificate, createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Config } from "../config/index.js";

/** Certificate and private key, read once at start (design D5). */
export interface TlsMaterial {
  cert: Buffer;
  key: Buffer;
}

export class TlsError extends Error {}

/** Reads and parses one certificate/key pair; throws TlsError when a file is unreadable, unparseable or the pair does not match. */
export function loadTlsMaterial(name: string, paths: { certPath: string; keyPath: string }): TlsMaterial {
  const read = (what: string, path: string): Buffer => {
    try {
      return readFileSync(path);
    } catch (e) {
      throw new TlsError(`${name}: cannot read ${what} file ${path}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
  };
  const cert = read("certPath", paths.certPath);
  const key = read("keyPath", paths.keyPath);
  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(cert);
  } catch {
    throw new TlsError(`${name}: certPath ${paths.certPath} is not a valid certificate`);
  }
  let priv;
  try {
    priv = createPrivateKey(key);
  } catch {
    throw new TlsError(`${name}: keyPath ${paths.keyPath} is not a valid private key`);
  }
  if (!x509.checkPrivateKey(priv)) throw new TlsError(`${name}: keyPath ${paths.keyPath} does not match certPath ${paths.certPath}`);
  return { cert, key };
}

export interface TlsConfigs {
  http?: TlsMaterial;
  rtmps?: TlsMaterial;
}

/** Loads all TLS material the config asks for. */
export function loadAllTls(config: Config): TlsConfigs {
  return {
    ...(config.http.tls === undefined ? {} : { http: loadTlsMaterial("http.tls", config.http.tls) }),
    ...(config.rtmps === undefined ? {} : { rtmps: loadTlsMaterial("rtmps", config.rtmps) }),
  };
}
