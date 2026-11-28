import type { HookConfig } from "../config/index.js";

export interface HookRequest {
  connectionId: string;
  nodeId: string;
  bootId: string;
  app: string;
  streamKey: string;
  remoteAddress: string;
}

export type HookDenyDetail =
  | "hook_unreachable"
  | "hook_timeout"
  | "hook_status"
  | "hook_invalid"
  | "hook_denied"
  | "transcode_unsupported";

export type HookResult = { allowed: true; streamId: string } | { allowed: false; detail: HookDenyDetail };

const deny = (detail: HookDenyDetail): HookResult => ({ allowed: false, detail });

/**
 * Asks the backend whether a publish is admitted. Never throws, never retries, never caches.
 * `signal` (optional) additionally aborts the call, e.g. when the RTMP connection is gone.
 */
export async function callHook(cfg: HookConfig, req: HookRequest, signal?: AbortSignal): Promise<HookResult> {
  const timeout = AbortSignal.timeout(cfg.timeoutMs);
  const sig = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
  try {
    const res = await fetch(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.secret}` },
      body: JSON.stringify({
        connectionId: req.connectionId,
        nodeId: req.nodeId,
        bootId: req.bootId,
        app: req.app,
        streamKey: req.streamKey,
        remoteAddress: req.remoteAddress,
      }),
      redirect: "manual", // never forward the bearer secret to a redirect target
      signal: sig,
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      return deny("hook_status");
    }
    const text = await res.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return deny("hook_invalid");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return deny("hook_invalid");
    const b = body as Record<string, unknown>;
    if (b.allow === false) return deny("hook_denied");
    if (b.allow !== true) return deny("hook_invalid");
    if (typeof b.streamId !== "string" || b.streamId === "") return deny("hook_invalid");
    if (b.transcode !== undefined) {
      if (!Array.isArray(b.transcode)) return deny("hook_invalid");
      if (b.transcode.length > 0) return deny("transcode_unsupported");
    }
    return { allowed: true, streamId: b.streamId };
  } catch (e) {
    const name = typeof e === "object" && e !== null ? (e as { name?: unknown }).name : undefined;
    return deny(timeout.aborted || name === "TimeoutError" ? "hook_timeout" : "hook_unreachable");
  }
}
