// a model call must not walk the whole environment through the credential-name check, with or without a
// registered secret source (the CLI always registers one), and the cheaper collection must mask exactly what a full
// collection masks, on the very next call after any change.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./secret-redaction.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./secret-redaction.js")>();
  return { ...actual, isSensitiveSecretFieldName: vi.fn(actual.isSensitiveSecretFieldName) };
});

import { isSensitiveSecretFieldName, REDACTED_PLACEHOLDER } from "./secret-redaction.js";
import {
  maskModelRequestForProvider,
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests,
} from "./provider-secret-mask.js";
import type { Message, ModelRequest } from "./types.js";

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = process.env;
  process.env = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/key|token|secret|pass|auth|cred/i.test(key)) delete process.env[key];
  }
  resetKnownSecretValuesSourcesForTests();
});

afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
  process.env = savedEnv;
});

function request(system: string): ModelRequest {
  return {
    agent: {
      id: "collect-agent",
      name: "collect-agent",
      instructions: "Be concise.",
      model: "openai:standin",
    },
    messages: [
      { role: "system", content: system } as Message,
      { role: "user", content: "hello" } as Message,
    ],
    tools: [],
    modalities: ["text"],
  };
}

function systemText(masked: ModelRequest): string {
  const content = masked.messages[0]?.content;
  return typeof content === "string" ? content : JSON.stringify(content);
}

describe("provider dispatch secret collection", () => {
  it("does not classify the environment's names again on each model call while a source is registered", () => {
    process.env.OME2437_FIRST_API_KEY = "env-secret-value-aaaaaaaaaaaa";
    registerKnownSecretValuesSource(() => ["source-secret-value-bbbbbbbbbbbb"]);
    const first = maskModelRequestForProvider(
      request("env-secret-value-aaaaaaaaaaaa and source-secret-value-bbbbbbbbbbbb"),
    );
    expect(systemText(first)).not.toContain("env-secret-value-aaaaaaaaaaaa");
    expect(systemText(first)).not.toContain("source-secret-value-bbbbbbbbbbbb");
    expect(systemText(first)).toContain(REDACTED_PLACEHOLDER);

    vi.mocked(isSensitiveSecretFieldName).mockClear();
    for (let call = 0; call < 25; call += 1) {
      const masked = maskModelRequestForProvider(
        request("env-secret-value-aaaaaaaaaaaa and source-secret-value-bbbbbbbbbbbb"),
      );
      expect(systemText(masked)).toBe(systemText(first));
    }
    // A full collection (`collectKnownSecretValues`) classifies every variable on every call.
    expect(vi.mocked(isSensitiveSecretFieldName).mock.calls.length).toBe(0);
  });

  it("masks a changed credential value on the very next call", () => {
    process.env.OME2437_CHANGE_TOKEN = "old-token-value-cccccccccccc";
    expect(
      systemText(maskModelRequestForProvider(request("x old-token-value-cccccccccccc"))),
    ).not.toContain("old-token-value-cccccccccccc");
    process.env.OME2437_CHANGE_TOKEN = "new-token-value-dddddddddddd";
    const masked = systemText(
      maskModelRequestForProvider(request("x new-token-value-dddddddddddd")),
    );
    expect(masked).not.toContain("new-token-value-dddddddddddd");
    expect(masked).toContain(REDACTED_PLACEHOLDER);
  });

  it("masks a credential-named variable added after the last call", () => {
    expect(systemText(maskModelRequestForProvider(request("plain system text")))).toBe(
      "plain system text",
    );
    process.env.OME2437_ADDED_SECRET = "added-secret-value-eeeeeeeeeeee";
    const masked = systemText(
      maskModelRequestForProvider(request("x added-secret-value-eeeeeeeeeeee")),
    );
    expect(masked).not.toContain("added-secret-value-eeeeeeeeeeee");
    delete process.env.OME2437_ADDED_SECRET;
    expect(
      systemText(maskModelRequestForProvider(request("x added-secret-value-eeeeeeeeeeee"))),
    ).toContain("added-secret-value-eeeeeeeeeeee");
  });

  it("masks a registered source's new value on the very next call", () => {
    let current = "source-value-one-ffffffffffff";
    registerKnownSecretValuesSource(() => [current]);
    expect(systemText(maskModelRequestForProvider(request(`x ${current}`)))).not.toContain(current);
    current = "source-value-two-gggggggggggg";
    const masked = systemText(
      maskModelRequestForProvider(request("x source-value-two-gggggggggggg")),
    );
    expect(masked).not.toContain("source-value-two-gggggggggggg");
    expect(masked).toContain(REDACTED_PLACEHOLDER);
  });

  it("withholds protected content while a source is incomplete, and stops once it is unregistered", () => {
    expect(systemText(maskModelRequestForProvider(request("plain system text")))).toBe(
      "plain system text",
    );
    const unregister = registerKnownSecretValuesSource(() => ({ values: [], complete: false }));
    expect(systemText(maskModelRequestForProvider(request("plain system text")))).not.toBe(
      "plain system text",
    );
    unregister();
    expect(systemText(maskModelRequestForProvider(request("plain system text")))).toBe(
      "plain system text",
    );
  });
});
