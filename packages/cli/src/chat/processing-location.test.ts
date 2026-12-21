import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveChatProcessingLocation } from "./processing-location.js";

const baseEnv: NodeJS.ProcessEnv = {};

describe("chat processing location", () => {
  it("reports a configured Vertex region", () => {
    expect(
      resolveChatProcessingLocation({
        backend: "vertex",
        provider: "vertex",
        env: { ...baseEnv, GOOGLE_CLOUD_LOCATION: "europe-west4" },
      }),
    ).toEqual({
      source: "configured-region",
      label: "europe-west4",
      provider: "vertex",
      region: "europe-west4",
    });
  });

  it("does not claim a Vertex region for the Gemini API route", () => {
    expect(
      resolveChatProcessingLocation({
        backend: "google",
        provider: "google",
        env: { ...baseEnv, GOOGLE_CLOUD_LOCATION: "europe-west4" },
      }),
    ).toMatchObject({ source: "provider-default", provider: "google" });
  });

  it("reports a configured Bedrock region", () => {
    expect(
      resolveChatProcessingLocation({
        backend: "bedrock",
        provider: "bedrock",
        env: { ...baseEnv, AWS_REGION: "us-west-2" },
      }),
    ).toMatchObject({
      source: "configured-region",
      label: "us-west-2",
      region: "us-west-2",
    });
  });

  it("does not claim a region when the provider uses its default", () => {
    expect(
      resolveChatProcessingLocation({ backend: "anthropic", provider: "anthropic", env: baseEnv }),
    ).toEqual({
      source: "provider-default",
      label: "provider default (unknown region)",
      provider: "anthropic",
    });
  });

  it("shows only the host for a gateway endpoint", () => {
    expect(
      resolveChatProcessingLocation({
        backend: "gateway",
        provider: "gateway",
        env: {
          ...baseEnv,
          OMEGA_MODEL_BASE_URL: "https://user:secret@gateway.example.test/v1/chat?x=1",
        },
      }),
    ).toEqual({
      source: "endpoint-host",
      label: "endpoint host: gateway.example.test",
      provider: "gateway",
      endpointHost: "gateway.example.test",
    });
  });

  it("shows only the host for a configured custom provider", () => {
    const home = mkdtempSync(join(tmpdir(), "omega-processing-location-"));
    try {
      writeFileSync(
        join(home, "providers.json"),
        JSON.stringify({
          providers: [
            {
              id: "corp-ai",
              kind: "openai-compatible",
              baseUrl: "https://corp.example.test/v1",
              apiKeyEnv: "CORP_KEY",
              defaultModel: "corp-model",
            },
          ],
        }),
      );
      expect(
        resolveChatProcessingLocation({
          backend: "corp-ai",
          provider: "corp-ai",
          env: { ...baseEnv, OMEGA_HOME: home },
        }),
      ).toMatchObject({
        source: "endpoint-host",
        label: "endpoint host: corp.example.test",
        endpointHost: "corp.example.test",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
