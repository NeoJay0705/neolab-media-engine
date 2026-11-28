import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const run = (...args: string[]) => spawnSync("node", ["dist/main.js", ...args], { encoding: "utf8" });
const dir = mkdtempSync(join(tmpdir(), "main-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("main", () => {
  it("exits 1 with the problem on stderr for an invalid config", () => {
    const p = join(dir, "bad.json");
    writeFileSync(p, JSON.stringify({ nodeId: "n", hook: { url: "http://x", secret: "s" }, rtmp: { port: 70000 } }));
    const r = run("--config", p);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("rtmp.port");
    expect(r.stdout).toBe("");
  });

  it("exits 1 when --config is missing", () => {
    const r = run();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--config");
  });

  it("two starts log different bootIds and exit 0", () => {
    const ids = [run("--config", "config.example.json"), run("--config", "config.example.json")].map((r) => {
      expect(r.status).toBe(0);
      const o = JSON.parse(r.stdout.trim());
      expect(o).toMatchObject({ level: "info", msg: "engine starting", nodeId: "node-1" });
      return o.bootId as string;
    });
    expect(ids[0]).not.toBe(ids[1]);
  });
});
