import { resolve } from "node:path";

/** Parameters of the differential suite (environment). See test/diff/README in the header of diff.suite.ts. */

export type Speed = 1 | "max";

function speed(name: string): Speed {
  const v = process.env[name];
  if (v === undefined || v === "" || v === "1") return 1;
  if (v === "max") return "max";
  throw new Error(`${name} must be 1 or max, got ${v}`);
}

function configB(): Record<string, unknown> {
  const v = process.env.DIFF_CONFIG_B;
  if (v === undefined || v === "") return {};
  const j: unknown = JSON.parse(v);
  if (typeof j !== "object" || j === null || Array.isArray(j)) throw new Error("DIFF_CONFIG_B must be a JSON object");
  return j as Record<string, unknown>;
}

/** DIFF_LADDER_B: JSON array replacing the hook ladder of engine B in the transcoded scenarios (negative controls). */
function ladderB(): unknown[] | undefined {
  const v = process.env.DIFF_LADDER_B;
  if (v === undefined || v === "") return undefined;
  const j: unknown = JSON.parse(v);
  if (!Array.isArray(j)) throw new Error("DIFF_LADDER_B must be a JSON array");
  return j;
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");

export const PARAMS = {
  /** Executable of each engine; undefined = the Node engine (`node dist/main.js`). */
  binA: process.env.DIFF_ENGINE_A || undefined,
  binB: process.env.DIFF_ENGINE_B || undefined,
  speedA: speed("DIFF_SPEED_A"),
  speedB: speed("DIFF_SPEED_B"),
  /** Merged (deeply) over engine B's config only. */
  configB: configB(),
  /** Replaces the hook ladder for engine B only (transcoded scenarios); undefined = the scenario's ladder. */
  ladderB: ladderB(),
  out: resolve(process.env.DIFF_OUT || `.tmp/diff/${stamp}`),
  /** Comma-separated scenario ids to run (default: all). */
  only: (process.env.DIFF_SCENARIOS ?? "").split(",").map((s) => s.trim()).filter((s) => s !== ""),
};
