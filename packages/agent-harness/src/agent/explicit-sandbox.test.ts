import { describe, expect, it } from "vitest";
import { HarnessSdkError } from "@omega/core/harness-os-sdk";
import { createHarnessAgent } from "./create-harness-agent.js";

describe("createHarnessAgent explicit sandbox choice", () => {
  it("refuses silent local execution when sandboxKind, sandboxFor, and dedicatedTaskContainer are all omitted", () => {
    let caught: unknown;
    try {
      createHarnessAgent({ model: "echo" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HarnessSdkError);
    expect((caught as HarnessSdkError).code).toBe("invalid_config");
    expect((caught as Error).message).toContain('sandboxKind: "container"');
    expect((caught as Error).message).toContain('sandboxKind: "local"');
  });

  it("rejects invalid sandboxKind values with HarnessSdkError(invalid_config)", () => {
    expect(() => createHarnessAgent({ model: "echo", sandboxKind: "bogus" as never })).toThrow(
      HarnessSdkError,
    );
  });

  it("accepts explicit sandboxKind: 'local' and sandboxKind: 'container'", () => {
    expect(createHarnessAgent({ model: "echo", sandboxKind: "local" }).modelId).toBe("echo");
    expect(createHarnessAgent({ model: "echo", sandboxKind: "container" }).modelId).toBe("echo");
  });
});
