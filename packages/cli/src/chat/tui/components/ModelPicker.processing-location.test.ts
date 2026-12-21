import { describe, expect, it } from "vitest";
import { modelPickerLocationDetail } from "./ModelPicker.js";

describe("model picker processing location", () => {
  it("formats the active route location beside the current model", () => {
    expect(
      modelPickerLocationDetail({
        source: "endpoint-host",
        label: "endpoint host: gateway.example.test",
        provider: "gateway",
        endpointHost: "gateway.example.test",
      }),
    ).toBe("· endpoint host: gateway.example.test");
  });
});
