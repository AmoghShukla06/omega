import { describe, expect, it } from "vitest";
import { defineHarness, toManagedAgentSpec, HarnessSdkError } from "./harness-os/sdk/index.js";

describe("explicit sandbox choice in harness SDK", () => {
  it("rejects defineHarness when sandbox is omitted, naming the exact option to add", () => {
    let caught: unknown;
    try {
      defineHarness({ name: "no-sandbox-choice" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HarnessSdkError);
    expect((caught as HarnessSdkError).code).toBe("invalid_config");
    expect((caught as Error).message).toContain('sandbox: "container"');
    expect((caught as Error).message).toContain('sandbox: "local"');
  });

  it("rejects toManagedAgentSpec when sandboxKind is omitted, naming the exact option to add", () => {
    let caught: unknown;
    try {
      toManagedAgentSpec(
        {
          id: "demo-proc",
          name: "Demo Process",
          purpose: "Test explicit sandbox requirement",
          main: async () => ({ status: "completed", output: "ok" }),
        },
        { accountId: "acct-1" },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HarnessSdkError);
    expect((caught as HarnessSdkError).code).toBe("invalid_config");
    expect((caught as Error).message).toContain('sandboxKind: "container"');
    expect((caught as Error).message).toContain('sandboxKind: "local"');
  });
});
