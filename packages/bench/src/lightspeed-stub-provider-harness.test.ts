import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIGHTSPEED_TURNS,
  LIGHTSPEED_WIRE_FORMATS,
  runLightspeedHarness,
} from "./lightspeed-stub-provider-harness.js";

describe("Lightspeed stub-provider harness", () => {
  it("runs a deterministic ten-turn memory-off/on session with tool follow-ups", async () => {
    const report = await runLightspeedHarness();

    expect(report.turns).toBe(DEFAULT_LIGHTSPEED_TURNS);
    expect(report.modelCalls).toBe(0);
    expect(report.arms.map((arm) => arm.memory)).toEqual(["off", "on"]);
    for (const arm of report.arms) {
      expect(arm.totalModelCalls).toBe(DEFAULT_LIGHTSPEED_TURNS * 2);
      expect(arm.callsPerTurn).toEqual(Array(DEFAULT_LIGHTSPEED_TURNS).fill(2));
      expect(arm.turns.every((turn) => turn.sideCalls === 0)).toBe(true);
      expect(arm.calls).toHaveLength(DEFAULT_LIGHTSPEED_TURNS * 2);
      expect(arm.formats.map((format) => format.format)).toEqual([...LIGHTSPEED_WIRE_FORMATS]);
      expect(arm.formats.every((format) => format.requestCount === arm.totalModelCalls)).toBe(true);
    }
  });

  it("reports stable tool bytes and changing memory system bytes", async () => {
    const report = await runLightspeedHarness({ turns: 3 });
    const off = report.arms[0]!;
    const on = report.arms[1]!;

    for (const format of off.formats) {
      expect(format.toolDefinitionsBytesIdentical).toBe(true);
      expect(format.consecutive.every((pair) => pair.toolDefinitionsByteIdentical)).toBe(true);
      expect(format.systemBytesIdentical).toBe(true);
    }
    for (const format of on.formats) {
      expect(format.toolDefinitionsBytesIdentical).toBe(true);
      expect(format.consecutive.every((pair) => pair.toolDefinitionsByteIdentical)).toBe(true);
      expect(format.systemBytesIdentical).toBe(false);
      expect(
        format.consecutive.every(
          (pair) => pair.commonPrefixFraction >= 0 && pair.commonPrefixFraction <= 1,
        ),
      ).toBe(true);
    }
  });

  it("rejects a non-positive turn count", async () => {
    await expect(runLightspeedHarness({ turns: 0 })).rejects.toThrow(/positive integer/);
  });
});
