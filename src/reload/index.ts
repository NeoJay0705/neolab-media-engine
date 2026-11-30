import tls from "node:tls";
import { ConfigError, loadConfig, type Config } from "../config/index.js";
import type { HttpServer } from "../http/server.js";
import type { Logger } from "../log/index.js";
import type { RtmpServer } from "../rtmp/server.js";
import { TlsError, loadTlsMaterial, type TlsMaterial } from "../tls/index.js";
import { Credentials, snapshotOf } from "./credentials.js";

/*
 * Configuration reload (P7 design D5-D10). Order: D7 validate everything (nothing is applied on any error) -> D6
 * compare the non-reloadable keys -> D8 apply in one synchronous step -> D9 log -> D10 count.
 */

export interface ReloadDeps {
  /** The configuration the engine was started with. */
  config: Config;
  credentials: Credentials;
  http: Pick<HttpServer, "setTls">;
  rtmp: Pick<RtmpServer, "setSecureContext">;
  logger: Logger;
  /** Called once per reload with its result (the D10 metric); absent when metrics are disabled. */
  onResult?: (result: "success" | "failure") => void;
  /** Config file loader; default `loadConfig` (replaceable in tests). */
  load?: (path: string) => Config;
}

export type ReloadResult = { ok: true; ignored: readonly string[] } | { ok: false; error: string };

export interface Reloader {
  /** Never throws. Runs synchronously (file reads included), so two reloads never overlap (D1). */
  reload(path: string): ReloadResult;
  /** What is actually running: the start config with the reloadable keys of every successful reload applied. */
  running(): Config;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Leaf paths of a parsed config; arrays are leaves. */
function flatten(v: unknown, prefix: string, out: Map<string, string>): void {
  if (isObj(v)) {
    for (const [k, x] of Object.entries(v)) flatten(x, prefix === "" ? k : `${prefix}.${k}`, out);
  } else out.set(prefix, JSON.stringify(v));
}

/** D5 keys, compared by neither D6 nor listed. Presence changes of the three optional blocks are handled apart. */
const RELOADABLE = new Set(["hook.secret", "control.secret", "metadata.secret", "http.shieldSecret", "http.tls.certPath", "http.tls.keyPath", "rtmps.certPath", "rtmps.keyPath"]);

/** D6: key paths (names only) of the non-reloadable differences between the running and the new config. */
export function ignoredKeys(running: Config, next: Config): string[] {
  const a = new Map<string, string>();
  const b = new Map<string, string>();
  flatten(running, "", a);
  flatten(next, "", b);
  const presence: string[] = [];
  const skipPrefix: string[] = [];
  const check = (name: string, was: boolean, now: boolean): void => {
    if (was !== now) {
      presence.push(name);
      skipPrefix.push(`${name}.`);
    }
  };
  check("rtmps", running.rtmps !== undefined, next.rtmps !== undefined);
  check("http.tls", running.http.tls !== undefined, next.http.tls !== undefined);
  if ((running.http.shieldSecret !== undefined) !== (next.http.shieldSecret !== undefined)) presence.push("http.shieldSecret");
  const out = new Set<string>(presence);
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if (RELOADABLE.has(k) || skipPrefix.some((p) => k.startsWith(p)) || a.get(k) === b.get(k)) continue;
    out.add(k);
  }
  return [...out].sort();
}

/** What a reload prepared in D7 for one TLS listener. */
interface Prepared {
  material: TlsMaterial;
  context: tls.SecureContext;
}

function prepareTls(name: string, paths: { certPath: string; keyPath: string }): Prepared {
  const material = loadTlsMaterial(name, paths);
  try {
    return { material, context: tls.createSecureContext({ cert: material.cert, key: material.key }) };
  } catch {
    throw new TlsError(`${name}: certificate and key could not be loaded into a TLS context`);
  }
}

export function createReloader(deps: ReloadDeps): Reloader {
  const { credentials, logger } = deps;
  const load = deps.load ?? loadConfig;
  let running = deps.config;

  const fail = (error: string): ReloadResult => {
    logger.warn("config reload failed", { error });
    deps.onResult?.("failure");
    return { ok: false, error };
  };

  return {
    running: () => running,
    reload(path) {
      let next: Config;
      let httpTls: Prepared | undefined;
      let rtmpsTls: Prepared | undefined;
      try {
        // D7: full validation as at start, then the TLS material of the listeners whose block is in both configs.
        next = load(path);
        if (running.http.tls !== undefined && next.http.tls !== undefined) httpTls = prepareTls("http.tls", next.http.tls);
        if (running.rtmps !== undefined && next.rtmps !== undefined) rtmpsTls = prepareTls("rtmps", next.rtmps);
      } catch (e) {
        // Only ConfigError / TlsError messages (key names, paths, error codes) are logged; anything else by class name.
        return fail(e instanceof ConfigError || e instanceof TlsError ? e.message : `unexpected error: ${e instanceof Error ? e.name : "unknown"}`);
      }

      // D6
      const ignored = ignoredKeys(running, next);

      // D8: nothing below can fail on input (contexts exist); the TLS swaps come first so an unexpected throw leaves the credentials unchanged.
      const shieldBoth = running.http.shieldSecret !== undefined && next.http.shieldSecret !== undefined;
      try {
        if (httpTls !== undefined) deps.http.setTls(httpTls.material);
        if (rtmpsTls !== undefined) deps.rtmp.setSecureContext(rtmpsTls.context);
      } catch (e) {
        return fail(`TLS replacement failed: ${e instanceof Error ? e.name : "unknown"}`);
      }
      const snap = snapshotOf(next);
      const shieldSecrets = shieldBoth ? snap.shieldSecrets : credentials.current.shieldSecrets; // the check's state never changes (D5)
      credentials.replace({
        hookSecret: snap.hookSecret,
        controlSecrets: snap.controlSecrets,
        metadataSecrets: snap.metadataSecrets,
        ...(shieldSecrets === undefined ? {} : { shieldSecrets }),
      });

      // The running config: the reloadable keys of the new config, every other key (and every presence) as running.
      running = Object.freeze({
        ...running,
        hook: Object.freeze({ ...running.hook, secret: next.hook.secret }),
        control: Object.freeze({ ...running.control, secret: next.control.secret }),
        metadata: Object.freeze({ ...running.metadata, secret: next.metadata.secret }),
        http: Object.freeze({
          ...running.http,
          ...(shieldBoth ? { shieldSecret: next.http.shieldSecret } : {}),
          ...(httpTls !== undefined && next.http.tls !== undefined ? { tls: next.http.tls } : {}),
        }),
        ...(rtmpsTls !== undefined && running.rtmps !== undefined && next.rtmps !== undefined
          ? { rtmps: Object.freeze({ ...running.rtmps, certPath: next.rtmps.certPath, keyPath: next.rtmps.keyPath }) }
          : {}),
      });

      // D9, D10
      logger.log(ignored.length === 0 ? "info" : "warn", "config reloaded", { result: "success", ignored });
      deps.onResult?.("success");
      return { ok: true, ignored };
    },
  };
}
