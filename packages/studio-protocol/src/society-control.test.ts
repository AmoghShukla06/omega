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

  it.each(["pause", "resume", "stop"] as const)("takes the society of a %s", (action) => {
    expect(parseStudioSocietyControlRequest({ action, society: "run:call:2" })).toEqual({
      action,
      society: "run:call:2",
    });
  });

  it("rejects a society that is not a name, and one on a hold or release", () => {
    for (const society of ["", 7, null, "x".repeat(501)]) {
      expect(() => parseStudioSocietyControlRequest({ action: "stop", society })).toThrow(
        "1 to 500 characters",
      );
    }
    for (const action of ["hold", "release"]) {
      expect(() => parseStudioSocietyControlRequest({ action, society: "run:call:2" })).toThrow(
        "takes no society",
      );
    }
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
