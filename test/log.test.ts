import { describe, expect, it } from "vitest";
import { createLogger } from "../src/log/index.js";

describe("logger", () => {
  it("writes one JSON object per line to the injected sink", () => {
    const lines: string[] = [];
    const log = createLogger((l) => lines.push(l), () => new Date("2026-01-02T03:04:05.000Z"));
    log.info("hello", { a: 1, msg: "overridden" });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith("\n")).toBe(true);
    expect(JSON.parse(lines[0]!)).toEqual({ ts: "2026-01-02T03:04:05.000Z", level: "info", msg: "hello", a: 1 });
  });

  it("never writes secret fields", () => {
    const lines: string[] = [];
    const log = createLogger((l) => lines.push(l));
    log.info("publish", { streamKey: "k1", hook: { secret: "s1", hookSecret: "s2" }, connectionId: "c" });
    expect(lines[0]).not.toMatch(/k1|s1|s2/);
    expect(JSON.parse(lines[0]!).connectionId).toBe("c");
  });
});
