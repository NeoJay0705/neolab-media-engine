import { describe, expect, it } from "vitest";
import { bearerCheck } from "../src/http/bearer.js";

describe("bearerCheck (P7 V2)", () => {
  it("V2: two values: either is accepted; anything else and a missing header are rejected", () => {
    const ok = bearerCheck(["OLD", "NEW"]);
    expect(ok("Bearer OLD")).toBe(true);
    expect(ok("Bearer NEW")).toBe(true);
    expect(ok("Bearer OTHER")).toBe(false);
    expect(ok("Bearer OLDNEW")).toBe(false);
    expect(ok("OLD")).toBe(false);
    expect(ok("bearer OLD")).toBe(false);
    expect(ok("")).toBe(false);
    expect(ok(undefined)).toBe(false);
  });

  it("V2: one value behaves as before", () => {
    const ok = bearerCheck(["S"]);
    expect(ok("Bearer S")).toBe(true);
    expect(ok("Bearer S ")).toBe(false);
    expect(ok("Bearer SS")).toBe(false);
    expect(ok(undefined)).toBe(false);
  });
});
