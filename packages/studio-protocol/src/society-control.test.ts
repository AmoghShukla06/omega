import { describe, expect, it } from "vitest";
import { parseStudioSocietyControlRequest } from "./society-control.js";

describe("society control request", () => {
  it.each(["pause", "resume", "stop", "hold", "release"] as const)("accepts %s", (action) => {
    expect(parseStudioSocietyControlRequest({ action })).toEqual({ action });
  });

  it("requires and trims steer notes", () => {
    expect(
      parseStudioSocietyControlRequest({ action: "steer", note: "  check the totals  " }),
    ).toEqual({ action: "steer", note: "check the totals" });
    expect(() => parseStudioSocietyControlRequest({ action: "steer" })).toThrow("requires");
  });

  it("rejects unknown fields and oversized notes", () => {
    expect(() => parseStudioSocietyControlRequest({ action: "hold", actor: "caller" })).toThrow(
      "unknown field",
    );
    expect(() =>
      parseStudioSocietyControlRequest({ action: "steer", note: "x".repeat(2_001) }),
    ).toThrow("limit is 2000");
  });
});
