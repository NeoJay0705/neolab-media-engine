import type { HookConfig } from "../config/index.js";
import type { LadderEntry } from "../transcode/types.js";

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
  | "hook_denied";

/** `transcode`: the validated ladder (P9 D19), empty when none was requested. `record`: R4.9 (absent = false). */
export type HookResult = { allowed: true; streamId: string; transcode: readonly LadderEntry[]; record: boolean } | { allowed: false; detail: HookDenyDetail };

/** D19 limits. */
const MAX_LADDER = 8;
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** Validates a hook `transcode` list (R4.6, D19); undefined when any form is invalid. */
function parseLadder(v: unknown): LadderEntry[] | undefined {
  if (!Array.isArray(v) || v.length > MAX_LADDER) return undefined;
  const out: LadderEntry[] = [];
  for (const e of v as unknown[]) {
    if (typeof e !== "object" || e === null || Array.isArray(e)) return undefined;
    const { height, bitrate, maxFrameRate } = e as Record<string, unknown>;
    if (!isInt(height, 144, 4320) || height % 2 !== 0 || !isInt(bitrate, 100_000, 50_000_000) || !isInt(maxFrameRate, 1, 120)) return undefined;
    out.push({ height, bitrate, maxFrameRate });
  }
  return out;
}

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
    let transcode: readonly LadderEntry[] = [];
    if (b.transcode !== undefined) {
      const ladder = parseLadder(b.transcode);
      if (ladder === undefined) return deny("hook_invalid");
      transcode = ladder;
    }
    if (b.record !== undefined && typeof b.record !== "boolean") return deny("hook_invalid");
    return { allowed: true, streamId: b.streamId, transcode, record: b.record === true };
  } catch (e) {
    const name = typeof e === "object" && e !== null ? (e as { name?: unknown }).name : undefined;
    return deny(timeout.aborted || name === "TimeoutError" ? "hook_timeout" : "hook_unreachable");
  }
}
