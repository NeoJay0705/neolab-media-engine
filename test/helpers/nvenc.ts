import { spawnSync } from "node:child_process";
import { GPU_PROBE_ARGS, START_PROBE_TIMEOUT_MS } from "../../src/transcode/probe.js";

/**
 * True when `ffmpeg` on this machine can open an h264_nvenc encoder: one synchronous probe at module load, with the engine's own
 * probe arguments and start check timeout (P11 D7). Tests that need a real GPU skip when it is false.
 */
export const hasNvenc: boolean = spawnSync("ffmpeg", [...GPU_PROBE_ARGS], { timeout: START_PROBE_TIMEOUT_MS, stdio: "ignore" }).status === 0;
