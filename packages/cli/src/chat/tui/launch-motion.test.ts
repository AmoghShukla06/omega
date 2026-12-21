import { describe, expect, it } from "vitest";
import { launchMotionOverride, REDUCED_MOTION_ENV } from "./motion.js";

describe("launchMotionOverride — a still TUI where animation is noise or unwanted", () => {
  it("OMEGA_REDUCED_MOTION set to anything but an off word starts the session still", () => {
    for (const value of ["1", "true", "yes", "on", "reduce"]) {
      expect(launchMotionOverride({ [REDUCED_MOTION_ENV]: value }, true)).toBe("off");
    }
    for (const value of ["", "0", "false", "no", "off", " OFF "]) {
      expect(launchMotionOverride({ [REDUCED_MOTION_ENV]: value }, true)).toBeUndefined();
    }
  });

  it("a stdout that is not a terminal (a pipe, a log, CI) starts still; a terminal keeps the saved /motion", () => {
    expect(launchMotionOverride({}, false)).toBe("off");
    expect(launchMotionOverride({}, true)).toBeUndefined();
  });
});
