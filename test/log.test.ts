import { describe, expect, it } from "vitest";
import { createLogger, type LogLevel } from "../src/log/index.js";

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

  const levels: LogLevel[] = ["debug", "info", "warn", "error"];
  const emit = (log: ReturnType<typeof createLogger>) => {
    for (const l of levels) log[l]("m");
  };
  const seen = (lines: string[]) => lines.map((l) => JSON.parse(l).level);

  it("drops lines below the configured level", () => {
    const lines: string[] = [];
    emit(createLogger((l) => lines.push(l), undefined, "warn"));
    expect(seen(lines)).toEqual(["warn", "error"]);
    const l2: string[] = [];
    const log = createLogger((l) => l2.push(l), undefined, "info");
    log.log("debug", "x");
    log.log("info", "y");
    expect(seen(l2)).toEqual(["info"]);
    const l3: string[] = [];
    emit(createLogger((l) => l3.push(l), undefined, "error"));
    expect(seen(l3)).toEqual(["error"]);
  });

  it("keeps every level by default", () => {
    const lines: string[] = [];
    emit(createLogger((l) => lines.push(l)));
    expect(seen(lines)).toEqual(levels);
  });

  it("child() adds fields; call-site fields override; reserved fields still win; redaction applies", () => {
    const lines: string[] = [];
    const log = createLogger((l) => lines.push(l), () => new Date("2026-01-02T03:04:05.000Z"));
    const child = log.child({ connectionId: "c1", streamId: "s1", secret: "zz" });
    child.info("hi", { streamId: "s2", extra: 1, level: "x" });
    const o = JSON.parse(lines[0]!);
    expect(o).toEqual({ ts: "2026-01-02T03:04:05.000Z", level: "info", msg: "hi", connectionId: "c1", streamId: "s2", extra: 1 });
    expect(lines[0]).not.toContain("zz");
    child.child({ a: 1 }).warn("n");
    expect(JSON.parse(lines[1]!)).toMatchObject({ connectionId: "c1", streamId: "s1", a: 1 });
    log.info("plain");
    expect(JSON.parse(lines[2]!)).not.toHaveProperty("connectionId");
  });

  it("child() inherits the level filter", () => {
    const lines: string[] = [];
    emit(createLogger((l) => lines.push(l), undefined, "warn").child({ k: 1 }));
    expect(seen(lines)).toEqual(["warn", "error"]);
  });
});
