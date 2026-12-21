import { describe, expect, it } from "vitest";
import {
  parseToolArgumentValidators,
  validateToolArguments,
  type ToolArgumentValidator,
} from "./tool-argument-validators.js";
import { parseManagedSettingsObject } from "./managed-settings.js";
import { pickChatConfig } from "./config.js";

describe("tool argument validators", () => {
  it("rejects a numeric range violation and accepts a valid value", () => {
    const parsed = parseToolArgumentValidators({
      deploy: {
        type: "object",
        properties: { replicas: { type: "integer", minimum: 1, maximum: 10 } },
        required: ["replicas"],
      },
    });
    expect(parsed.errors).toEqual([]);
    expect(validateToolArguments("deploy", { replicas: 11 }, parsed.validators)).toEqual({
      rule: "toolValidators.deploy",
      reason: "arguments.replicas must be at most 10.",
    });
    expect(validateToolArguments("deploy", { replicas: 10 }, parsed.validators)).toBeUndefined();
  });

  it("supports enum, regex, path glob, and tool patterns", () => {
    const parsed = parseToolArgumentValidators({
      "transfer*": {
        type: "object",
        properties: {
          amount: { type: "number", maximum: 1000 },
          currency: { enum: ["USD", "EUR"] },
          destination: { type: "string", pattern: "^acct_[a-z0-9]+$", pathGlob: "acct_*" },
        },
      },
    });
    expect(parsed.errors).toEqual([]);
    const failure = validateToolArguments(
      "transfer_funds",
      {
        amount: 1,
        currency: "GBP",
        destination: "acct_ok",
      },
      parsed.validators,
    );
    expect(failure?.reason).toContain("arguments.currency must be one of");
  });

  it("loads the same validators from managed and project settings", () => {
    const managed = parseManagedSettingsObject({
      toolValidators: { deploy: { properties: { replicas: { maximum: 10 } } } },
    });
    expect(managed.errors).toEqual([]);
    expect(managed.settings.toolValidators).toHaveLength(1);
    expect(
      pickChatConfig({ toolValidators: { deploy: { properties: { replicas: { maximum: 10 } } } } })
        .toolValidators,
    ).toHaveLength(1);
  });

  it("combines validators as fail-closed rules and rejects malformed schemas", () => {
    const first: ToolArgumentValidator = {
      toolPattern: "deploy",
      schema: { type: "object", properties: { replicas: { type: "number", maximum: 10 } } },
      rule: "toolValidators.deploy",
    };
    expect(validateToolArguments("deploy", { replicas: 11 }, [first])).toBeDefined();
    expect(
      parseToolArgumentValidators({ deploy: { properties: "not-an-object" } }).errors,
    ).toHaveLength(1);
  });
});
