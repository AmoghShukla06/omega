// omega.capabilities.json's protocol is named only in its documented id shape, and never when it looks like
// a credential (a token in the `<name>/vN` shape).
import { describe, expect, it } from "vitest";
import { parseProjectCapabilities } from "./project-capabilities.js";

function refusal(value: unknown): string {
  try { parseProjectCapabilities(value, "omega.capabilities.json"); } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("expected the capabilities file to be refused");
}

describe("capabilities protocol refusal", () => {
  it.each([
    ["an sk- token in the id shape", "sk-ref1286abcdefghijklmnopqrstuv/v1"],
    ["a long mixed run in the id shape", "ref1286abcdef0123456789abcdef0123/v1"]
  ])("%s is not shown", (_label, protocol) => {
    expect(refusal({ protocol })).not.toContain("ref1286");
  });

  it("guard: a documented protocol id is named", () => {
    expect(refusal({ protocol: "omega-project-capabilities/v9" })).toContain("protocol 'omega-project-capabilities/v9'");
  });
});
